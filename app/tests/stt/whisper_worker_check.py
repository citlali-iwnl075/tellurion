#!/usr/bin/env python3
"""Model-free check for app/src/main/stt/whisper_worker.py.

The project has no Python test runner, so this is a standalone stdlib `unittest` file (no
faster-whisper, no downloaded model, no venv). It imports the worker script directly and drives
`process_line` with a fake model object plus fake streams.

Run from the repo root (Python 3.10+):

    python app/tests/stt/whisper_worker_check.py -v

or:

    python -m unittest discover -s app/tests/stt -p "whisper_worker_check.py" -v
"""
from __future__ import annotations

import importlib.util
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path


WORKER_PATH = Path(__file__).resolve().parents[2] / "src" / "main" / "stt" / "whisper_worker.py"

# Loading the worker through importlib would otherwise leave src/main/stt/__pycache__ behind.
sys.dont_write_bytecode = True


def load_worker():
    spec = importlib.util.spec_from_file_location("tellurion_whisper_worker", WORKER_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


worker = load_worker()


class FakeSegment:
    def __init__(self, start: float, end: float, text: str):
        self.start = start
        self.end = end
        self.text = text


class FakeInfo:
    def __init__(self, language: str | None = "zh", duration: float = 2.5):
        self.language = language
        self.duration = duration


class FakeModel:
    def __init__(self, segments=None, info=None, fail_with: Exception | None = None, fail_after: int | None = None):
        self.segments = list(segments or [])
        self.info = info if info is not None else FakeInfo()
        self.fail_with = fail_with
        self.fail_after = fail_after
        self.calls: list[dict] = []

    def transcribe(self, audio, language=None, vad_filter=True, initial_prompt=None):
        self.calls.append(
            {
                "language": language,
                "vad_filter": vad_filter,
                "initial_prompt": initial_prompt,
                "data": audio.read(),
                "closed_during_call": audio.closed,
            }
        )
        if self.fail_with is not None:
            raise self.fail_with

        def iterator():
            for index, segment in enumerate(self.segments):
                if self.fail_after is not None and index >= self.fail_after:
                    raise RuntimeError("decoder stopped")
                yield segment
            if self.fail_after is not None and self.fail_after >= len(self.segments):
                raise RuntimeError("decoder stopped")

        return iterator(), self.info


def parse_lines(text: str) -> list[dict]:
    return [json.loads(line) for line in text.splitlines()]


class WorkerProtocolTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp_dir = Path(self._tmp.name)
        self.audio_path = self.tmp_dir / "clip.mp3"
        self.audio_path.write_bytes(b"fake-audio-bytes")

    def tearDown(self):
        self._tmp.cleanup()

    def run_line(self, model, request):
        out = io.StringIO()
        raw = request if isinstance(request, str) else json.dumps(request, ensure_ascii=False)
        worker.process_line(model, raw, out)
        return out.getvalue()

    def test_microphone_request_and_response_unchanged(self):
        model = FakeModel(
            segments=[FakeSegment(0.0, 1.5, " hello"), FakeSegment(1.5, 2.25, " 你好 ")],
            info=FakeInfo(language="zh", duration=99.0),
        )
        raw = self.run_line(
            model,
            {"id": "mic-1", "audioPath": str(self.audio_path), "language": " zh "},
        )
        messages = parse_lines(raw)
        self.assertEqual(len(messages), 1)
        self.assertEqual(
            messages[0],
            {
                "id": "mic-1",
                "text": "hello 你好",
                "segments": [
                    {"start": 0.0, "end": 1.5, "text": " hello"},
                    {"start": 1.5, "end": 2.25, "text": " 你好 "},
                ],
            },
        )
        self.assertEqual(set(messages[0].keys()), {"id", "text", "segments"})
        self.assertEqual(len(model.calls), 1)
        self.assertEqual(model.calls[0]["language"], "zh")
        self.assertFalse(model.calls[0]["vad_filter"])
        self.assertEqual(model.calls[0]["data"], b"fake-audio-bytes")
        self.assertFalse(model.calls[0]["closed_during_call"])
        self.assertTrue(raw.endswith("\n"))

    def test_microphone_request_without_language(self):
        model = FakeModel(segments=[FakeSegment(0.0, 1.0, "ok")])
        messages = parse_lines(self.run_line(model, {"id": 7, "audioPath": str(self.audio_path)}))
        self.assertEqual(messages, [{"id": 7, "text": "ok", "segments": [{"start": 0.0, "end": 1.0, "text": "ok"}]}])
        self.assertIsNone(model.calls[0]["language"])
        self.assertIsNone(model.calls[0]["initial_prompt"])

    def test_microphone_request_prompt_is_sent_as_initial_prompt(self):
        model = FakeModel(segments=[FakeSegment(0.0, 1.0, "好")])
        messages = parse_lines(
            self.run_line(
                model,
                {
                    "id": "mic-3",
                    "audioPath": str(self.audio_path),
                    "language": "zh",
                    "prompt": "  以下是普通話的句子，請使用繁體中文。 ",
                },
            )
        )
        self.assertEqual(messages[0]["text"], "好")
        self.assertEqual(model.calls[0]["initial_prompt"], "以下是普通話的句子，請使用繁體中文。")

    def test_microphone_request_rejects_bad_prompt(self):
        for bad in ["", "   ", 5, ["p"]]:
            with self.subTest(prompt=bad):
                model = FakeModel(segments=[FakeSegment(0.0, 1.0, "x")])
                messages = parse_lines(
                    self.run_line(model, {"id": "mic-4", "audioPath": str(self.audio_path), "prompt": bad})
                )
                self.assertEqual(messages, [{"id": "mic-4", "error": "TRANSCRIPTION_FAILED"}])
                self.assertEqual(model.calls, [])

    def test_file_request_prompt_is_sent_as_initial_prompt(self):
        model = FakeModel(segments=[FakeSegment(0.0, 1.0, "好")], info=FakeInfo(duration=1.0))
        messages = parse_lines(
            self.run_line(
                model,
                {
                    "id": "file-p",
                    "type": "file",
                    "path": str(self.audio_path),
                    "prompt": " 以下是普通话的句子，请使用简体中文。 ",
                },
            )
        )
        self.assertEqual(
            messages,
            [
                {"id": "file-p", "type": "segment", "start": 0.0, "end": 1.0, "text": "好", "duration": 1.0},
                {"id": "file-p", "type": "done", "language": "zh", "duration": 1.0},
            ],
        )
        self.assertEqual(model.calls[0]["initial_prompt"], "以下是普通话的句子，请使用简体中文。")
        self.assertIsNone(model.calls[0]["language"])

    def test_file_request_rejects_bad_prompt_and_omits_initial_prompt_by_default(self):
        for bad in ["", "   ", 5]:
            with self.subTest(prompt=bad):
                model = FakeModel(segments=[FakeSegment(0.0, 1.0, "x")])
                messages = parse_lines(
                    self.run_line(
                        model,
                        {"id": "file-q", "type": "file", "path": str(self.audio_path), "prompt": bad},
                    )
                )
                self.assertEqual(messages, [{"id": "file-q", "error": "TRANSCRIPTION_FAILED"}])
                self.assertEqual(model.calls, [])

        model = FakeModel(segments=[FakeSegment(0.0, 1.0, "x")], info=FakeInfo(duration=1.0))
        self.run_line(model, {"id": "file-r", "type": "file", "path": str(self.audio_path)})
        self.assertIsNone(model.calls[0]["initial_prompt"])

    def test_file_request_emits_segment_lines_then_done(self):
        model = FakeModel(
            segments=[FakeSegment(0.0, 1.25, " first"), FakeSegment(1.25, 2.5, " second")],
            info=FakeInfo(language="zh", duration=2.5),
        )
        raw = self.run_line(
            model,
            {"id": "file-1", "type": "file", "path": str(self.audio_path), "language": " en "},
        )
        messages = parse_lines(raw)
        self.assertEqual(
            messages,
            [
                {"id": "file-1", "type": "segment", "start": 0.0, "end": 1.25, "text": " first", "duration": 2.5},
                {"id": "file-1", "type": "segment", "start": 1.25, "end": 2.5, "text": " second", "duration": 2.5},
                {"id": "file-1", "type": "done", "language": "zh", "duration": 2.5},
            ],
        )
        self.assertEqual(len(model.calls), 1)
        self.assertEqual(model.calls[0]["language"], "en")
        self.assertFalse(model.calls[0]["vad_filter"])
        self.assertEqual(model.calls[0]["data"], b"fake-audio-bytes")
        self.assertTrue(raw.endswith("\n"))

    def test_file_request_with_no_segments_still_sends_done_with_null_language(self):
        model = FakeModel(segments=[], info=FakeInfo(language=None, duration=0.0))
        messages = parse_lines(self.run_line(model, {"id": "file-2", "type": "file", "path": str(self.audio_path)}))
        self.assertEqual(messages, [{"id": "file-2", "type": "done", "language": None, "duration": 0.0}])

    def test_file_request_rejects_bad_paths(self):
        cases = [
            "clip.mp3",
            str(self.tmp_dir / "missing.mp3"),
            str(self.tmp_dir),
        ]
        colon_name = "bad:name.mp3"
        if os.name == "nt":
            cases.append(f"{self.audio_path.drive}\\{colon_name}")
        for bad in cases:
            with self.subTest(path=bad):
                model = FakeModel(segments=[FakeSegment(0.0, 1.0, "x")])
                messages = parse_lines(
                    self.run_line(model, {"id": "file-3", "type": "file", "path": bad})
                )
                self.assertEqual(messages, [{"id": "file-3", "error": "TRANSCRIPTION_FAILED"}])
                self.assertEqual(model.calls, [])

    def test_file_request_requires_path_and_valid_language(self):
        cases = [
            {"id": "file-4", "type": "file"},
            {"id": "file-4", "type": "file", "path": "   "},
            {"id": "file-4", "type": "file", "path": str(self.audio_path), "language": "  "},
            {"type": "file", "path": str(self.audio_path)},
        ]
        for request in cases:
            with self.subTest(request=request):
                model = FakeModel(segments=[FakeSegment(0.0, 1.0, "x")])
                messages = parse_lines(self.run_line(model, request))
                self.assertEqual(messages, [{"id": request.get("id"), "error": "TRANSCRIPTION_FAILED"}])
                self.assertEqual(model.calls, [])

    def test_file_request_model_failure_reports_error(self):
        model = FakeModel(fail_with=RuntimeError("boom"))
        messages = parse_lines(
            self.run_line(model, {"id": "file-5", "type": "file", "path": str(self.audio_path)})
        )
        self.assertEqual(messages, [{"id": "file-5", "error": "TRANSCRIPTION_FAILED"}])

    def test_file_request_midway_failure_keeps_earlier_segments_and_errors(self):
        model = FakeModel(
            segments=[FakeSegment(0.0, 1.0, "a"), FakeSegment(1.0, 2.0, "b")],
            info=FakeInfo(duration=2.0),
            fail_after=1,
        )
        messages = parse_lines(
            self.run_line(model, {"id": "file-6", "type": "file", "path": str(self.audio_path)})
        )
        self.assertEqual(
            messages,
            [
                {"id": "file-6", "type": "segment", "start": 0.0, "end": 1.0, "text": "a", "duration": 2.0},
                {"id": "file-6", "error": "TRANSCRIPTION_FAILED"},
            ],
        )

    def test_blank_line_and_bad_json_emit_nothing_or_error(self):
        out = io.StringIO()
        worker.process_line(FakeModel(), "   \n", out)
        self.assertEqual(out.getvalue(), "")
        worker.process_line(FakeModel(), "{not json", out)
        self.assertEqual(parse_lines(out.getvalue()), [{"id": None, "error": "TRANSCRIPTION_FAILED"}])

    def test_microphone_path_rule_still_rejects_relative_path(self):
        model = FakeModel()
        messages = parse_lines(self.run_line(model, {"id": "mic-2", "audioPath": "clip.mp3"}))
        self.assertEqual(messages, [{"id": "mic-2", "error": "TRANSCRIPTION_FAILED"}])
        self.assertEqual(model.calls, [])


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    unittest.main(verbosity=2)

#!/usr/bin/env python3
"""Tellurion local Whisper worker (CPU, int8, faster-whisper).

The desktop main process starts this script on demand with its own Python:

    python whisper_worker.py --model <local-model-directory>

Protocol: one JSON object per line on stdin/stdout.
  request  : {"id": <string|number>, "audioPath": <string>, "language": <string, optional>,
              "prompt": <string, optional>}
  response : {"id": <same>, "text": <string>, "segments": [{"start": <float>, "end": <float>, "text": <string>}, ...]}
             {"id": <same>, "error": <string>}

  file request  : {"id": <string|number>, "type": "file", "path": <string>, "language": <string, optional>,
                   "prompt": <string, optional>}
  file progress : {"id": <same>, "type": "segment", "start": <float>, "end": <float>, "text": <string>,
                   "duration": <float>}  -- one line per decoded segment, flushed as soon as it is ready
  file response : {"id": <same>, "type": "done", "language": <string|null>, "duration": <float>}
                  {"id": <same>, "error": <string>}
The microphone request/response above is unchanged; only requests with "type": "file" take the
file branch. Both use the same local_path() check for paths from the host. "prompt" (optional,
in both branches) is passed to faster-whisper as initial_prompt; the host uses it to ask for
Simplified or Traditional Chinese script.

The model is read-only from --model and only the CPU int8 path is used. Audio
stays on this machine: transcribe() receives an open binary file.
stdout is reserved for protocol JSON; anything libraries print is redirected
to stderr so it cannot corrupt the stream.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Any, TextIO


def write_message(stream: TextIO, payload: dict[str, Any]) -> None:
    stream.write(json.dumps(payload, ensure_ascii=False, allow_nan=False) + "\n")
    stream.flush()


def configure_stdio() -> None:
    for stream in (sys.stdin, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass


def local_path(value: str) -> Path:
    path = Path(value)
    if not path.is_absolute() or len(path.drive) != 2 or ":" in value[2:]:
        raise ValueError("local drive path required")
    resolved = path.resolve(strict=True)
    if len(resolved.drive) != 2:
        raise ValueError("non-local path")
    return resolved


def initial_prompt_of(request: dict[str, Any]) -> str | None:
    prompt = request.get("prompt")
    if prompt is None:
        return None
    if not isinstance(prompt, str) or not prompt.strip():
        raise ValueError("prompt must be a non-empty string when given")
    return prompt.strip()


def transcribe_one(model: Any, request: Any) -> dict[str, Any]:
    if not isinstance(request, dict):
        raise ValueError("request must be a JSON object")
    request_id = request.get("id")
    if request_id is None:
        raise ValueError("request is missing id")
    audio_path = request.get("audioPath")
    if not isinstance(audio_path, str) or not audio_path.strip():
        raise ValueError("audioPath must be a non-empty string")
    language = request.get("language")
    if language is not None and (not isinstance(language, str) or not language.strip()):
        raise ValueError("language must be a non-empty string when given")
    prompt = initial_prompt_of(request)

    # Keep the decoder on a file object. Never interpret a request as a URL.
    path = local_path(audio_path)
    if not path.is_file():
        raise ValueError("regular file required")
    with path.open("rb") as audio:
        segments_iter, _info = model.transcribe(
            audio,
            language=language.strip() if isinstance(language, str) else None,
            initial_prompt=prompt,
            vad_filter=False,
        )
        return collect_segments(request_id, segments_iter)


def collect_segments(request_id: Any, segments_iter: Any) -> dict[str, Any]:
    parts: list[str] = []
    segments: list[dict[str, Any]] = []
    for segment in segments_iter:
        text = str(segment.text)
        parts.append(text)
        segments.append(
            {
                "start": float(segment.start),
                "end": float(segment.end),
                "text": text,
            }
        )
    return {
        "id": request_id,
        "text": "".join(parts).strip(),
        "segments": segments,
    }


def transcribe_file(model: Any, request: Any, out: TextIO) -> None:
    if not isinstance(request, dict):
        raise ValueError("request must be a JSON object")
    request_id = request.get("id")
    if request_id is None:
        raise ValueError("request is missing id")
    file_path = request.get("path")
    if not isinstance(file_path, str) or not file_path.strip():
        raise ValueError("path must be a non-empty string")
    language = request.get("language")
    if language is not None and (not isinstance(language, str) or not language.strip()):
        raise ValueError("language must be a non-empty string when given")
    prompt = initial_prompt_of(request)

    # Same local-only rule as the microphone request: never interpret as a URL.
    path = local_path(file_path)
    if not path.is_file():
        raise ValueError("regular file required")
    with path.open("rb") as audio:
        segments_iter, info = model.transcribe(
            audio,
            language=language.strip() if isinstance(language, str) else None,
            initial_prompt=prompt,
            vad_filter=False,
        )
        duration = float(getattr(info, "duration", 0.0) or 0.0)
        raw_language = getattr(info, "language", None)
        detected_language = raw_language if isinstance(raw_language, str) else None
        for segment in segments_iter:
            write_message(
                out,
                {
                    "id": request_id,
                    "type": "segment",
                    "start": float(segment.start),
                    "end": float(segment.end),
                    "text": str(segment.text),
                    "duration": duration,
                },
            )
        write_message(
            out,
            {
                "id": request_id,
                "type": "done",
                "language": detected_language,
                "duration": duration,
            },
        )


def process_line(model: Any, raw_line: str, out: TextIO) -> None:
    line = raw_line.strip()
    if not line:
        return
    request_id: Any = None
    try:
        request = json.loads(line)
        if isinstance(request, dict):
            request_id = request.get("id")
        if isinstance(request, dict) and request.get("type") == "file":
            transcribe_file(model, request, out)
        else:
            response = transcribe_one(model, request)
            write_message(out, response)
    except Exception:  # Do not return exception text or local paths to the host.
        write_message(out, {"id": request_id, "error": "TRANSCRIPTION_FAILED"})


def main() -> int:
    configure_stdio()
    parser = argparse.ArgumentParser(description="Tellurion local Whisper worker")
    parser.add_argument("--model", required=True, help="Local faster-whisper model directory")
    args = parser.parse_args()

    protocol_out = sys.stdout
    # Keep stdout clean for protocol lines even if a dependency prints something.
    sys.stdout = sys.stderr

    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    try:
        snapshot = local_path(args.model)
        if not all((snapshot / name).is_file() for name in ("model.bin", "config.json", "tokenizer.json")):
            return 2
        from faster_whisper import WhisperModel

        model = WhisperModel(str(snapshot), device="cpu", compute_type="int8", local_files_only=True)
    except Exception:
        return 2

    for raw_line in sys.stdin:
        process_line(model, raw_line, protocol_out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

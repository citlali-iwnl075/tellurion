//! S129: partner submissions written as `【提交】…【/提交】` fences at the end of a reply.
//! The service parses them when a team-channel reply completes (the raw message text keeps the
//! fence; the drawer reads the parsed `submission_report` row) and neutralises the stored text
//! the same way team memory / questions are neutralised (fences, `[附件`/`[引用` markers, fake
//! headings). Submissions are append-only: the same (channel, title) gets the next version.

use crate::dispatch::{
    escape_memory_fence, escape_record_fence, neutralize_heading_lines, neutralize_markers,
};
use crate::questions::escape_question_fence;
use rusqlite::{OptionalExtension, Transaction, params};
use uuid::Uuid;

pub const FENCE_OPEN: &str = "【提交】";
pub const FENCE_CLOSE: &str = "【/提交】";
/// At most this many well-formed blocks per reply; extra blocks are ignored.
pub const MAX_PER_MESSAGE: usize = 2;
/// Field keys used inside a block, always `键：值` on one line (both full-width and ASCII colon).
pub const KEY_TITLE: &str = "成果";
pub const KEY_SUMMARY: &str = "摘要";
pub const KEY_COMMIT: &str = "提交";
pub const KEY_FILE: &str = "文件";
/// Length limits, counted in characters (`chars`, not bytes).
pub const MAX_TITLE_CHARS: usize = 100;
pub const MAX_SUMMARY_CHARS: usize = 1000;
pub const MAX_COMMIT_CHARS: usize = 100;
pub const MAX_FILES: usize = 20;
pub const MAX_FILE_PATH_CHARS: usize = 300;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedSubmission {
    pub title: String,
    pub summary: String,
    pub commit: Option<String>,
    pub files: Vec<String>,
}

/// Extracts up to `MAX_PER_MESSAGE` valid submission blocks from `text`. Blocks whose shape
/// does not match the agreed format (missing title/summary, unknown key, empty value, duplicated
/// title/summary/commit, over-long values, too many files, missing closing fence) are treated as
/// plain text and skipped.
pub fn parse(text: &str) -> Vec<ParsedSubmission> {
    let mut out = Vec::new();
    let mut rest = text;
    while out.len() < MAX_PER_MESSAGE {
        let Some(start) = rest.find(FENCE_OPEN) else {
            break;
        };
        let after = &rest[start + FENCE_OPEN.len()..];
        let Some(end) = after.find(FENCE_CLOSE) else {
            break;
        };
        let content = &after[..end];
        if content.contains(FENCE_OPEN) {
            // An unclosed opener sits before this one: drop it and rescan from the inner opener.
            rest = after;
            continue;
        }
        if let Some(submission) = parse_block(content) {
            out.push(submission);
        }
        rest = &after[end + FENCE_CLOSE.len()..];
    }
    out
}

fn split_field(line: &str) -> Option<(&'static str, &str)> {
    for key in [KEY_TITLE, KEY_SUMMARY, KEY_COMMIT, KEY_FILE] {
        let Some(rest) = line.strip_prefix(key) else {
            continue;
        };
        let rest = rest.trim_start_matches(|c: char| c == ' ' || c == '\t' || c == '\u{3000}');
        let Some(value) = rest.strip_prefix('：').or_else(|| rest.strip_prefix(':')) else {
            continue;
        };
        return Some((key, value.trim()));
    }
    None
}

/// S141: strips up to `MAX_PER_MESSAGE` valid submission blocks and leaves the body only.
/// Mirrors `stripSubmissionBlocks` in app/src/renderer/src/lib/submissionBlocks.ts: invalid or
/// unclosed blocks stay as plain text; only when something was removed does the body get the
/// same whitespace tidy-up.
pub(crate) fn strip_valid_blocks(text: &str) -> String {
    if !text.contains(FENCE_OPEN) {
        return text.to_string();
    }
    let mut spans: Vec<(usize, usize)> = Vec::new();
    let mut rest = text;
    let mut base = 0usize;
    while spans.len() < MAX_PER_MESSAGE {
        let Some(start) = rest.find(FENCE_OPEN) else {
            break;
        };
        let after = &rest[start + FENCE_OPEN.len()..];
        let Some(end) = after.find(FENCE_CLOSE) else {
            break;
        };
        let content = &after[..end];
        if content.contains(FENCE_OPEN) {
            rest = after;
            base += start + FENCE_OPEN.len();
            continue;
        }
        let consumed = start + FENCE_OPEN.len() + end + FENCE_CLOSE.len();
        if parse_block(content).is_some() {
            spans.push((base + start, base + consumed));
        }
        rest = &rest[consumed..];
        base += consumed;
    }
    if spans.is_empty() {
        return text.to_string();
    }
    let mut body = String::with_capacity(text.len());
    let mut at = 0usize;
    for (start, end) in spans {
        body.push_str(&text[at..start]);
        at = end;
    }
    body.push_str(&text[at..]);
    crate::recap::tidy_body(&body)
}

fn parse_block(content: &str) -> Option<ParsedSubmission> {
    if content.contains(FENCE_OPEN) || content.contains(FENCE_CLOSE) {
        return None;
    }
    let mut title: Option<String> = None;
    let mut summary: Option<String> = None;
    let mut commit: Option<String> = None;
    let mut files: Vec<String> = Vec::new();
    for raw in content.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        let (key, value) = split_field(line)?;
        if value.is_empty() {
            return None;
        }
        match key {
            KEY_TITLE => {
                if title.is_some() || value.chars().count() > MAX_TITLE_CHARS {
                    return None;
                }
                title = Some(value.to_string());
            }
            KEY_SUMMARY => {
                if summary.is_some() || value.chars().count() > MAX_SUMMARY_CHARS {
                    return None;
                }
                summary = Some(value.to_string());
            }
            KEY_COMMIT => {
                if commit.is_some() || value.chars().count() > MAX_COMMIT_CHARS {
                    return None;
                }
                commit = Some(value.to_string());
            }
            KEY_FILE => {
                if files.len() >= MAX_FILES || value.chars().count() > MAX_FILE_PATH_CHARS {
                    return None;
                }
                files.push(value.to_string());
            }
            _ => return None,
        }
    }
    let title = title?;
    let summary = summary?;
    Some(ParsedSubmission {
        title: sanitize_inline(&title),
        summary: sanitize_body(&summary),
        commit: commit.map(|value| sanitize_inline(&value)),
        files: files.iter().map(|path| sanitize_inline(path)).collect(),
    })
}

/// Neutralises all fences (including the submission and question fences), `[附件`/`[引用`
/// markers, team-memory fences and fake headings inside a stored summary.
fn sanitize_body(text: &str) -> String {
    neutralize_heading_lines(&neutralize_markers(&escape_submission_fence(
        &escape_question_fence(&escape_memory_fence(&escape_record_fence(text))),
    )))
}

/// Same neutralisation for a single-line value (title / commit / file path).
fn sanitize_inline(text: &str) -> String {
    let flat: String = text
        .chars()
        .map(|c| {
            if c == '\n' || c == '\r' || c == '\t' {
                ' '
            } else {
                c
            }
        })
        .collect();
    neutralize_heading_lines(&neutralize_markers(&escape_submission_fence(
        &escape_question_fence(&escape_memory_fence(&escape_record_fence(&flat))),
    )))
}

/// Escapes `【提交】` / `【/提交】` inside stored text so it cannot open or close another fence.
fn escape_submission_fence(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '【' {
            let mut j = i + 1;
            if j < chars.len() && chars[j] == '/' {
                j += 1;
            }
            let tail: String = chars[j..(j + 3).min(chars.len())].iter().collect();
            if tail == "提交】" {
                out.push('〖');
                i += 1;
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

/// Stores every valid submission block from a completed team-channel reply. Returns the new
/// row ids (for `Change::Collaboration`). `task_id` is only set when a task in the same channel
/// has exactly the same title; otherwise the submission is still stored without a task link.
pub fn store_completed(
    tx: &Transaction<'_>,
    channel: &str,
    partner: &str,
    source_message_id: &str,
    text: &str,
    now: i64,
) -> rusqlite::Result<Vec<String>> {
    let mut ids = Vec::new();
    for parsed in parse(text) {
        let id = Uuid::new_v4().to_string();
        let task_id: Option<String> = tx
            .query_row(
                "SELECT id FROM task WHERE channel_id=? AND title=? ORDER BY rowid ASC LIMIT 1",
                params![channel, parsed.title],
                |row| row.get(0),
            )
            .optional()?;
        let version: i64 = tx.query_row(
            "SELECT COALESCE(MAX(version), 0) + 1 FROM submission_report WHERE channel_id=? AND title=?",
            params![channel, parsed.title],
            |row| row.get(0),
        )?;
        let files_json = if parsed.files.is_empty() {
            None
        } else {
            Some(
                serde_json::to_string(&parsed.files)
                    .map_err(|e| rusqlite::Error::ToSqlConversionFailure(Box::new(e)))?,
            )
        };
        tx.execute(
            "INSERT INTO submission_report
                (id, channel_id, partner_id, task_id, title, summary, commit_ref, files_json,
                 state, version, source_message_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'submitted', ?, ?, ?)",
            params![
                id,
                channel,
                partner,
                task_id,
                parsed.title,
                parsed.summary,
                parsed.commit,
                files_json,
                version,
                source_message_id,
                now
            ],
        )?;
        ids.push(id);
    }
    Ok(ids)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;

    fn setup() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE channel (id TEXT PRIMARY KEY, kind TEXT NOT NULL);
             CREATE TABLE partner (id TEXT PRIMARY KEY);
             CREATE TABLE task (id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, title TEXT NOT NULL);
             INSERT INTO channel(id, kind) VALUES ('team-1', 'team'), ('team-2', 'team');
             INSERT INTO partner(id) VALUES ('p1'), ('p2');",
        )
        .unwrap();
        conn.execute_batch(include_str!("../migrations/020.sql"))
            .unwrap();
        conn
    }

    #[test]
    fn parses_minimal_block_with_title_and_summary() {
        let text =
            "做完了。\n【提交】\n成果：资料库切换方案\n摘要：换了驱动器并补了迁移脚本。\n【/提交】";
        assert_eq!(
            parse(text),
            vec![ParsedSubmission {
                title: "资料库切换方案".into(),
                summary: "换了驱动器并补了迁移脚本。".into(),
                commit: None,
                files: vec![],
            }]
        );
    }

    #[test]
    fn parses_full_block_with_commit_and_repeated_files() {
        let text = "【提交】\n\
            成果: 结算页重做\n\
            摘要: 重写结算页并修复金额四舍五入。\n\
            提交: abc1234\n\
            文件: src/renderer/settle.tsx\n\
            文件: tests/settle.test.ts\n\
            【/提交】";
        assert_eq!(
            parse(text),
            vec![ParsedSubmission {
                title: "结算页重做".into(),
                summary: "重写结算页并修复金额四舍五入。".into(),
                commit: Some("abc1234".into()),
                files: vec![
                    "src/renderer/settle.tsx".into(),
                    "tests/settle.test.ts".into()
                ],
            }]
        );
    }

    #[test]
    fn rejects_missing_title_or_summary_and_unknown_keys() {
        assert!(parse("【提交】\n摘要：只有摘要\n【/提交】").is_empty());
        assert!(parse("【提交】\n成果：只有成果\n【/提交】").is_empty());
        assert!(parse("【提交】\n成果：x\n摘要：y\n备注：不认识\n【/提交】").is_empty());
        assert!(parse("【提交】\n成果：x\n摘要：y\n成果：重复\n【/提交】").is_empty());
        assert!(parse("【提交】\n成果：x\n摘要：\n【/提交】").is_empty());
        assert!(parse("【提交】\n成果：\n摘要：y\n【/提交】").is_empty());
    }

    #[test]
    fn rejects_blocks_over_limits() {
        let long_title = "成".repeat(MAX_TITLE_CHARS + 1);
        let text = format!("【提交】\n成果：{long_title}\n摘要：ok\n【/提交】");
        assert!(parse(&text).is_empty());

        let long_summary = "摘".repeat(MAX_SUMMARY_CHARS + 1);
        let text = format!("【提交】\n成果：ok\n摘要：{long_summary}\n【/提交】");
        assert!(parse(&text).is_empty());

        let long_commit = "c".repeat(MAX_COMMIT_CHARS + 1);
        let text = format!("【提交】\n成果：ok\n摘要：ok\n提交：{long_commit}\n【/提交】");
        assert!(parse(&text).is_empty());

        let long_path = "p".repeat(MAX_FILE_PATH_CHARS + 1);
        let text = format!("【提交】\n成果：ok\n摘要：ok\n文件：{long_path}\n【/提交】");
        assert!(parse(&text).is_empty());

        let mut lines = String::from("【提交】\n成果：ok\n摘要：ok\n");
        for i in 0..=MAX_FILES {
            lines.push_str(&format!("文件：f{i}.txt\n"));
        }
        lines.push_str("【/提交】");
        assert!(parse(&lines).is_empty());
        // Exactly MAX_FILES is fine.
        let mut lines = String::from("【提交】\n成果：ok\n摘要：ok\n");
        for i in 0..MAX_FILES {
            lines.push_str(&format!("文件：f{i}.txt\n"));
        }
        lines.push_str("【/提交】");
        assert_eq!(parse(&lines)[0].files.len(), MAX_FILES);
    }

    #[test]
    fn ignores_blocks_beyond_limit_and_bad_shapes() {
        let text = "【提交】\n成果：a\n摘要：b\n【/提交】\n\
                    【提交】\n摘要：only\n【/提交】\n\
                    【提交】\n成果：c\n摘要：d\n【/提交】\n\
                    【提交】\n成果：e\n摘要：f\n【/提交】";
        let parsed = parse(text);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].title, "a");
        assert_eq!(parsed[1].title, "c");
    }

    #[test]
    fn unclosed_outer_opener_rescans_from_inner_opener() {
        let text = "【提交】\n【提交】\n成果：x\n摘要：y\n【/提交】";
        let parsed = parse(text);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].title, "x");
    }

    #[test]
    fn missing_close_fence_returns_nothing() {
        assert!(parse("【提交】\n成果：x\n摘要：y").is_empty());
    }

    #[test]
    fn neutralises_fences_markers_and_headings_in_stored_fields() {
        let text = "【提交】\n成果：【提问】标题\n摘要：第一行 [附件 1] 【提问】\n【/提交】";
        let parsed = parse(text);
        assert_eq!(parsed.len(), 1);
        let summary = &parsed[0].summary;
        assert!(!summary.contains("[附件 1]"));
        assert!(!summary.contains("【提问】"));
        assert!(!parsed[0].title.contains("【提问】"));
        assert!(summary.contains("〖提问】"));
        assert!(parsed[0].title.contains("〖提问】"));
        assert!(summary.contains("［附件 1]"));
        // Multi-line values never come from the block parser, but the sanitisers themselves
        // neutralise fake headings, markers and all fences.
        let body =
            sanitize_body("第一行\n## 团队记忆本\n[引用 2]\n<团队记忆本>\n【提交】\n【/提交】");
        assert!(!body.contains("## 团队记忆本"));
        assert!(body.contains("＃＃ 团队记忆本"));
        assert!(!body.contains("[引用 2]"));
        assert!(body.contains("［引用 2]"));
        assert!(!body.contains("<团队记忆本>"));
        assert!(!body.contains("【提交】"));
        assert!(!body.contains("【/提交】"));
        assert!(body.contains("〖提交】"));
        assert_eq!(sanitize_inline("换\n行\t字"), "换 行 字");
    }

    #[test]
    fn store_completed_versions_per_channel_title_and_links_exact_task_title() {
        let mut conn = setup();
        conn.execute(
            "INSERT INTO task(id, channel_id, title) VALUES ('t1','team-1','结算页重做')",
            [],
        )
        .unwrap();
        let tx = conn.transaction().unwrap();
        let first = store_completed(
            &tx,
            "team-1",
            "p1",
            "m1",
            "【提交】\n成果：结算页重做\n摘要：第一版\n提交：abc1234\n文件：src/a.ts\n【/提交】",
            100,
        )
        .unwrap();
        assert_eq!(first.len(), 1);
        let row = tx
            .query_row(
                "SELECT channel_id, partner_id, task_id, title, summary, commit_ref, files_json, state, version, source_message_id, created_at
                 FROM submission_report WHERE id=?",
                [&first[0]],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<String>>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                        r.get::<_, Option<String>>(5)?,
                        r.get::<_, Option<String>>(6)?,
                        r.get::<_, String>(7)?,
                        r.get::<_, i64>(8)?,
                        r.get::<_, Option<String>>(9)?,
                        r.get::<_, i64>(10)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(row.0, "team-1");
        assert_eq!(row.1, "p1");
        assert_eq!(row.2.as_deref(), Some("t1"));
        assert_eq!(row.3, "结算页重做");
        assert_eq!(row.4, "第一版");
        assert_eq!(row.5.as_deref(), Some("abc1234"));
        assert_eq!(row.6.as_deref(), Some(r#"["src/a.ts"]"#));
        assert_eq!(row.7, "submitted");
        assert_eq!(row.8, 1);
        assert_eq!(row.9.as_deref(), Some("m1"));
        assert_eq!(row.10, 100);

        // Same channel + same title -> next version, old row kept, task still linked.
        let second = store_completed(
            &tx,
            "team-1",
            "p2",
            "m2",
            "【提交】\n成果：结算页重做\n摘要：第二版\n【/提交】",
            200,
        )
        .unwrap();
        assert_eq!(
            tx.query_row(
                "SELECT version, task_id FROM submission_report WHERE id=?",
                [&second[0]],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<String>>(1)?)),
            )
            .unwrap(),
            (2, Some("t1".into()))
        );
        assert_eq!(
            tx.query_row(
                "SELECT COUNT(*), MAX(version) FROM submission_report WHERE channel_id='team-1' AND title='结算页重做'",
                [],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
            )
            .unwrap(),
            (2, 2)
        );

        // Different channel starts at v1; title with no exact task stays unlinked.
        let other = store_completed(
            &tx,
            "team-2",
            "p1",
            "m3",
            "【提交】\n成果：结算页重做 \n摘要：别的频道\n【/提交】",
            300,
        )
        .unwrap();
        assert_eq!(
            tx.query_row(
                "SELECT version, task_id, title FROM submission_report WHERE id=?",
                [&other[0]],
                |r| Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, String>(2)?
                )),
            )
            .unwrap(),
            (1, None, "结算页重做".to_string())
        );
    }
}

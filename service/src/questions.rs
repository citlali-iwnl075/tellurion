//! S126: partner questions written as `【提问】…【/提问】` fences at the end of a reply.
//! The service parses them when a team-channel reply completes (the raw message text keeps the
//! fence; the panel/cards read the parsed `question` row) and neutralises the stored text the
//! same way team memory is neutralised (fences, `[附件`/`[引用` markers, fake headings).

use crate::dispatch::{
    escape_memory_fence, escape_record_fence, neutralize_heading_lines, neutralize_markers,
};
use rusqlite::Connection;

pub const FENCE_OPEN: &str = "【提问】";
pub const FENCE_CLOSE: &str = "【/提问】";
/// At most this many well-formed blocks per reply; extra blocks are ignored.
pub const MAX_PER_MESSAGE: usize = 2;
/// An option list inside a block must have 2-6 `- 选项` lines (zero lines = free-form question).
pub const MIN_OPTIONS: usize = 2;
pub const MAX_OPTIONS: usize = 6;
/// Question body / option length limits, counted in characters (`chars`, not bytes).
pub const MAX_BODY_CHARS: usize = 1000;
pub const MAX_OPTION_CHARS: usize = 200;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedQuestion {
    pub body: String,
    pub options: Option<Vec<String>>,
}

/// True when the channel is a team channel; only team channels create (and answer) questions.
pub fn is_team_channel(conn: &Connection, channel: &str) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT kind='team' FROM channel WHERE id=?",
        [channel],
        |r| r.get::<_, bool>(0),
    )
}

/// Extracts up to `MAX_PER_MESSAGE` valid question blocks from `text`. Blocks whose shape does
/// not match the agreed format (empty body, 1 option or more than 6, over-long values, text
/// after the option list, missing closing fence) are treated as plain text and skipped.
pub fn parse(text: &str) -> Vec<ParsedQuestion> {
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
        if let Some(question) = parse_block(content) {
            out.push(question);
        }
        rest = &after[end + FENCE_CLOSE.len()..];
    }
    out
}

/// S141: strips up to `MAX_PER_MESSAGE` valid question blocks and leaves the body only.
/// Mirrors `stripQuestionBlocks` in app/src/renderer/src/lib/questionBlocks.ts: invalid or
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
            // Unclosed outer opener: keep it as text and rescan from the inner opener.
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

fn parse_block(content: &str) -> Option<ParsedQuestion> {
    if content.contains(FENCE_OPEN) || content.contains(FENCE_CLOSE) {
        return None;
    }
    let mut body_lines: Vec<&str> = Vec::new();
    let mut option_lines: Vec<&str> = Vec::new();
    for raw in content.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(option) = line.strip_prefix("- ") {
            let option = option.trim();
            if option.is_empty() {
                return None;
            }
            option_lines.push(option);
        } else if line == "-" {
            return None;
        } else if option_lines.is_empty() {
            body_lines.push(line);
        } else {
            // Text after the option list means the fence is not in the agreed shape.
            return None;
        }
    }
    let option_count = option_lines.len();
    if option_count != 0 && (option_count < MIN_OPTIONS || option_count > MAX_OPTIONS) {
        return None;
    }
    if body_lines.is_empty() {
        return None;
    }
    let body = body_lines.join("\n");
    if body.chars().count() > MAX_BODY_CHARS {
        return None;
    }
    let options = if option_lines.is_empty() {
        None
    } else {
        let mut options = Vec::with_capacity(option_lines.len());
        for option in option_lines {
            if option.chars().count() > MAX_OPTION_CHARS {
                return None;
            }
            options.push(sanitize_inline(option));
        }
        Some(options)
    };
    Some(ParsedQuestion {
        body: sanitize_body(&body),
        options,
    })
}

/// Neutralises the memory fences (`<团队记忆本>`, `<讨论记录>`), the `[附件`/`[引用` markers,
/// fake headings and the question fence itself inside stored question text.
fn sanitize_body(text: &str) -> String {
    neutralize_heading_lines(&neutralize_markers(&escape_question_fence(
        &escape_memory_fence(&escape_record_fence(text)),
    )))
}

/// Same neutralisation for an option line (always a single line).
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
    neutralize_heading_lines(&neutralize_markers(&escape_question_fence(
        &escape_memory_fence(&escape_record_fence(&flat)),
    )))
}

/// Escapes `【提问】` / `【/提问】` inside stored text so it cannot open or close another fence.
pub(crate) fn escape_question_fence(text: &str) -> String {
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
            if tail == "提问】" {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_free_form_question_at_the_end() {
        let text = "先说明一下。\n【提问】要用哪一个资料库？【/提问】";
        assert_eq!(
            parse(text),
            vec![ParsedQuestion {
                body: "要用哪一个资料库？".into(),
                options: None,
            }]
        );
    }

    #[test]
    fn parses_two_to_six_option_lines() {
        let text = "我来问一下。\n【提问】要用哪一个资料库？\n- SQLite\n- PostgreSQL\n- MySQL\n【/提问】\n";
        assert_eq!(
            parse(text),
            vec![ParsedQuestion {
                body: "要用哪一个资料库？".into(),
                options: Some(vec!["SQLite".into(), "PostgreSQL".into(), "MySQL".into()]),
            }]
        );

        let two = "【提问】二选一\n- 甲\n- 乙【/提问】";
        assert_eq!(
            parse(two)[0].options,
            Some(vec!["甲".to_string(), "乙".to_string()])
        );

        let six = "【提问】六选一\n- 1\n- 2\n- 3\n- 4\n- 5\n- 6\n【/提问】";
        let got = parse(six);
        assert_eq!(got[0].options.as_ref().unwrap().len(), 6);
    }

    #[test]
    fn rejects_one_option_or_more_than_six() {
        assert!(parse("【提问】问题\n- 只有一个\n【/提问】").is_empty());
        assert!(parse("【提问】问题\n- 1\n- 2\n- 3\n- 4\n- 5\n- 6\n- 7\n【/提问】").is_empty());
    }

    #[test]
    fn ignores_blocks_beyond_two() {
        let text = "【提问】一【/提问】文字【提问】二\n- 甲\n- 乙【/提问】中间【提问】三【/提问】";
        let got = parse(text);
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].body, "一");
        assert_eq!(got[1].body, "二");
    }

    #[test]
    fn malformed_blocks_are_plain_text() {
        // No closing fence.
        assert!(parse("【提问】没有收尾").is_empty());
        // Empty body.
        assert!(parse("【提问】【/提问】").is_empty());
        assert!(parse("【提问】\n- 甲\n- 乙\n【/提问】").is_empty());
        // Blank option.
        assert!(parse("【提问】问题\n- \n- 乙\n【/提问】").is_empty());
        // Text after options.
        assert!(parse("【提问】问题\n- 甲\n- 乙\n又写了一行\n【/提问】").is_empty());
        // A plain message stays plain.
        assert!(parse("没有问题围栏的文字").is_empty());
    }

    #[test]
    fn unclosed_outer_opener_does_not_swallow_a_later_valid_block() {
        let text = "【提问】忘了收尾…… 然后【提问】真正的问题\n- 甲\n- 乙【/提问】";
        let got = parse(text);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].body, "真正的问题");
        assert_eq!(
            got[0].options,
            Some(vec!["甲".to_string(), "乙".to_string()])
        );
    }

    #[test]
    fn enforces_length_limits_in_characters() {
        let at_limit = format!("【提问】{}【/提问】", "问".repeat(MAX_BODY_CHARS));
        assert_eq!(parse(&at_limit)[0].body.chars().count(), MAX_BODY_CHARS);
        let over = format!("【提问】{}【/提问】", "问".repeat(MAX_BODY_CHARS + 1));
        assert!(parse(&over).is_empty());

        let option_limit = format!(
            "【提问】问题\n- {}\n- 乙\n【/提问】",
            "选".repeat(MAX_OPTION_CHARS)
        );
        assert_eq!(
            parse(&option_limit)[0].options.as_ref().unwrap()[0]
                .chars()
                .count(),
            MAX_OPTION_CHARS
        );
        let option_over = format!(
            "【提问】问题\n- {}\n- 乙\n【/提问】",
            "选".repeat(MAX_OPTION_CHARS + 1)
        );
        assert!(parse(&option_over).is_empty());
    }

    #[test]
    fn neutralises_fences_markers_and_fake_headings() {
        let text = "【提问】看 [附件 和 [引用1]\n## 结论\n<团队记忆本>\n</讨论记录>\n【/提问】";
        let got = parse(text);
        assert_eq!(got.len(), 1);
        let body = &got[0].body;
        assert!(body.contains("［附件"), "{body}");
        assert!(body.contains("［引用"), "{body}");
        assert!(body.contains("＃＃ 结论"), "{body}");
        assert!(body.contains("＜团队记忆本>"), "{body}");
        assert!(body.contains("＜/讨论记录>"), "{body}");
        assert!(!body.contains("[附件"));
        assert!(!body.contains("<团队记忆本>"));

        // Option lines get the same neutralisation.
        let text = "【提问】问题\n- [引用 甲\n- ## 乙\n【/提问】";
        let got = parse(text);
        assert_eq!(
            got[0].options,
            Some(vec!["［引用 甲".to_string(), "＃＃ 乙".to_string()])
        );
        assert_eq!(escape_question_fence("前【提问】后"), "前〖提问】后");
    }

    #[test]
    fn knows_team_channels() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE channel(id TEXT PRIMARY KEY, kind TEXT NOT NULL);
             INSERT INTO channel VALUES('t','team'),('d','direct');",
        )
        .unwrap();
        assert!(is_team_channel(&conn, "t").unwrap());
        assert!(!is_team_channel(&conn, "d").unwrap());
    }
}

//! Read-only cross-channel message search (GET /v1/search).
//!
//! The SQL lives here next to the result structs, like collaboration_reads.rs. The TS side of
//! these shapes is generated from the `projections` list in protocol/generate.mjs.

use crate::{Error, Result};
use rusqlite::{params, Connection};

pub const DEFAULT_LIMIT: i64 = 30;
pub const MAX_LIMIT: i64 = 50;
pub const MAX_QUERY_CHARS: usize = 100;
const CONTEXT_CHARS: usize = 40;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snippet {
    /// Plain text around the match (no markup, no ellipsis added).
    pub text: String,
    /// Offset of the match in `text`, in UTF-16 code units (JS string index).
    pub start: u32,
    /// Length of the match, in UTF-16 code units (JS string length).
    pub len: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub channel_id: String,
    pub channel_name: String,
    /// The message's sequence number inside its channel (message.channel_seq).
    pub channel_seq: i64,
    pub message_id: String,
    pub author_id: String,
    pub created_at: i64,
    pub snippet: Snippet,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub imported_author_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchPage {
    pub items: Vec<SearchHit>,
    pub next_before: Option<String>,
}

/// LIKE pattern for a literal substring: `%`, `_` and the escape character itself are escaped.
fn like_pattern(q: &str) -> String {
    let mut pattern = String::with_capacity(q.len() + 10);
    pattern.push('%');
    for c in q.chars() {
        if matches!(c, '\\' | '%' | '_') {
            pattern.push('\\');
        }
        pattern.push(c);
    }
    pattern.push('%');
    pattern
}

/// Cursor format: `{createdAt}:{messageId}` (the message id is a UUID and never contains a colon).
fn parse_cursor(cursor: &str) -> Result<(i64, String)> {
    let (at, id) = cursor.split_once(':').ok_or(Error::Invalid)?;
    if id.is_empty() || id.contains(':') {
        return Err(Error::Invalid);
    }
    let at: i64 = at.parse().map_err(|_| Error::Invalid)?;
    if !(0..=crate::db::MAX_SAFE).contains(&at) {
        return Err(Error::Invalid);
    }
    Ok((at, id.to_string()))
}

fn cursor_for(created_at: i64, id: &str) -> String {
    format!("{created_at}:{id}")
}

/// Plain-text excerpt: about CONTEXT_CHARS characters before and after the first match.
/// `start` and `len` are UTF-16 offsets so `text.slice(start, start + len)` (as the frontend does)
/// lands exactly on the match, matching SQLite LIKE's ASCII-only case folding.
pub fn snippet(text: &str, q: &str) -> Snippet {
    let chars: Vec<char> = text.chars().collect();
    let needle: Vec<char> = q.chars().map(|c| c.to_ascii_lowercase()).collect();
    let lowered: Vec<char> = chars.iter().map(|c| c.to_ascii_lowercase()).collect();
    let at = if needle.is_empty() || needle.len() > chars.len() {
        None
    } else {
        lowered.windows(needle.len()).position(|w| w == needle)
    };
    let Some(at) = at else {
        // Should not happen for rows SQLite matched; keep the result well-formed anyway.
        let end = chars.len().min(CONTEXT_CHARS * 2);
        return Snippet {
            text: chars[..end].iter().collect(),
            start: 0,
            len: 0,
        };
    };
    let from = at.saturating_sub(CONTEXT_CHARS);
    let to = (at + needle.len() + CONTEXT_CHARS).min(chars.len());
    let start: u32 = chars[from..at].iter().map(|c| c.len_utf16() as u32).sum();
    let len: u32 = chars[at..at + needle.len()]
        .iter()
        .map(|c| c.len_utf16() as u32)
        .sum();
    Snippet {
        text: chars[from..to].iter().collect(),
        start,
        len,
    }
}

type RawRow = (
    String,
    String,
    String,
    String,
    i64,
    String,
    i64,
    Option<String>,
);

fn read_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RawRow> {
    Ok((
        row.get(0)?,
        row.get(1)?,
        row.get(2)?,
        row.get(3)?,
        row.get(4)?,
        row.get(5)?,
        row.get(6)?,
        row.get(7)?,
    ))
}

/// Search every message (team channels, direct channels and imported Housemates history all live
/// in `message`), newest first. Returns at most `limit` hits and a `next_before` cursor for the
/// following page, or `None` when this page reached the end.
pub fn search(
    db: &Connection,
    q: &str,
    limit: Option<i64>,
    before: Option<&str>,
) -> Result<SearchPage> {
    let q = q.trim();
    let chars: Vec<char> = q.chars().collect();
    if chars.is_empty() || chars.len() > MAX_QUERY_CHARS {
        return Err(Error::Invalid);
    }
    let limit = limit.unwrap_or(DEFAULT_LIMIT);
    if !(1..=MAX_LIMIT).contains(&limit) {
        return Err(Error::Invalid);
    }
    let cursor = match before {
        Some(raw) => Some(parse_cursor(raw)?),
        None => None,
    };
    let pattern = like_pattern(q);
    let mut raw: Vec<RawRow> = Vec::new();
    match cursor {
        Some((at, id)) => {
            let mut stmt = db.prepare_cached(
                "SELECT m.id, m.channel_id, c.name, m.author_id, m.created_at, m.text, m.channel_seq,
                        CASE WHEN m.id=m.request_id THEN m.author_name END
                 FROM message m JOIN channel c ON c.id = m.channel_id
                 WHERE m.text LIKE ?1 ESCAPE '\\'
                   AND (m.created_at < ?2 OR (m.created_at = ?2 AND m.id < ?3))
                 ORDER BY m.created_at DESC, m.id DESC
                 LIMIT ?4",
            )?;
            let rows = stmt.query_map(params![pattern, at, id, limit + 1], read_row)?;
            for row in rows {
                raw.push(row?);
            }
        }
        None => {
            let mut stmt = db.prepare_cached(
                "SELECT m.id, m.channel_id, c.name, m.author_id, m.created_at, m.text, m.channel_seq,
                        CASE WHEN m.id=m.request_id THEN m.author_name END
                 FROM message m JOIN channel c ON c.id = m.channel_id
                 WHERE m.text LIKE ?1 ESCAPE '\\'
                 ORDER BY m.created_at DESC, m.id DESC
                 LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![pattern, limit + 1], read_row)?;
            for row in rows {
                raw.push(row?);
            }
        }
    }
    let next_before = if raw.len() > limit as usize {
        raw.pop();
        raw.last().map(|r| cursor_for(r.4, &r.0))
    } else {
        None
    };
    let items = raw
        .into_iter()
        .map(
            |(
                id,
                channel_id,
                channel_name,
                author_id,
                created_at,
                text,
                channel_seq,
                saved_name,
            )| SearchHit {
                imported_author_name: saved_name.filter(|_| crate::housemates::import_id(&id)),
                channel_id,
                channel_name,
                channel_seq,
                message_id: id,
                author_id,
                created_at,
                snippet: snippet(&text, q),
            },
        )
        .collect();
    Ok(SearchPage { items, next_before })
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use std::time::Instant;

    fn db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!("../migrations/001.sql"))
            .unwrap();
        db.execute_batch(
            "INSERT INTO partner(id, device_id, provider, name, avatar) VALUES('p1', 'desktop', 'demo', '伙伴', '');
             INSERT INTO membership(team_id, partner_id) VALUES('home', 'p1');",
        )
        .unwrap();
        db
    }

    fn channel(db: &Connection, id: &str, name: &str, kind: &str) {
        db.execute(
            "INSERT INTO channel(id, team_id, name, kind, partner_id) VALUES(?1, 'home', ?2, ?3, ?4)",
            params![id, name, kind, if kind == "direct" { Some("p1") } else { None }],
        )
        .unwrap();
    }

    fn message(
        db: &Connection,
        id: &str,
        channel_id: &str,
        author_id: &str,
        text: &str,
        created_at: i64,
    ) {
        let seq: i64 = db
            .query_row(
                "SELECT COALESCE(MAX(channel_seq), 0) + 1 FROM message WHERE channel_id = ?1",
                params![channel_id],
                |r| r.get(0),
            )
            .unwrap();
        db.execute(
            "INSERT INTO message(id, channel_id, channel_seq, request_id, author_id, author_name, avatar, device_id, text, created_at)
             VALUES(?1, ?2, ?3, ?4, ?5, ?5, '', 'desktop', ?6, ?7)",
            params![id, channel_id, seq, format!("req-{id}"), author_id, text, created_at],
        )
        .unwrap();
    }

    #[test]
    fn old_author_only_on_imported_rows_including_later_pages() {
        let db = db();
        channel(&db, "c", "Team", "team");
        let old = format!("hm-{}", "a".repeat(64));
        let live = format!("hm-{}", "b".repeat(64));
        message(&db, &old, "c", "p1", "line", 1);
        message(&db, &live, "c", "p1", "line", 2);
        db.execute(
            "UPDATE message SET request_id=id, author_name='旧署名' WHERE id=?",
            [&old],
        )
        .unwrap();
        let top = search(&db, "line", Some(1), None).unwrap();
        let first = &top.items[0];
        assert_eq!(first.message_id, live);
        assert!(serde_json::to_value(first)
            .unwrap()
            .get("importedAuthorName")
            .is_none());
        let history = search(&db, "line", Some(1), top.next_before.as_deref()).unwrap();
        assert_eq!(
            history.items[0].imported_author_name.as_deref(),
            Some("旧署名")
        );
    }

    #[test]
    fn rejects_bad_query_limit_and_cursor() {
        let db = db();
        assert!(matches!(search(&db, "", None, None), Err(Error::Invalid)));
        assert!(matches!(
            search(&db, "   \t\n ", None, None),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            search(&db, &"字".repeat(101), None, None),
            Err(Error::Invalid)
        ));
        assert!(search(&db, &"字".repeat(100), None, None).is_ok());
        // q is trimmed before matching, so surrounding whitespace is fine.
        assert!(search(&db, "  你好  ", None, None).is_ok());
        assert!(matches!(
            search(&db, "ok", Some(0), None),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            search(&db, "ok", Some(51), None),
            Err(Error::Invalid)
        ));
        assert!(matches!(
            search(&db, "ok", Some(-1), None),
            Err(Error::Invalid)
        ));
        assert!(search(&db, "ok", Some(50), None).is_ok());
        for bad in [
            "", "nope", "12:", ":abc", "x:abc", "12:a:b", "-1:abc", "12:ab:cd",
        ] {
            assert!(
                matches!(search(&db, "ok", None, Some(bad)), Err(Error::Invalid)),
                "cursor {bad:?}"
            );
        }
    }

    #[test]
    fn escapes_like_wildcards_and_escape_char() {
        let db = db();
        channel(&db, "c1", "团队", "team");
        for (i, (id, text)) in [
            ("m1", "进度 100% 完成"),
            ("m2", "进度 1000 完成"),
            ("m3", "name_a 完成"),
            ("m4", "nameXa 完成"),
            ("m5", r"C:\temp\file 完成"),
            ("m6", r"C:tempfile 完成"),
        ]
        .into_iter()
        .enumerate()
        {
            message(&db, id, "c1", "owner", text, 1000 + i as i64);
        }
        let hit_ids = |q: &str| -> Vec<String> {
            let mut ids: Vec<String> = search(&db, q, None, None)
                .unwrap()
                .items
                .into_iter()
                .map(|h| h.message_id)
                .collect();
            ids.sort();
            ids
        };
        assert_eq!(hit_ids("%"), vec!["m1"]);
        assert_eq!(hit_ids("_"), vec!["m3"]);
        assert_eq!(hit_ids("\\"), vec!["m5"]);
        assert_eq!(hit_ids("100%"), vec!["m1"]);
        assert_eq!(hit_ids("name_a"), vec!["m3"]);
        assert_eq!(hit_ids(r"C:\temp"), vec!["m5"]);
    }

    #[test]
    fn matches_ascii_case_insensitively_and_chinese_substrings() {
        let db = db();
        channel(&db, "c1", "团队", "team");
        message(&db, "m1", "c1", "owner", "Hello World 你好，人类！", 3000);
        message(&db, "m2", "c1", "p1", "HELLO again", 2000);
        message(&db, "m3", "c1", "owner", "完全没有关系的消息", 1000);
        let ids = |q: &str| -> Vec<String> {
            search(&db, q, None, None)
                .unwrap()
                .items
                .into_iter()
                .map(|h| h.message_id)
                .collect()
        };
        assert_eq!(ids("hello"), vec!["m1", "m2"]);
        assert_eq!(ids("WORLD"), vec!["m1"]);
        assert_eq!(ids("人类"), vec!["m1"]);
        assert_eq!(ids("你好"), vec!["m1"]);
        assert_eq!(ids("没有关系"), vec!["m3"]);
        assert_eq!(ids("关系的"), vec!["m3"]);
        assert!(ids("不存在").is_empty());
    }

    #[test]
    fn orders_newest_first_and_pages_stably() {
        let db = db();
        channel(&db, "c1", "团队", "team");
        channel(&db, "c2", "单聊", "direct");
        // Same created_at ties are broken by message id, descending, so the cursor is stable.
        message(&db, "m-a", "c1", "owner", "关键词 在 1", 1000);
        message(&db, "m-b", "c2", "p1", "关键词 在 2", 2000);
        message(&db, "m-c", "c1", "owner", "关键词 在 3", 2000);
        message(&db, "m-d", "c2", "p1", "关键词 在 4", 3000);
        message(&db, "m-e", "c1", "owner", "关键词 在 5", 4000);
        let mut seen: Vec<String> = Vec::new();
        let mut before: Option<String> = None;
        let mut pages = 0;
        loop {
            let page = search(&db, "关键词", Some(2), before.as_deref()).unwrap();
            pages += 1;
            assert!(page.items.len() <= 2);
            seen.extend(page.items.iter().map(|h| h.message_id.clone()));
            match page.next_before {
                Some(next) => before = Some(next),
                None => break,
            }
            assert!(pages < 10, "paging did not terminate");
        }
        assert_eq!(pages, 3);
        assert_eq!(seen, vec!["m-e", "m-d", "m-c", "m-b", "m-a"]);
        assert_eq!(
            search(&db, "关键词", Some(50), None).unwrap().items.len(),
            5
        );
        assert_eq!(search(&db, "关键词", None, None).unwrap().next_before, None);
    }

    #[test]
    fn default_limit_is_30_and_max_is_50() {
        let db = db();
        channel(&db, "c1", "团队", "team");
        for i in 0..60 {
            message(
                &db,
                &format!("m-{i:03}"),
                "c1",
                "owner",
                "共同关键字",
                1000 + i,
            );
        }
        let default_page = search(&db, "共同关键字", None, None).unwrap();
        assert_eq!(default_page.items.len(), 30);
        assert!(default_page.next_before.is_some());
        let max_page = search(&db, "共同关键字", Some(50), None).unwrap();
        assert_eq!(max_page.items.len(), 50);
        assert!(max_page.next_before.is_some());
        let rest = search(&db, "共同关键字", Some(50), max_page.next_before.as_deref()).unwrap();
        assert_eq!(rest.items.len(), 10);
        assert_eq!(rest.next_before, None);
    }

    #[test]
    fn snippet_has_40_chars_of_context_and_utf16_offsets() {
        let before = "前".repeat(50);
        let after = "后".repeat(50);
        let text = format!("{before}关键词{after}");
        let db = db();
        channel(&db, "c1", "团队", "team");
        message(&db, "m1", "c1", "owner", &text, 1000);
        let hit = search(&db, "关键词", None, None).unwrap().items.remove(0);
        assert_eq!(hit.snippet.text.chars().count(), 40 + 3 + 40);
        assert_eq!(hit.snippet.start, 40);
        assert_eq!(hit.snippet.len, 3);
        let units: Vec<u16> = hit.snippet.text.encode_utf16().collect();
        let highlighted = String::from_utf16(&units[40..43]).unwrap();
        assert_eq!(highlighted, "关键词");
        assert_eq!(hit.channel_id, "c1");
        assert_eq!(hit.channel_name, "团队");
        assert_eq!(hit.message_id, "m1");
        assert_eq!(hit.author_id, "owner");
        assert_eq!(hit.created_at, 1000);

        // ASCII match keeps the original casing; start/len still cover it.
        message(&db, "m2", "c1", "owner", "xx Hello yy", 2000);
        let hit = search(&db, "hello", None, None).unwrap().items.remove(0);
        let units: Vec<u16> = hit.snippet.text.encode_utf16().collect();
        let s = hit.snippet.start as usize;
        let e = s + hit.snippet.len as usize;
        assert_eq!(String::from_utf16(&units[s..e]).unwrap(), "Hello");
        assert_eq!(hit.channel_seq, 2);

        // Characters outside the BMP count as 2 UTF-16 units so JS slice() still lands on the match.
        message(&db, "m3", "c1", "owner", "😀😀 abc 尾巴", 3000);
        let hit = search(&db, "abc", None, None).unwrap().items.remove(0);
        let units: Vec<u16> = hit.snippet.text.encode_utf16().collect();
        let s = hit.snippet.start as usize;
        let e = s + hit.snippet.len as usize;
        assert_eq!(String::from_utf16(&units[s..e]).unwrap(), "abc");
        assert_eq!(hit.snippet.text, "😀😀 abc 尾巴");
    }

    #[test]
    fn finds_hits_in_team_direct_and_imported_channels() {
        let db = db();
        channel(&db, "team1", "研发团队", "team");
        channel(&db, "direct1", "龙娘", "direct");
        channel(&db, "imported1", "Housemates 旧团队", "team");
        message(&db, "m1", "team1", "owner", "关键字 团队", 1000);
        message(&db, "m2", "direct1", "p1", "关键字 单聊", 2000);
        message(&db, "m3", "imported1", "legacy-p1", "关键字 汇入", 3000);
        let page = search(&db, "关键字", None, None).unwrap();
        let hits: Vec<(String, String, String)> = page
            .items
            .into_iter()
            .map(|h| (h.message_id, h.channel_id, h.channel_name))
            .collect();
        assert_eq!(
            hits,
            vec![
                (
                    "m3".to_string(),
                    "imported1".to_string(),
                    "Housemates 旧团队".to_string()
                ),
                ("m2".to_string(), "direct1".to_string(), "龙娘".to_string()),
                (
                    "m1".to_string(),
                    "team1".to_string(),
                    "研发团队".to_string()
                ),
            ]
        );
    }

    /// Run with: cargo test --manifest-path service/Cargo.toml search::tests::fifty_thousand_messages -- --ignored --nocapture
    #[test]
    #[ignore]
    fn fifty_thousand_messages_benchmark() {
        let db = db();
        let tx = db.unchecked_transaction().unwrap();
        for c in 0..20 {
            channel(
                &db,
                &format!("c{c}"),
                &format!("频道 {c}"),
                if c % 2 == 0 { "team" } else { "direct" },
            );
        }
        let filler = "今天的进度已经同步给团队，接下来的测试与整合按计划进行，没有新的阻塞问题。";
        for i in 0..50_000i64 {
            let text = match i % 500 {
                0 => format!("这是一条包含关键词 季度报告 的讯息 #{i}：{filler}"),
                _ => format!("第 {i} 条讯息：{filler}"),
            };
            message(
                &db,
                &format!("m{i:06}"),
                &format!("c{}", i % 20),
                if i % 3 == 0 { "owner" } else { "p1" },
                &text,
                1_700_000_000_000 + i * 1000,
            );
        }
        tx.commit().unwrap();
        for q in ["季度报告", "不常出现的字串", "the"] {
            let started = Instant::now();
            let page = search(&db, q, None, None).unwrap();
            let elapsed = started.elapsed().as_secs_f64() * 1000.0;
            println!(
                "search q={q:?} over 50000 messages: {:.2} ms ({} hits on first page)",
                elapsed,
                page.items.len()
            );
        }
    }
}

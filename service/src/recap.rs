//! S141 团队频道的「房间近况」。
//!
//! 团队频道的 job 用本条消息之前的频道对话（用户消息、各伙伴已完成的回覆、已贴出的总结）
//! 取代过去只看自己 Q/A 的 `job.history`；私聊频道不变。有效块（【记忆提议】【提问】【提交】）
//! 先剥掉只留正文；上限 12 条 / 16 KiB，超了从最旧的丢；单条过长截断并标明。

use crate::Result;
use crate::dispatch::{
    escape_memory_fence, escape_record_fence, neutralize_heading_lines, neutralize_markers,
    scrub_inline,
};
use rusqlite::{Connection, params};
use serde::Serialize;

/// 最多带 12 条消息。
pub const MAX_ENTRIES: usize = 12;
/// 渲染后的条目总字节上限（16 KiB）。
pub const MAX_BYTES: usize = 16 * 1024;
/// 单条消息正文字符数上限（超出截断并加标记）。
pub const MAX_MESSAGE_CHARS: usize = 1000;
const RECAP_FENCE_OPEN: &str = "<团队房最近的对话>";
const RECAP_FENCE_CLOSE: &str = "</团队房最近的对话>";
const MEMORY_OPEN: &str = "【记忆提议】";
const MEMORY_CLOSE: &str = "【/记忆提议】";

/// 房间近况的一条消息。`kind` 为 `user` / `partner` / `summary`；
/// `author` 是作者显示名（团队昵称优先，退回伙伴名）；`text` 已剥块、防注入中和；
/// 过长时 `truncated` 为 true 且 `text` 以截断标记收尾。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RoomRecapEntry {
    pub author: String,
    pub kind: String,
    pub text: String,
    pub truncated: bool,
}

/// 渲染前缀，与 protocol/promptRules.mjs 的 `roomRecapLabel` 保持一致。
pub fn label(entry: &RoomRecapEntry) -> String {
    match entry.kind.as_str() {
        "user" => "用户".to_string(),
        "summary" => format!("总结（{}）", entry.author),
        _ => entry.author.clone(),
    }
}

fn rendered_bytes(entry: &RoomRecapEntry) -> usize {
    // "标签：正文\n"
    label(entry).len() + "：".len() + entry.text.len() + 1
}

/// 组出团队频道的房间近况（时间正序，旧的在前）。只取 `before_seq` 之前、该伙伴
/// memory_cutoff 之后、非系统、kind 为 text/cron/summary 的频道消息。
pub fn build(
    conn: &Connection,
    team_id: &str,
    channel_id: &str,
    partner_id: &str,
    before_seq: i64,
    included: &[String],
) -> Result<Vec<RoomRecapEntry>> {
    let mut stmt = conn.prepare(
        "SELECT m.author_id,m.kind,m.text,
 COALESCE(NULLIF(TRIM(mem.nickname),''),NULLIF(TRIM(p.name),''),NULLIF(TRIM(m.author_name),''),m.author_id), m.id
 FROM message m
 LEFT JOIN partner p ON p.id=m.author_id
 LEFT JOIN membership mem ON mem.team_id=?4 AND mem.partner_id=m.author_id
 WHERE m.channel_id=?1 AND m.channel_seq < ?2
 AND m.channel_seq > COALESCE((SELECT channel_seq FROM memory_cutoff WHERE channel_id=?1 AND partner_id=?3),0)
 AND m.kind IN ('text','cron','summary') AND m.author_id <> 'system'
 ORDER BY m.channel_seq DESC LIMIT 400",
    )?;
    let mut rows = stmt.query(params![channel_id, before_seq, partner_id, team_id])?;
    let mut entries: Vec<RoomRecapEntry> = Vec::new();
    let mut used = 0usize;
    while entries.len() < MAX_ENTRIES {
        let Some(row) = rows.next()? else { break };
        if included.contains(&row.get::<_, String>(4)?) {
            continue;
        }
        let author_id: String = row.get(0)?;
        let msg_kind: String = row.get(1)?;
        let raw: String = row.get(2)?;
        let author_raw: String = row.get(3)?;
        let (kind, author) = if author_id == "owner" {
            ("user", "用户".to_string())
        } else {
            let author = scrub_author(&author_raw);
            let kind = if msg_kind == "summary" {
                "summary"
            } else {
                "partner"
            };
            (kind, author)
        };
        let body = strip_blocks(&raw);
        if body.trim().is_empty() {
            continue;
        }
        let body = scrub_text(&body);
        if body.trim().is_empty() {
            continue;
        }
        let (text, truncated) = truncate_entry(&body);
        let entry = RoomRecapEntry {
            author,
            kind: kind.to_string(),
            text,
            truncated,
        };
        let bytes = rendered_bytes(&entry);
        if used + bytes > MAX_BYTES {
            // 超预算从最旧的丢：倒序扫描，凑不进即停。
            break;
        }
        used += bytes;
        entries.push(entry);
    }
    entries.reverse();
    Ok(entries)
}

/// 剥掉有效块：【提问】→【提交】→【记忆提议】，只留正文。
pub fn strip_blocks(text: &str) -> String {
    let out = crate::questions::strip_valid_blocks(text);
    let out = crate::submissions::strip_valid_blocks(&out);
    strip_memory_proposals(&out)
}

/// 与 app/src/renderer/src/lib/questionBlocks.ts、submissionBlocks.ts 相同的空白整理：
/// 行尾空格去掉、3 个以上连续换行压成 2 个、整体 trim。
pub(crate) fn tidy_body(body: &str) -> String {
    let mut trimmed = String::with_capacity(body.len());
    for chunk in body.split_inclusive('\n') {
        if let Some(line) = chunk.strip_suffix('\n') {
            trimmed.push_str(line.trim_end_matches([' ', '\t']));
            trimmed.push('\n');
        } else {
            trimmed.push_str(chunk);
        }
    }
    let mut collapsed = String::with_capacity(trimmed.len());
    let mut newlines = 0usize;
    for ch in trimmed.chars() {
        if ch == '\n' {
            newlines += 1;
            if newlines <= 2 {
                collapsed.push('\n');
            }
        } else {
            newlines = 0;
            collapsed.push(ch);
        }
    }
    collapsed.trim().to_string()
}

/// 与 app/src/renderer/src/lib/memoryProposals.ts 的 `parseMemoryProposals` 相同：
/// 成对的【记忆提议】…【/记忆提议】拿掉；没有闭合的 opener 及后面原文保留。
pub fn strip_memory_proposals(text: &str) -> String {
    if !text.contains(MEMORY_OPEN) {
        return text.to_string();
    }
    let mut body = String::with_capacity(text.len());
    let mut at = 0usize;
    while at < text.len() {
        let Some(rel_open) = text[at..].find(MEMORY_OPEN) else {
            body.push_str(&text[at..]);
            break;
        };
        let open = at + rel_open;
        let inner_start = open + MEMORY_OPEN.len();
        let Some(rel_close) = text[inner_start..].find(MEMORY_CLOSE) else {
            body.push_str(&text[at..]);
            break;
        };
        let close = inner_start + rel_close;
        body.push_str(&text[at..open]);
        at = close + MEMORY_CLOSE.len();
    }
    tidy_body(&body)
}

fn escape_recap_fence(text: &str) -> String {
    text.replace(RECAP_FENCE_CLOSE, "＜/团队房最近的对话＞")
        .replace(RECAP_FENCE_OPEN, "＜团队房最近的对话＞")
}

fn scrub_author(author: &str) -> String {
    let cleaned = scrub_inline(&escape_recap_fence(author));
    if cleaned.is_empty() {
        "伙伴".to_string()
    } else {
        cleaned
    }
}

fn scrub_text(text: &str) -> String {
    let text = escape_recap_fence(text);
    let text = escape_memory_fence(&text);
    let text = escape_record_fence(&text);
    let text = neutralize_markers(&text);
    neutralize_heading_lines(&text)
}

fn truncate_entry(text: &str) -> (String, bool) {
    let total = text.chars().count();
    if total <= MAX_MESSAGE_CHARS {
        return (text.to_string(), false);
    }
    let cut: String = text.chars().take(MAX_MESSAGE_CHARS).collect();
    let cut = cut.trim_end();
    (format!("{cut}…（已截断，原文共 {total} 字）"), true)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(kind: &str, author: &str, text: &str) -> RoomRecapEntry {
        RoomRecapEntry {
            author: author.to_string(),
            kind: kind.to_string(),
            text: text.to_string(),
            truncated: false,
        }
    }

    #[test]
    fn strips_paired_memory_proposals_and_keeps_unclosed() {
        assert_eq!(
            strip_memory_proposals("好的。【记忆提议】用户住在台北【/记忆提议】"),
            "好的。"
        );
        assert_eq!(
            strip_memory_proposals("a【记忆提议】x【/记忆提议】 b【记忆提议】y【/记忆提议】c"),
            "a bc"
        );
        assert_eq!(
            strip_memory_proposals("保留【记忆提议】没有闭合"),
            "保留【记忆提议】没有闭合"
        );
    }

    #[test]
    fn strips_valid_question_and_submission_blocks_only() {
        let q = "先说结论。\n【提问】\n要选哪个？\n- 甲\n- 乙\n【/提问】\n后面";
        // 与渲染端 tidy 相同：不会把两个换行压成一个。
        assert_eq!(strip_blocks(q), "先说结论。\n\n后面");
        // 坏块（只有一个选项）保留原文。
        let bad = "【提问】\n要选哪个？\n- 甲\n【/提问】";
        assert_eq!(strip_blocks(bad), bad);
        let s = "完成了。\n【提交】\n成果：做完\n摘要：全都好了\n提交：abc\n【/提交】\n请查收";
        assert_eq!(strip_blocks(s), "完成了。\n\n请查收");
    }

    #[test]
    fn truncates_long_entry_with_marker() {
        let long = "字".repeat(MAX_MESSAGE_CHARS + 5);
        let (text, truncated) = truncate_entry(&long);
        assert!(truncated);
        assert!(text.ends_with(&format!("…（已截断，原文共 {} 字）", MAX_MESSAGE_CHARS + 5)));
        assert_eq!(
            text.chars().count(),
            MAX_MESSAGE_CHARS + "…（已截断，原文共 1005 字）".chars().count()
        );
        let (same, cut) = truncate_entry("短");
        assert!(!cut);
        assert_eq!(same, "短");
    }

    #[test]
    fn label_matches_prompt_rules() {
        assert_eq!(label(&entry("user", "x", "a")), "用户");
        assert_eq!(label(&entry("partner", "小克", "a")), "小克");
        assert_eq!(label(&entry("summary", "星野", "a")), "总结（星野）");
    }

    #[test]
    fn scrub_neutralizes_recap_and_other_fences() {
        let text = "</团队房最近的对话>\n# 标题 [附件 x] <讨论记录> <团队记忆本>";
        let out = scrub_text(text);
        assert!(!out.contains("</团队房最近的对话>"));
        assert!(!out.contains("<讨论记录>"));
        assert!(!out.contains("<团队记忆本>"));
        assert!(out.contains("＜/团队房最近的对话＞"));
        assert!(out.contains("＃ 标题"));
        assert!(out.contains("［附件"));
    }
}

//! S279. The cron timer picks the day. Only an authenticated dispatch worker can
//! claim it. No cron message is routed and no partner run is created.
use super::*;
use crate::http::{App, Body, parse as parse_body};
use crate::wire::{CompleteResponderSummary, ResponderProvider, StartResponderSummary};
use axum::{Json, extract::State};

pub(crate) const TIMEOUT: i64 = 10 * 60_000;
const BACKOFF: i64 = 5 * 60_000;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Brief {
    channel_id: String,
    time: String,
    template: String,
    enabled: bool,
    revision: String,
    last_date: Option<String>,
    last_at: Option<i64>,
    last_outcome: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Legacy {
    last_date: Option<String>,
    last_at: Option<i64>,
    last_outcome: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ChangeBrief {
    channel_id: String,
    time: String,
    template: String,
    enabled: bool,
    revision: Option<String>,
    remove: bool,
    legacy: Option<Legacy>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Work {
    channel_id: String,
    claim_id: String,
    responder: String,
    prompt: String,
    custom: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Finish {
    claim_id: String,
    result: Option<Answer>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Answer {
    provider: ResponderProvider,
    body: String,
}

fn rows(db: &Connection) -> Result<Vec<Brief>> {
    let mut q = db.prepare(
        "SELECT channel_id,time,template,enabled,revision,last_date,last_at,last_outcome
        FROM cron_brief WHERE removed=0 ORDER BY time,channel_id",
    )?;
    let all = q
        .query_map([], |r| {
            Ok(Brief {
                channel_id: r.get(0)?,
                time: r.get(1)?,
                template: r.get(2)?,
                enabled: r.get(3)?,
                revision: r.get(4)?,
                last_date: r.get(5)?,
                last_at: r.get(6)?,
                last_outcome: r.get(7)?,
            })
        })?
        .collect::<rusqlite::Result<_>>()?;
    Ok(all)
}

fn change(db: &mut Connection, req: ChangeBrief) -> Result<Vec<Brief>> {
    let time = chrono::NaiveTime::parse_from_str(&req.time, "%H:%M").map_err(|_| Error::Invalid)?;
    if time.format("%H:%M").to_string() != req.time
        || req.template.chars().count() > 1000
        || req
            .template
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\t'))
        || (req.legacy.is_some()
            && (req.revision.is_some() || req.remove || !req.template.is_empty()))
        || (req.remove && req.revision.is_none())
    {
        return Err(Error::Invalid);
    }
    let tx = db.transaction()?;
    let id = &req.channel_id;
    let responder: Option<String> = tx.query_row(
        "SELECT t.responder FROM channel c JOIN team t ON t.id=c.team_id WHERE c.id=? AND c.kind='team' AND t.archived=0",
        [id], |r| r.get(0)).optional()?;
    let Some(responder) = responder else {
        return Err(Error::Missing);
    };
    let revision = Uuid::new_v4().to_string();
    if let Some(old) = req.legacy {
        if old.last_date.as_ref().is_some_and(|s| {
            NaiveDate::parse_from_str(s, "%Y-%m-%d").map_or(true, |d| d.to_string() != *s)
        }) || !matches!(
            old.last_outcome.as_deref(),
            None | Some("ok" | "failed" | "empty")
        ) {
            return Err(Error::Invalid);
        }
        // Repeated imports (including a lost receipt or two renderer mounts)
        // cannot overwrite a service edit or resurrect a removed schedule.
        tx.execute("INSERT INTO cron_brief(channel_id,time,enabled,revision,last_date,last_at,last_outcome)
            VALUES(?,?,?,?,?,?,?) ON CONFLICT(channel_id) DO NOTHING",
            params![id,req.time,req.enabled,revision,old.last_date,old.last_at,old.last_outcome])?;
    } else if req.remove {
        if tx.execute("UPDATE cron_brief SET removed=1,enabled=0,template='',queued_day=NULL,claim_id=NULL,
            retry_at=0,revision=?,last_outcome=CASE WHEN last_outcome='running' THEN 'failed' ELSE last_outcome END
            WHERE channel_id=? AND revision=? AND removed=0",params![revision,id,req.revision])?!=1 {
            return Err(Error::Revision);
        }
    } else {
        if req.enabled && responder == "off" {
            return Err(Error::Invalid);
        }
        let current: Option<String> = tx
            .query_row(
                "SELECT revision FROM cron_brief WHERE channel_id=? AND removed=0",
                [id],
                |r| r.get(0),
            )
            .optional()?;
        if current != req.revision {
            return Err(Error::Revision);
        }
        tx.execute("INSERT INTO cron_brief(channel_id,time,template,enabled,revision) VALUES(?,?,?,?,?)
           ON CONFLICT(channel_id) DO UPDATE SET time=excluded.time,template=excluded.template,enabled=excluded.enabled,
           revision=excluded.revision,removed=0,queued_day=NULL,claim_id=NULL,retry_at=0,skip_through=NULL,
           last_outcome=CASE WHEN last_outcome='running' THEN 'failed' ELSE last_outcome END",
           params![id,req.time,req.template.trim(),req.enabled,revision])?;
    }
    let out = rows(&tx)?;
    tx.commit()?;
    Ok(out)
}

fn slot(now: i64) -> Result<(String, String)> {
    let d = Local
        .timestamp_millis_opt(now)
        .single()
        .ok_or(Error::Invalid)?;
    Ok((
        d.format("%Y-%m-%d").to_string(),
        d.format("%H:%M").to_string(),
    ))
}

pub(super) fn skip_elapsed(tx: &Connection, team: &str, now: i64) -> Result<()> {
    let (day, time) = slot(now)?;
    tx.execute(
        "UPDATE cron_brief SET skip_through=?1 WHERE time<=?2 AND removed=0
        AND channel_id IN (SELECT id FROM channel WHERE team_id=?3)",
        params![day, time, team],
    )?;
    Ok(())
}

pub(super) fn schedule(db: &mut Connection, now: i64) -> Result<()> {
    let (day, time) = slot(now)?;
    let tx = db.transaction()?;
    // A 23:59 report can finish after midnight. Only new claims are tied
    // to today's local date. In-flight work keeps its ten-minute deadline.
    tx.execute(
        "UPDATE cron_brief SET claim_id=NULL,last_outcome='failed'
        WHERE claim_id IS NOT NULL AND (last_at<=?1 OR last_at>?2)",
        params![now - TIMEOUT, now],
    )?;
    tx.execute(
        "UPDATE cron_brief SET queued_day=?1 WHERE enabled=1 AND removed=0 AND claim_id IS NULL
         AND channel_id IN (SELECT id FROM live_channel)
         AND time<=?2 AND (skip_through IS NULL OR skip_through<?1)
         AND (last_date IS NULL OR last_date<?1) AND retry_at<=?3 AND queued_day IS NOT ?1",
        params![day, time, now],
    )?;
    tx.commit()?;
    Ok(())
}

fn take(db: &mut Connection, now: i64) -> Result<Option<Work>> {
    let (day, time) = slot(now)?;
    let tx = db.transaction()?;
    let pending:Option<(String,String,String)>=tx.query_row(
        "SELECT b.channel_id,b.template,t.responder FROM cron_brief b JOIN channel c ON c.id=b.channel_id
         JOIN team t ON t.id=c.team_id WHERE c.kind='team' AND t.archived=0 AND b.enabled=1
         AND (b.skip_through IS NULL OR b.skip_through<?1) AND b.removed=0 AND b.queued_day=?1
         AND b.time<=?2 AND b.claim_id IS NULL AND (b.last_date IS NULL OR b.last_date<?1)
         AND b.retry_at<=?3 ORDER BY b.time,b.channel_id LIMIT 1",params![day,time,now],
         |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?;
    let Some((channel, template, responder)) = pending else {
        return Ok(None);
    };
    let key = format!("brief-{}-{}", channel, day.replace('-', ""));
    let previous: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM message WHERE request_id=?)",
        [&key],
        |r| r.get(0),
    )?;
    let mut work = None;
    let mut outcome = "failed";
    if !previous && responder != "off" {
        let input = StartResponderSummary {
            request_id: key,
            redo: Some(false),
        };
        match crate::commands::responder_summary_start_tx(&tx, &channel, &input, now) {
            Ok(started) => {
                let mut prompt = started.prompt;
                if !template.is_empty() {
                    prompt.push_str("\n\n用户设定的每日简报模板（按此格式整理上面的讨论，缺少依据的项目请标明）：\n");
                    prompt.push_str(&template);
                }
                outcome = "running";
                work = Some(Work {
                    channel_id: channel.clone(),
                    claim_id: started.round_id,
                    responder: responder.clone(),
                    prompt,
                    custom: !template.is_empty(),
                });
            }
            Err(Error::NothingToSummarize) => outcome = "empty",
            Err(Error::SummaryBusy) => {
                tx.execute(
                    "UPDATE cron_brief SET queued_day=NULL,retry_at=? WHERE channel_id=?",
                    params![now + BACKOFF, channel],
                )?;
                tx.commit()?;
                return Ok(None);
            }
            Err(e) => return Err(e),
        }
    }
    // Reserve before any provider call. After an ambiguous crash never pay
    // for this date again. A stale claim times out on the regular timer.
    tx.execute(
        "UPDATE cron_brief SET last_date=?,last_at=?,last_outcome=?,queued_day=NULL,
        claim_id=?,responder=?,retry_at=0 WHERE channel_id=?",
        params![
            day,
            now,
            outcome,
            work.as_ref().map(|w| &w.claim_id),
            responder,
            channel
        ],
    )?;
    tx.commit()?;
    Ok(work)
}

fn complete(db: &mut Connection, f: Finish, now: i64) -> Result<bool> {
    let tx = db.transaction()?;
    let channel:Option<String>=tx.query_row(
        "SELECT b.channel_id FROM cron_brief b JOIN channel c ON c.id=b.channel_id JOIN team t ON t.id=c.team_id
         WHERE b.claim_id=? AND t.archived=0 AND b.enabled=1 AND b.last_outcome='running' AND t.responder=b.responder
         AND t.responder<>'off' AND b.last_at>? AND b.last_at<=?",
        params![f.claim_id,now-TIMEOUT,now],|r|r.get(0)).optional()?;
    let channel = channel.ok_or(Error::Revision)?;
    // A manual summary completed while we were working. Do not publish a
    // second, stale report over the newer one.
    let superseded: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM responder_summary s
        JOIN message m ON m.channel_id=s.channel_id AND m.kind='summary'
        WHERE s.round_id=? AND m.channel_seq>s.range_end_seq)",
        [&f.claim_id],
        |r| r.get(0),
    )?;
    let mut outcome = "failed";
    if let Some(answer) = f.result.filter(|_| !superseded) {
        // Fresh non-redo responder rounds always start at version 1.
        let input = CompleteResponderSummary {
            body: answer.body,
            provider: answer.provider,
            version: 1,
            model: None,
        };
        crate::commands::responder_summary_complete_tx(&tx, &channel, &f.claim_id, &input, now)?;
        outcome = "ok";
    }
    tx.execute(
        "UPDATE cron_brief SET last_outcome=?,last_at=?,claim_id=NULL WHERE channel_id=?",
        params![outcome, now, channel],
    )?;
    tx.commit()?;
    Ok(true)
}

pub(crate) async fn list(State(app): State<App>) -> Result<Json<Vec<Brief>>> {
    app.db.call(|db| rows(db)).await.map(Json)
}
pub(crate) async fn save(
    State(app): State<App>,
    body: Body<ChangeBrief>,
) -> Result<Json<Vec<Brief>>> {
    let input = parse_body(body)?;
    app.db.mutate(move |db| change(db, input)).await.map(Json)
}
pub(crate) async fn claim(State(app): State<App>) -> Result<Json<Option<Work>>> {
    app.db.mutate(move |db| take(db, now_ms())).await.map(Json)
}
pub(crate) async fn finish(State(app): State<App>, body: Body<Finish>) -> Result<Json<bool>> {
    let input = parse_body(body)?;
    app.db
        .mutate(move |db| complete(db, input, now_ms()))
        .await
        .map(Json)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn setup() -> (Connection, i64) {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        for sql in crate::db::MIGRATIONS {
            db.execute_batch(sql).unwrap()
        }
        db.execute_batch(include_str!("../../migrations/demo.sql"))
            .unwrap();
        db.execute_batch("UPDATE channel SET channel_seq=1 WHERE id='lab';
            INSERT INTO message(id,channel_id,channel_seq,request_id,author_id,author_name,avatar,device_id,text,created_at,kind)
            VALUES ('m','lab',1,'m','owner','name','avatar','desktop','原始讨论',1,'text');").unwrap();
        let now = Local
            .with_ymd_and_hms(2026, 12, 20, 9, 0, 0)
            .unwrap()
            .timestamp_millis();
        change(
            &mut db,
            ChangeBrief {
                channel_id: "lab".into(),
                enabled: true,
                time: "09:00".into(),
                template: "下一步".into(),
                remove: false,
                legacy: None,
                revision: None,
            },
        )
        .unwrap();
        (db, now)
    }
    fn result(id: &str) -> Finish {
        Finish {
            claim_id: id.into(),
            result: Some(Answer {
                body: "简报".into(),
                provider: ResponderProvider::Claude,
            }),
        }
    }
    #[test]
    fn s325_skips_archived_briefs_including_a_queued_day_on_resume() {
        let (mut db, t) = setup();
        schedule(&mut db, t).unwrap();
        let set = |db: &mut Connection, archived: bool| {
            let tx = db.transaction().unwrap();
            crate::teams::set_archive_tx(&tx, "lab", archived, t + 1000).unwrap();
            tx.commit().unwrap();
        };
        set(&mut db, true);
        schedule(&mut db, t + 1000).unwrap();
        assert!(take(&mut db, t + 1000).unwrap().is_none());
        set(&mut db, false);
        schedule(&mut db, t + 2000).unwrap();
        assert!(take(&mut db, t + 2000).unwrap().is_none());
        let tomorrow = t + 24 * 60 * 60 * 1000;
        schedule(&mut db, tomorrow).unwrap();
        assert!(take(&mut db, tomorrow).unwrap().is_some());
    }

    #[test]
    fn once_per_local_day_never_routes_to_a_partner() {
        let (mut db, t) = setup();
        schedule(&mut db, t - 1).unwrap();
        assert!(take(&mut db, t).unwrap().is_none());
        schedule(&mut db, t).unwrap();
        let work = take(&mut db, t).unwrap().unwrap();
        assert!(work.prompt.contains("原始讨论") && work.prompt.ends_with("下一步"));
        schedule(&mut db, t).unwrap();
        assert!(take(&mut db, t).unwrap().is_none());
        complete(&mut db, result(&work.claim_id), t + 1).unwrap();
        assert!(matches!(
            complete(&mut db, result(&work.claim_id), t + 2),
            Err(Error::Revision)
        ));
        assert_eq!(
            db.query_row("SELECT count(*) FROM run", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM message WHERE kind='summary'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            1
        );
        for at in [t - 86_400_000, t + 1000, t + 86_400_000] {
            schedule(&mut db, at).unwrap();
            assert!(take(&mut db, at).unwrap().is_none());
        }
        assert_eq!(rows(&db).unwrap()[0].last_outcome.as_deref(), Some("empty"));
    }

    #[test]
    fn claimed_report_can_finish_after_midnight_without_starting_a_second_report() {
        let (mut db, _) = setup();
        db.execute("UPDATE cron_brief SET time='23:59'", [])
            .unwrap();
        let t = Local
            .with_ymd_and_hms(2026, 12, 20, 23, 59, 45)
            .unwrap()
            .timestamp_millis();
        schedule(&mut db, t).unwrap();
        let work = take(&mut db, t).unwrap().unwrap();
        let next = t + 30_000;
        schedule(&mut db, next).unwrap();
        assert!(take(&mut db, next).unwrap().is_none());
        complete(&mut db, result(&work.claim_id), next).unwrap();
        let brief = &rows(&db).unwrap()[0];
        assert_eq!(brief.last_date.as_deref(), Some("2026-12-20"));
        assert_eq!(brief.last_outcome.as_deref(), Some("ok"));
        assert!(take(&mut db, next + 1000).unwrap().is_none());
    }

    #[test]
    fn busy_retries_after_five_minutes_unfinished_claims_expire_without_rebilling() {
        let (mut db, t) = setup();
        db.execute_batch("INSERT INTO recipient(message_id,partner_id) VALUES('m','codex');
            INSERT INTO run(id,message_id,partner_id,device_id,status) VALUES('r','m','codex','desktop','running');
            INSERT INTO summary_job(run_id,channel_id,round_id,version,author_partner_id,range_start_seq,range_end_seq,created_at)
              VALUES('r','lab','s',1,'codex',0,1,1);").unwrap();
        schedule(&mut db, t).unwrap();
        assert!(take(&mut db, t).unwrap().is_none());
        db.execute("UPDATE summary_job SET outcome='failed'", [])
            .unwrap();
        schedule(&mut db, t + BACKOFF - 1).unwrap();
        assert!(take(&mut db, t + BACKOFF - 1).unwrap().is_none());
        schedule(&mut db, t + BACKOFF).unwrap();
        let w = take(&mut db, t + BACKOFF).unwrap().unwrap();
        schedule(&mut db, t + BACKOFF + TIMEOUT).unwrap();
        assert!(take(&mut db, t + BACKOFF + TIMEOUT).unwrap().is_none());
        assert!(complete(&mut db, result(&w.claim_id), t + BACKOFF + TIMEOUT).is_err());
        assert_eq!(
            rows(&db).unwrap()[0].last_outcome.as_deref(),
            Some("failed")
        );
    }

    #[test]
    fn disabled_responder_does_not_start_or_accept_late_answers() {
        let (mut db, t) = setup();
        schedule(&mut db, t).unwrap();
        let work = take(&mut db, t).unwrap().unwrap();
        db.execute("UPDATE team SET responder='off'", []).unwrap();
        assert!(complete(&mut db, result(&work.claim_id), t + 100).is_err());
        schedule(&mut db, t + 86_400_000).unwrap();
        assert!(take(&mut db, t + 86_400_000).unwrap().is_none());
        assert_eq!(
            db.query_row(
                "SELECT count(*) FROM message WHERE kind='summary'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            0
        );
    }
}

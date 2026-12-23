use crate::{
    Error, Result, activity,
    commands::Command,
    db::{self, BATCH, Db, MAX_SAFE},
    dispatch, forget as forget_store,
    housemates::Imports,
    partners as partner_store, teams,
    wire::*,
};
use axum::{
    Json, Router,
    extract::{
        DefaultBodyLimit, Path, Query, Request, State, WebSocketUpgrade,
        rejection::JsonRejection,
        ws::{CloseFrame, Message as Frame, WebSocket},
    },
    http::{HeaderMap, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use rusqlite::OptionalExtension;
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;
use tokio::time::timeout;
use uuid::Uuid;

#[derive(Clone)]
pub(crate) struct App {
    pub(crate) db: Db,
    imports: Imports,
    host: String,
    auth: Arc<Mutex<Auth>>,
    pub(crate) pairing: crate::pairing::Pairing,
    pub(crate) remote: crate::remote_http::RemoteHub,
}
enum Auth {
    Bootstrap(String, Instant),
    Session(String, DesktopIdentity),
}

/// Issued exclusively by the local bootstrap exchange, never deserialized.
/// A paired device proof cannot construct a desktop approval credential.
#[derive(Clone, Copy)]
pub(crate) struct DesktopIdentity(&'static str);
impl DesktopIdentity {
    pub(crate) fn id(self) -> &'static str {
        self.0
    }

    #[cfg(test)]
    pub(crate) fn fixture(id: &'static str) -> Self {
        Self(id)
    }
}
impl App {
    fn authenticated(&self, token: &str) -> Option<DesktopIdentity> {
        match self.auth.lock().as_deref() {
            Ok(Auth::Session(key, device))
                if bool::from(key.as_bytes().ct_eq(token.as_bytes())) =>
            {
                Some(*device)
            }
            _ => None,
        }
    }
}
impl IntoResponse for Error {
    fn into_response(self) -> Response {
        use StatusCode as S;
        let (status, code) = match self {
            Self::Busy => (S::SERVICE_UNAVAILABLE, "BUSY"),
            Self::Invalid => (S::BAD_REQUEST, "INVALID"),
            Self::Missing => (S::NOT_FOUND, "NOT_FOUND"),
            Self::KeyReuse => (S::CONFLICT, "REQUEST_ID_REUSED"),
            Self::Revision => (S::CONFLICT, "REVISION_CONFLICT"),
            Self::PartnerBusy => (S::CONFLICT, "PARTNER_BUSY"),
            Self::SummaryBusy => (S::CONFLICT, "SUMMARY_BUSY"),
            Self::NothingToSummarize => (S::CONFLICT, "NOTHING_TO_SUMMARIZE"),
            Self::Cursor => (S::CONFLICT, "RESET_CURSOR"),
            Self::AlreadyReviewed => (S::CONFLICT, "ALREADY_REVIEWED"),
            Self::Storage => (S::INTERNAL_SERVER_ERROR, "STORAGE"),
            Self::Unauthorized => (S::UNAUTHORIZED, "UNAUTHORIZED"),
            Self::TooLarge => (S::PAYLOAD_TOO_LARGE, "TOO_LARGE"),
            // S216 (#123 B2): cross-team send route.
            Self::TargetNotFound => (S::NOT_FOUND, "TARGET_NOT_FOUND"),
            Self::TargetPartnerNotFound => (S::CONFLICT, "TARGET_PARTNER_NOT_FOUND"),
            Self::SameTeam => (S::CONFLICT, "SAME_TEAM"),
            Self::SamePartner => (S::CONFLICT, "SAME_PARTNER"),
            Self::LoopLimit => (S::CONFLICT, "LOOP_LIMIT"),
            Self::RateLimited => (S::TOO_MANY_REQUESTS, "RATE_LIMITED"),
            Self::TaskInUse => (S::CONFLICT, "TASK_IN_USE"),
            Self::TaskHasDependents => (S::CONFLICT, "TASK_HAS_DEPENDENTS"),
            Self::TeamBusy => (S::CONFLICT, "TEAM_BUSY"),
            Self::TeamDeleted => (S::GONE, "TEAM_DELETED"),
        };
        (status, Json(ApiError { code: code.into() })).into_response()
    }
}

pub fn router(
    db: Db,
    secret: String,
    host: String,
    dispatch_enabled: bool,
    catalog: bool,
) -> Router {
    let state = App {
        imports: Imports::default(),
        db,
        host,
        auth: Arc::new(Mutex::new(Auth::Bootstrap(secret, Instant::now()))),
        pairing: crate::pairing::Pairing::new(),
        remote: crate::remote_http::RemoteHub::new(),
    };
    let mut protected = Router::new()
        .route("/v1/internal/program-update", post(program_update))
        .route("/v1/internal/partner-health", get(partner_health))
        .route("/v1/internal/partner-limits", get(partner_limits))
        .route(
            "/v1/internal/partner-limits/release",
            post(release_partner_limit),
        )
        .route(
            "/v1/internal/partner-daily-holds",
            post(partner_daily_holds),
        );
    if dispatch_enabled || catalog {
        protected = protected.route("/v1/internal/quota", post(report_quota));
    }
    if dispatch_enabled {
        protected = protected
            .route("/v1/internal/briefs/claim", post(crate::cron::brief::claim))
            .route(
                "/v1/internal/briefs/finish",
                post(crate::cron::brief::finish),
            )
            .route("/v1/internal/claim", post(claim))
            .route("/v1/internal/control/propose", post(propose_control))
            .route("/v1/internal/control/claim", post(claim_control))
            .route("/v1/internal/control/cancel", post(cancel_control))
            .route("/v1/internal/approvals/propose", post(propose_approval))
            .route("/v1/internal/approvals/record", post(record_command))
            .route("/v1/internal/approvals/{id}/cancel", post(cancel_approval))
            .route("/v1/internal/file-edits", post(record_file_edit))
            .route("/v1/internal/file-edits/check", post(check_file_edit))
            .route(
                "/v1/internal/remote/ai/{id}/acquire",
                post(crate::remote_http::acquire),
            )
            .route(
                "/v1/internal/remote/ai/{id}/release",
                post(crate::remote_http::release),
            )
            .route("/v1/internal/runs/{id}", post(progress));
    }
    let protected = protected
        .route(
            "/v1/internal/remote/cleanup",
            get(crate::remote_http::cleanup),
        )
        .route(
            "/v1/internal/remote/cleanup/{id}/finish",
            post(crate::remote_http::finish),
        )
        // S407: phone screen viewing. Main process only, one connection per proven phone link.
        .route(
            "/v1/internal/remote/connections",
            post(crate::remote_http::open),
        )
        .route(
            "/v1/internal/remote/connections/{id}/state",
            get(crate::remote_http::connection),
        )
        .route(
            "/v1/internal/remote/connections/{id}/ask",
            post(crate::remote_http::ask),
        )
        .route(
            "/v1/internal/remote/connections/{id}/close",
            post(crate::remote_http::close),
        )
        .route(
            "/v1/internal/remote/connections/{id}/give-back",
            post(crate::remote_http::give_back),
        )
        .route(
            "/v1/internal/remote/connections/{id}/input",
            post(crate::remote_http::input),
        )
        // S216 (#123 B2): internal cross-team send, bearer-protected like every other
        // /v1/internal/* route; only the main-process broker calls it.
        .route(
            "/v1/internal/cross-team/send",
            post(crate::cross_team::send_http),
        )
        // S223: internal partner-to-partner send (called by the main-process broker).
        .route(
            "/v1/internal/team/send",
            post(crate::peer_dispatch::send_http),
        )
        // S228: partner-actor team task board (list / create / update, optimistic lock).
        .route(
            "/v1/internal/team/tasks",
            post(crate::peer_tasks::tasks_http),
        )
        // S231 (G1): internal goal board read for the partner tool `goal_view`.
        .route("/v1/internal/team/goal", post(crate::goal_board::goal_http))
        // S231 (G1b): designated reviewer (`task_review`) and change proposal (`task_propose_change`).
        .route(
            "/v1/internal/team/review",
            post(crate::goal_flow::review_http),
        )
        .route(
            "/v1/internal/team/proposal",
            post(crate::goal_flow::proposal_http),
        )
        // S236: duty model (server side) — status read, trigger events, and the four actions.
        .route("/v1/internal/duty/status", post(crate::duty::status_http))
        .route(
            "/v1/internal/duty/triggers",
            post(crate::duty::triggers_http),
        )
        .route("/v1/internal/duty/wake", post(crate::duty::wake_http))
        .route(
            "/v1/internal/duty/reassign",
            post(crate::duty::reassign_http),
        )
        .route("/v1/internal/duty/notify", post(crate::duty::notify_http))
        .route("/v1/internal/duty/wait", post(crate::duty::wait_http))
        .route("/v1/internal/duty/report", post(crate::duty::report_http))
        // S223: stop a dispatch chain (voids queued runs on the chain, interrupts running ones).
        .route(
            "/v1/channels/{channel}/chains/{chain}/stop",
            post(crate::peer_dispatch::stop_chain_http),
        )
        // S228: list the channel's still-open dispatch chains (desktop chain status bar).
        .route(
            "/v1/channels/{channel}/chains/active",
            get(crate::peer_dispatch::active_chains_http),
        )
        .route("/v1/channels/{channel}/collaboration", get(panel))
        // S231 (G1): desktop goal board read (GET) and goal title / autopilot patch (POST).
        .route(
            "/v1/channels/{channel}/goal",
            get(crate::goal_board::goal_get_http).post(crate::goal_board::goal_patch_http),
        )
        .route("/v1/channels/{channel}/summaries", post(start_summary))
        .route(
            "/v1/channels/{channel}/summaries/{round}/read",
            post(mark_summary_read),
        )
        .route("/v1/questions/{id}/answer", post(answer))
        .route("/v1/submissions/{id}/review", post(review_submission))
        .route("/v1/approvals/{id}/decision", post(decide))
        .route("/v1/channels/{id}/command-records", get(command_records))
        .route("/v1/channels/{channel}/tasks", post(create_task))
        .route("/v1/tasks/{id}/status", post(set_task_status))
        // S231 (G1b): the user can turn the review requirement off/on for one task.
        .route("/v1/tasks/{id}/needs-review", post(set_task_needs_review))
        .route("/v1/tasks/{id}/blocked-by", post(set_task_blocked_by))
        .route("/v1/tasks/{id}/assign", post(assign_task))
        .route("/v1/tasks/{id}/resume", post(resume_task))
        .route("/v1/tasks/{id}/delete", post(delete_task))
        .route("/v1/tasks/{id}/reorder", post(reorder_task))
        .route("/v1/teams", post(create_team))
        .route(
            "/v1/teams/{id}",
            axum::routing::patch(patch_team).delete(delete_team),
        )
        .route(
            "/v1/teams/{id}/member-permission",
            axum::routing::put(set_member_permission),
        )
        .route(
            "/v1/teams/{id}/workspace",
            axum::routing::put(set_team_workspace),
        )
        .route(
            "/v1/teams/{id}/responder",
            axum::routing::put(set_team_responder),
        )
        .route("/v1/channels/{channel}/responder", post(responder_reply))
        .route(
            "/v1/channels/{channel}/summaries/responder",
            post(start_responder_summary),
        )
        .route(
            "/v1/channels/{channel}/summaries/{round}/responder-complete",
            post(complete_responder_summary),
        )
        .route("/v1/channels/{channel}/activities", get(activities))
        .route("/v1/channels/{channel}/steps", get(channel_steps))
        .route("/v1/runs/{id}/interrupt", post(interrupt))
        .route("/v1/runs/{id}/prioritize", post(prioritize))
        .route("/v1/usage/daily", get(usage))
        .route("/v1/quota", get(quota))
        .route("/v1/imports/housemates", post(start_import))
        .route("/v1/imports/housemates/{id}", get(import_status))
        .route("/v1/health", get(health))
        .route("/v1/partners", get(partners).post(create_partner))
        .route("/v1/partners/access", post(set_partner_access))
        .route(
            "/v1/partners/{id}",
            axum::routing::patch(patch_partner).delete(delete_partner),
        )
        .route(
            "/v1/cron/briefs",
            get(crate::cron::brief::list).post(crate::cron::brief::save),
        )
        .route("/v1/cron/jobs", get(cron_jobs).post(create_cron_job))
        .route(
            "/v1/cron/jobs/{id}",
            axum::routing::patch(update_cron_job).delete(delete_cron_job),
        )
        .route("/v1/cron/jobs/{id}/run", post(run_cron_job))
        .route("/v1/channels", get(channels))
        .route("/v1/search", get(search))
        .route("/v1/attachments", post(create_attachment))
        .route(
            "/v1/attachments/{id}/blob",
            axum::routing::put(upload_attachment_blob)
                .layer(DefaultBodyLimit::max(crate::storage::BLOB_BODY_LIMIT)),
        )
        .route("/v1/attachments/{id}", get(attachment_meta))
        .route("/v1/attachments/{id}/content", get(attachment_content))
        .route("/v1/channels/{channel}/messages", get(messages).post(send))
        .route(
            "/v1/channels/{channel}/messages/by-request/{request}",
            get(sent_message),
        )
        .route("/v1/channels/{channel}/activity", get(direct_activity))
        .route("/v1/channels/{channel}/draft", get(draft).put(save_draft))
        .route(
            "/v1/teams/{team}/overrides/{partner}",
            get(team_override).put(set_override),
        )
        .route(
            "/v1/teams/{team}/members/{partner}/forget",
            post(forget_member),
        )
        .route(
            "/v1/teams/{team}/members/{partner}/nickname",
            axum::routing::put(set_nickname),
        )
        .route(
            "/v1/teams/{team}/memories",
            get(team_memories).post(add_team_memory),
        )
        .route(
            "/v1/teams/{team}/memories/{id}",
            axum::routing::patch(patch_team_memory).delete(delete_team_memory),
        )
        .route("/v1/teams/{team}/stop", post(stop_team))
        .route("/v1/devices", get(crate::pairing::device_page))
        .route(
            "/v1/devices/{id}/revoke",
            post(crate::pairing::revoke_handler),
        )
        .route("/v1/pairings", post(crate::pairing::create_pairing))
        .route(
            "/v1/pairings/{invite_id}/decision",
            post(crate::pairing::pairing_decision),
        )
        .route(
            "/v1/device/invitation",
            get(crate::pairing::device_invitation),
        )
        .route("/v1/device/pair", post(crate::pairing::device_pair))
        .route(
            "/v1/device/challenge",
            post(crate::pairing::device_challenge),
        )
        .route("/v1/device/prove", post(crate::pairing::device_prove))
        .route("/v1/device/lanes", get(crate::pairing::phone::lanes))
        .route(
            "/v1/device/sections/{channel}/{section}/{offset}",
            get(crate::pairing::sections::read),
        )
        .route("/v1/device/compose", get(crate::pairing::phone::compose))
        .route(
            "/v1/device/inbox/{channel}",
            get(crate::pairing::phone::inbox::read),
        )
        .route("/v1/device/write", post(crate::pairing::phone::write))
        .route("/v1/remote", get(crate::remote_http::state))
        .route(
            "/v1/remote/requests/{id}/decision",
            post(crate::remote_http::decide),
        )
        .route(
            "/v1/remote/sessions/{id}/take-back",
            post(crate::remote_http::take_back),
        )
        .route(
            "/v1/remote/sessions/{id}/stop",
            post(crate::remote_http::stop),
        )
        .route("/v1/events", get(events))
        .route_layer(middleware::from_fn_with_state(state.clone(), authorize));
    protected
        .route("/v1/session", post(exchange))
        .route("/v1/stream", get(upgrade))
        .layer(DefaultBodyLimit::max(400 * 1024))
        .layer(middleware::from_fn_with_state(state.clone(), local_only))
        .with_state(state)
}
async fn local_only(State(app): State<App>, req: Request, next: Next) -> Response {
    let h = req.headers();
    if h.contains_key(header::ORIGIN)
        || h.get(header::HOST).map(|v| v.as_bytes()) != Some(app.host.as_bytes())
    {
        return Error::Unauthorized.into_response();
    }
    let mut response = next.run(req).await;
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    response
}
fn bearer(h: &HeaderMap) -> Result<&str> {
    h.get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .ok_or(Error::Unauthorized)
}
async fn authorize(State(app): State<App>, mut req: Request, next: Next) -> Result<Response> {
    let device = app
        .authenticated(bearer(req.headers())?)
        .ok_or(Error::Unauthorized)?;
    req.extensions_mut().insert(device);
    Ok(next.run(req).await)
}
async fn exchange(State(app): State<App>, h: HeaderMap) -> Result<Json<Session>> {
    let token = bearer(&h)?;
    let mut auth = app.auth.lock().map_err(|_| Error::Busy)?;
    if let Auth::Bootstrap(key, born) = &*auth
        && born.elapsed() < Duration::from_secs(30)
        && bool::from(key.as_bytes().ct_eq(token.as_bytes()))
    {
        let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        *auth = Auth::Session(token.clone(), DesktopIdentity("desktop"));
        return Ok(Json(Session {
            protocol: PROTOCOL,
            token,
        }));
    }
    Err(Error::Unauthorized)
}
async fn start_import(
    State(app): State<App>,
    body: Body<ImportRequest>,
) -> Result<Json<ImportProgress>> {
    app.imports.start(app.db, parse(body)?).map(Json)
}
async fn import_status(
    State(app): State<App>,
    Path(id): Path<String>,
) -> Result<Json<ImportProgress>> {
    app.imports.status(app.db, id).await.map(Json)
}
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BoardCursor {
    after_task: Option<String>,
    before_summary: Option<String>,
}
async fn panel(
    State(app): State<App>,
    axum::Extension(device): axum::Extension<DesktopIdentity>,
    Path(c): Path<String>,
    q: std::result::Result<Query<BoardCursor>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<crate::collaboration::Panel>> {
    let Query(q) = q.map_err(|_| Error::Invalid)?;
    app.db
        .call(move |db| crate::collaboration::panel(db, &c, q.after_task, q.before_summary, device))
        .await
        .map(Json)
}
async fn start_summary(
    State(app): State<App>,
    Path(channel): Path<String>,
    body: Body<StartSummary>,
) -> Result<Json<Event>> {
    let input = parse(body)?;
    app.db
        .write(Command::StartSummary(channel, input))
        .await
        .map(Json)
}
async fn mark_summary_read(
    State(app): State<App>,
    Path((channel, round)): Path<(String, String)>,
    body: Body<MarkSummaryRead>,
) -> Result<Json<Event>> {
    let input = parse(body)?;
    app.db
        .write(Command::MarkSummaryRead(channel, round, input))
        .await
        .map(Json)
}
async fn answer(
    State(app): State<App>,
    axum::Extension(device): axum::Extension<DesktopIdentity>,
    Path(id): Path<String>,
    body: Body<serde_json::Value>,
) -> Result<Json<Event>> {
    // Only an explicit null dismisses the question. A missing reply is malformed, except for
    // S231 proposal cards where `{choice:"approve"|"reject"}` alone is a valid answer.
    let value = parse(body)?;
    if value.get("reply").is_none() && value.get("choice").is_none() {
        return Err(Error::Invalid);
    }
    let cmd = crate::collaboration::Action::Answer(
        id,
        serde_json::from_value(value).map_err(|_| Error::Invalid)?,
    );
    app.db
        .mutate(move |db| crate::collaboration::apply(db, cmd, device))
        .await
        .map(Json)
}
async fn review_submission(
    State(app): State<App>,
    axum::Extension(device): axum::Extension<DesktopIdentity>,
    Path(id): Path<String>,
    body: Body<ReviewSubmission>,
) -> Result<Json<Event>> {
    let cmd = crate::collaboration::Action::ReviewSubmission(id, parse(body)?);
    app.db
        .mutate(move |db| crate::collaboration::apply(db, cmd, device))
        .await
        .map(Json)
}
async fn decide(
    State(app): State<App>,
    axum::Extension(device): axum::Extension<DesktopIdentity>,
    Path(id): Path<String>,
    body: Body<Decide>,
) -> Result<Json<Event>> {
    let cmd = crate::collaboration::Action::Decide(id, parse(body)?);
    app.db
        .mutate(move |db| crate::collaboration::apply(db, cmd, device))
        .await
        .map(Json)
}
async fn create_task(
    State(app): State<App>,
    axum::Extension(device): axum::Extension<DesktopIdentity>,
    Path(channel): Path<String>,
    body: Body<CreateTask>,
) -> Result<Json<Event>> {
    let cmd = crate::collaboration::Action::CreateTask(channel, parse(body)?);
    app.db
        .mutate(move |db| crate::collaboration::apply(db, cmd, device))
        .await
        .map(Json)
}
async fn set_task_status(
    State(app): State<App>,
    axum::Extension(device): axum::Extension<DesktopIdentity>,
    Path(id): Path<String>,
    body: Body<SetStatus>,
) -> Result<Json<Event>> {
    let cmd = crate::collaboration::Action::SetStatus(id, parse(body)?);
    app.db
        .mutate(move |db| crate::collaboration::apply(db, cmd, device))
        .await
        .map(Json)
}
async fn set_task_needs_review(
    State(app): State<App>,
    axum::Extension(device): axum::Extension<DesktopIdentity>,
    Path(id): Path<String>,
    body: Body<SetNeedsReview>,
) -> Result<Json<Event>> {
    let cmd = crate::collaboration::Action::SetNeedsReview(id, parse(body)?);
    app.db
        .mutate(move |db| crate::collaboration::apply(db, cmd, device))
        .await
        .map(Json)
}
async fn set_task_blocked_by(
    State(app): State<App>,
    axum::Extension(device): axum::Extension<DesktopIdentity>,
    Path(id): Path<String>,
    body: Body<SetBlockedBy>,
) -> Result<Json<Event>> {
    let cmd = crate::collaboration::Action::SetBlockedBy(id, parse(body)?);
    app.db
        .mutate(move |db| crate::collaboration::apply(db, cmd, device))
        .await
        .map(Json)
}
async fn assign_task(
    State(app): State<App>,
    axum::Extension(device): axum::Extension<DesktopIdentity>,
    Path(id): Path<String>,
    body: Body<Assign>,
) -> Result<Json<Event>> {
    let cmd = crate::collaboration::Action::Assign(id, parse(body)?);
    app.db
        .mutate(move |db| crate::collaboration::apply(db, cmd, device))
        .await
        .map(Json)
}
async fn resume_task(
    State(app): State<App>,
    axum::Extension(device): axum::Extension<DesktopIdentity>,
    Path(id): Path<String>,
    body: Body<ResumeTask>,
) -> Result<Json<Event>> {
    let cmd = crate::collaboration::Action::Resume(id, parse(body)?);
    app.db
        .mutate(move |db| crate::collaboration::apply(db, cmd, device))
        .await
        .map(Json)
}
async fn delete_task(
    State(app): State<App>,
    axum::Extension(device): axum::Extension<DesktopIdentity>,
    Path(id): Path<String>,
    body: Body<DeleteTask>,
) -> Result<Json<Event>> {
    let cmd = crate::collaboration::Action::Delete(id, parse(body)?);
    app.db
        .mutate(move |db| crate::collaboration::apply(db, cmd, device))
        .await
        .map(Json)
}
async fn reorder_task(
    State(app): State<App>,
    axum::Extension(device): axum::Extension<DesktopIdentity>,
    Path(id): Path<String>,
    body: Body<ReorderTask>,
) -> Result<Json<Event>> {
    let cmd = crate::collaboration::Action::Reorder(id, parse(body)?);
    app.db
        .mutate(move |db| crate::collaboration::apply(db, cmd, device))
        .await
        .map(Json)
}
async fn health(
    State(app): State<App>,
    axum::Extension(device): axum::Extension<DesktopIdentity>,
) -> Result<Json<Health>> {
    let seq = app.db.call(|db| Ok(db::seq(db)?)).await?;
    Ok(Json(Health {
        protocol: PROTOCOL,
        schema: db::SCHEMA,
        workspace_id: "local".into(),
        device_id: device.id().into(),
        seq,
    }))
}
async fn partners(State(app): State<App>) -> Result<Json<PartnerList>> {
    app.db.call(db::partners).await.map(Json)
}
async fn set_partner_access(
    State(app): State<App>,
    body: Body<SetPartnerAccess>,
) -> Result<Json<PartnerAccessReceipt>> {
    let cmd = parse(body)?;
    app.db
        .mutate(move |db| partner_store::set_access(db, cmd))
        .await
        .map(Json)
}
async fn create_partner(
    State(app): State<App>,
    body: Body<CreatePartner>,
) -> Result<Json<Partner>> {
    let cmd = partner_store::Edit::Create(parse(body)?);
    match app
        .db
        .mutate(move |db| partner_store::edit(db, cmd))
        .await?
    {
        partner_store::Saved::Partner(partner) => Ok(Json(*partner)),
        _ => Err(Error::Storage),
    }
}
async fn forget_member(
    State(app): State<App>,
    Path((team, partner)): Path<(String, String)>,
    body: Body<ForgetPartner>,
) -> Result<Json<ForgottenPartner>> {
    let cmd = parse(body)?;
    let receipt = app
        .db
        .mutate(move |db| forget_store::forget(db, &team, &partner, cmd))
        .await?;
    Ok(Json(receipt))
}
async fn set_nickname(
    State(app): State<App>,
    Path((team, partner)): Path<(String, String)>,
    body: Body<SetNickname>,
) -> Result<Json<Event>> {
    let cmd = parse(body)?;
    app.db
        .mutate(move |db| crate::nicknames::set(db, &team, &partner, cmd))
        .await
        .map(Json)
}
async fn patch_partner(
    State(app): State<App>,
    Path(id): Path<String>,
    body: Body<PatchPartner>,
) -> Result<Json<Partner>> {
    let cmd = partner_store::Edit::Patch(id, parse(body)?);
    match app
        .db
        .mutate(move |db| partner_store::edit(db, cmd))
        .await?
    {
        partner_store::Saved::Partner(partner) => Ok(Json(*partner)),
        _ => Err(Error::Storage),
    }
}
async fn delete_partner(
    State(app): State<App>,
    Path(id): Path<String>,
    body: Body<DeletePartner>,
) -> Result<Json<DeletedPartner>> {
    let cmd = partner_store::Edit::Delete(id, parse(body)?);
    match app
        .db
        .mutate(move |db| partner_store::edit(db, cmd))
        .await?
    {
        partner_store::Saved::Deleted(partner) => Ok(Json(partner)),
        _ => Err(Error::Storage),
    }
}
async fn cron_jobs(State(app): State<App>) -> Result<Json<CronJobs>> {
    app.db.cron_list().await.map(Json)
}
async fn create_cron_job(
    State(app): State<App>,
    body: Body<CreateCronJob>,
) -> Result<Json<CronJob>> {
    let req = parse(body)?;
    app.db.cron_create(req).await.map(Json)
}
async fn update_cron_job(
    State(app): State<App>,
    Path(id): Path<String>,
    body: Body<PatchCronJob>,
) -> Result<Json<CronJob>> {
    let req = parse(body)?;
    app.db.cron_update(&id, req).await.map(Json)
}
async fn delete_cron_job(
    State(app): State<App>,
    Path(id): Path<String>,
    body: Body<DeleteCronJob>,
) -> Result<Json<CronDeleted>> {
    let req = parse(body)?;
    app.db.cron_delete(&id, req).await.map(Json)
}
async fn run_cron_job(
    State(app): State<App>,
    Path(id): Path<String>,
    body: Body<RunCronJob>,
) -> Result<Json<CronRun>> {
    let req = parse(body)?;
    app.db.cron_run(&id, req).await.map(Json)
}
async fn team_memories(
    State(app): State<App>,
    Path(team): Path<String>,
) -> Result<Json<TeamMemories>> {
    app.db.memory_list(&team).await.map(Json)
}
async fn add_team_memory(
    State(app): State<App>,
    Path(team): Path<String>,
    body: Body<AddTeamMemory>,
) -> Result<Json<TeamMemory>> {
    let req = parse(body)?;
    app.db.memory_add(&team, req).await.map(Json)
}
async fn patch_team_memory(
    State(app): State<App>,
    Path((team, id)): Path<(String, String)>,
    body: Body<PatchTeamMemory>,
) -> Result<Json<TeamMemory>> {
    let req = parse(body)?;
    app.db.memory_patch(&team, &id, req).await.map(Json)
}
async fn delete_team_memory(
    State(app): State<App>,
    Path((team, id)): Path<(String, String)>,
    body: Body<DeleteTeamMemory>,
) -> Result<Json<DeletedTeamMemory>> {
    let req = parse(body)?;
    app.db.memory_delete(&team, &id, req).await.map(Json)
}
async fn channels(
    State(app): State<App>,
    q: std::result::Result<
        Query<std::collections::HashMap<String, String>>,
        axum::extract::rejection::QueryRejection,
    >,
) -> Result<Json<ChannelList>> {
    // S325: the default list hides archived teams. `?archived=true` (or `1`)
    // returns the archived teams' channel rows instead, for a restore screen.
    let Query(q) = q.map_err(|_| Error::Invalid)?;
    let archived = match q.get("archived").map(String::as_str) {
        None | Some("0") | Some("false") => false,
        Some("1") | Some("true") => true,
        Some(_) => return Err(Error::Invalid),
    };
    if archived {
        app.db.call(|db| db::archived_teams(db)).await.map(Json)
    } else {
        app.db.call(|db| db::channels(db)).await.map(Json)
    }
}
async fn create_team(State(app): State<App>, body: Body<CreateTeam>) -> Result<Json<TeamResult>> {
    let cmd = teams::Edit::Create(parse(body)?);
    app.db
        .mutate(move |db| teams::edit(db, cmd))
        .await
        .map(Json)
}
async fn patch_team(
    State(app): State<App>,
    Path(id): Path<String>,
    body: Body<PatchTeam>,
) -> Result<Json<TeamResult>> {
    let cmd = teams::Edit::Patch(id, parse(body)?);
    app.db
        .mutate(move |db| teams::edit(db, cmd))
        .await
        .map(Json)
}
async fn delete_team(
    State(app): State<App>,
    Path(id): Path<String>,
    body: Body<DeleteTeam>,
) -> Result<Json<DeletedTeam>> {
    let cmd = parse(body)?;
    app.db
        .mutate(move |db| teams::delete(db, &id, cmd))
        .await
        .map(Json)
}
async fn set_member_permission(
    State(app): State<App>,
    Path(id): Path<String>,
    axum::Extension(device): axum::Extension<DesktopIdentity>,
    body: Body<SetMemberPermission>,
) -> Result<Json<TeamResult>> {
    if device.id() != "desktop" {
        return Err(Error::Invalid);
    }
    let cmd = teams::Edit::SetMemberPermission(id, parse(body)?);
    app.db
        .mutate(move |db| teams::edit(db, cmd))
        .await
        .map(Json)
}
async fn set_team_workspace(
    State(app): State<App>,
    Path(id): Path<String>,
    body: Body<SetTeamWorkspace>,
) -> Result<Json<TeamResult>> {
    let cmd = teams::Edit::SetWorkspace(id, parse(body)?);
    app.db
        .mutate(move |db| teams::edit(db, cmd))
        .await
        .map(Json)
}
async fn set_team_responder(
    State(app): State<App>,
    Path(id): Path<String>,
    body: Body<SetTeamResponder>,
) -> Result<Json<TeamResult>> {
    let cmd = teams::Edit::SetResponder(id, parse(body)?);
    app.db
        .mutate(move |db| teams::edit(db, cmd))
        .await
        .map(Json)
}
async fn responder_reply(
    State(app): State<App>,
    Path(c): Path<String>,
    body: Body<ResponderReply>,
) -> Result<Json<Event>> {
    app.db
        .write(Command::ResponderReply(c, parse(body)?))
        .await
        .map(Json)
}
async fn start_responder_summary(
    State(app): State<App>,
    Path(channel): Path<String>,
    body: Body<StartResponderSummary>,
) -> Result<Json<ResponderSummaryStart>> {
    let input = parse(body)?;
    app.db
        .mutate(move |db| {
            let now = dispatch::now(db)?;
            let tx = db.transaction()?;
            let out = crate::commands::responder_summary_start_tx(&tx, &channel, &input, now)?;
            tx.execute(
                "UPDATE responder_summary SET active_until=?1 WHERE request_id=?2",
                rusqlite::params![now + crate::cron::brief::TIMEOUT, input.request_id],
            )?;
            tx.commit()?;
            Ok(out)
        })
        .await
        .map(Json)
}
async fn complete_responder_summary(
    State(app): State<App>,
    Path((channel, round)): Path<(String, String)>,
    body: Body<CompleteResponderSummary>,
) -> Result<Json<Event>> {
    let input = parse(body)?;
    app.db
        .mutate(move |db| {
            let now = dispatch::now(db)?;
            let tx = db.transaction()?;
            let seq =
                crate::commands::responder_summary_complete_tx(&tx, &channel, &round, &input, now)?;
            let event = db::events(&tx, seq - 1, 1)?
                .items
                .pop()
                .ok_or(Error::Storage)?;
            tx.commit()?;
            Ok(event)
        })
        .await
        .map(Json)
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct StepsQuery {
    #[serde(rename = "replyIds")]
    reply_ids: String,
}
async fn channel_steps(
    State(app): State<App>,
    Path(c): Path<String>,
    q: std::result::Result<Query<StepsQuery>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<RunStepsPage>> {
    let Query(q) = q.map_err(|_| Error::Invalid)?;
    let ids = activity::reply_ids(&q.reply_ids)?;
    app.db
        .call(move |db| activity::steps(db, &c, &ids).map(|items| RunStepsPage { items }))
        .await
        .map(Json)
}
async fn activities(
    State(app): State<App>,
    Path(c): Path<String>,
) -> Result<Json<Vec<DirectActivity>>> {
    app.db.call(move|db|{
 db::require_channel(db,&c)?;
 let ids=db.prepare("SELECT a.partner_id FROM active_member a JOIN channel c ON a.team_id=c.team_id WHERE c.id=? AND (c.kind='team' OR c.partner_id=a.partner_id) ORDER BY a.partner_id")?.query_map([&c],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
 ids.into_iter().map(|p|activity::lane(db,&c,&p)).collect()
 }).await.map(Json)
}
async fn quota(State(app): State<App>) -> Result<Json<QuotaPage>> {
    app.db.call(crate::quota::read).await.map(Json)
}
async fn program_update(
    State(app): State<App>,
    body: Body<dispatch::ProgramUpdate>,
) -> Result<Json<bool>> {
    let req = parse(body)?;
    app.db
        .mutate(move |db| dispatch::program_update(db, req))
        .await
        .map(Json)
}
async fn partner_health(
    State(app): State<App>,
    q: std::result::Result<Query<Replay>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<activity::HealthPage>> {
    let Query(q) = q.map_err(|_| Error::Invalid)?;
    app.db.call(move |db| activity::health(db, q.after)).await.map(Json)
}
async fn partner_limits(
    State(app): State<App>,
) -> Result<Json<Vec<crate::partner_limit::Hold>>> {
    app.db.call(crate::partner_limit::holds).await.map(Json)
}
async fn release_partner_limit(
    State(app): State<App>,
    body: Body<crate::partner_limit::Release>,
) -> Result<Json<bool>> {
    let req = parse(body)?;
    app.db
        .mutate(move |db| crate::partner_limit::release(db, req))
        .await
        .map(Json)
}
async fn report_quota(
    State(app): State<App>,
    body: Body<crate::quota::Report>,
) -> Result<Json<i64>> {
    let items = parse(body)?;
    app.db
        .mutate(move |db| crate::quota::replace(db, items))
        .await
        .map(Json)
}
/// S402: the desktop sends today's complete daily-limit hold list; it replaces the old list
/// wholesale (an empty list releases everybody). Validation lives in `daily_hold::replace`, so
/// any bad entry rejects the whole batch and leaves the previous list untouched.
async fn partner_daily_holds(
    State(app): State<App>,
    body: Body<crate::daily_hold::Request>,
) -> Result<Json<usize>> {
    let req = parse(body)?;
    app.db
        .mutate(move |db| crate::daily_hold::replace(db, req))
        .await
        .map(Json)
}
async fn usage(State(app): State<App>) -> Result<Json<UsagePage>> {
    app.db.call(dispatch::usage).await.map(Json)
}
async fn claim(State(app): State<App>) -> Result<Json<Option<dispatch::Job>>> {
    app.db.mutate(dispatch::claim).await.map(Json)
}
async fn propose_control(
    State(app): State<App>,
    axum::Extension(device): axum::Extension<DesktopIdentity>,
    body: Body<ControlProposal>,
) -> Result<Json<ControlTicket>> {
    let cmd = parse(body)?;
    app.db
        .mutate(move |db| crate::control::propose(db, cmd, device))
        .await
        .map(Json)
}
async fn claim_control(
    State(app): State<App>,
    axum::Extension(device): axum::Extension<DesktopIdentity>,
    body: Body<ControlClaim>,
) -> Result<Json<ControlTicket>> {
    let cmd = parse(body)?;
    app.db
        .mutate(move |db| crate::control::claim(db, cmd, device))
        .await
        .map(Json)
}
async fn cancel_control(
    State(app): State<App>,
    axum::Extension(device): axum::Extension<DesktopIdentity>,
    body: Body<ControlClaim>,
) -> Result<Json<ControlTicket>> {
    let cmd = parse(body)?;
    app.db
        .mutate(move |db| crate::control::cancel(db, cmd, device))
        .await
        .map(Json)
}
async fn record_command(
    State(app): State<App>,
    axum::Extension(device): axum::Extension<DesktopIdentity>,
    body: Body<RecordCommand>,
) -> Result<Json<bool>> {
    let cmd = parse(body)?;
    app.db
        .mutate(move |db| crate::approvals::record_command(db, cmd, device))
        .await
        .map(Json)
}
async fn command_records(
    State(app): State<App>,
    Path(id): Path<String>,
    axum::Extension(device): axum::Extension<DesktopIdentity>,
) -> Result<Json<Vec<CommandRecord>>> {
    app.db
        .call(move |db| crate::approvals::command_records(db, &id, device))
        .await
        .map(Json)
}
async fn propose_approval(
    State(app): State<App>,
    axum::Extension(device): axum::Extension<DesktopIdentity>,
    body: Body<ApprovalProposal>,
) -> Result<Json<ControlTicket>> {
    let cmd = parse(body)?;
    app.db
        .mutate(move |db| crate::approvals::propose(db, cmd, device))
        .await
        .map(Json)
}
async fn cancel_approval(
    State(app): State<App>,
    Path(id): Path<String>,
    axum::Extension(device): axum::Extension<DesktopIdentity>,
    body: Body<ApprovalCancel>,
) -> Result<Json<ControlTicket>> {
    let cmd = parse(body)?;
    app.db
        .mutate(move |db| crate::approvals::cancel(db, &id, cmd, device))
        .await
        .map(Json)
}
async fn record_file_edit(
    State(app): State<App>,
    axum::Extension(device): axum::Extension<DesktopIdentity>,
    body: Body<FileEditRecord>,
) -> Result<Json<FileEditRecorded>> {
    let cmd = parse(body)?;
    app.db
        .mutate(move |db| crate::file_edits::record(db, cmd, device))
        .await
        .map(Json)
}
async fn check_file_edit(
    State(app): State<App>,
    axum::Extension(device): axum::Extension<DesktopIdentity>,
    body: Body<FileEditRecord>,
) -> Result<Json<FileConflicts>> {
    let cmd = parse(body)?;
    app.db
        .call(move |db| crate::file_edits::check(db, cmd, device))
        .await
        .map(Json)
}
async fn progress(
    State(app): State<App>,
    Path(id): Path<String>,
    body: Body<dispatch::Update>,
) -> Result<Json<DirectActivity>> {
    let u = parse(body)?;
    app.db
        .mutate(move |db| dispatch::update(db, &id, u))
        .await
        .map(Json)
}
async fn interrupt(State(app): State<App>, Path(id): Path<String>) -> Result<Json<DirectActivity>> {
    app.db
        .mutate(move |db| dispatch::interrupt(db, &id))
        .await
        .map(Json)
}
async fn stop_team(State(app): State<App>, Path(team): Path<String>) -> Result<Json<TeamStopped>> {
    app.db
        .mutate(move |db| dispatch::stop_team(db, &team))
        .await
        .map(Json)
}
async fn prioritize(
    State(app): State<App>,
    Path(id): Path<String>,
) -> Result<Json<DirectActivity>> {
    app.db
        .mutate(move |db| dispatch::prioritize(db, &id))
        .await
        .map(Json)
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct History {
    before: Option<i64>,
    limit: Option<i64>,
}
async fn messages(
    State(app): State<App>,
    Path(c): Path<String>,
    q: std::result::Result<Query<History>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<MessagePage>> {
    let Query(q) = q.map_err(|_| Error::Invalid)?;
    if q.before.is_some_and(|v| v > MAX_SAFE) {
        return Err(Error::Invalid);
    }
    app.db
        .call(move |db| db::messages(db, &c, q.before, q.limit.unwrap_or(50)))
        .await
        .map(Json)
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct SearchQuery {
    q: String,
    limit: Option<i64>,
    before: Option<String>,
}
async fn search(
    State(app): State<App>,
    q: std::result::Result<Query<SearchQuery>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<crate::search::SearchPage>> {
    let Query(q) = q.map_err(|_| Error::Invalid)?;
    app.db
        .call(move |db| crate::search::search(db, &q.q, q.limit, q.before.as_deref()))
        .await
        .map(Json)
}
pub(crate) type Body<T> = std::result::Result<Json<T>, JsonRejection>;
pub(crate) fn parse<T>(body: Body<T>) -> Result<T> {
    body.map(|j| j.0).map_err(|e| {
        if e.status() == StatusCode::PAYLOAD_TOO_LARGE {
            Error::TooLarge
        } else {
            Error::Invalid
        }
    })
}
async fn sent_message(
    State(app): State<App>,
    Path((channel, request)): Path<(String, String)>,
) -> Result<Json<Option<Event>>> {
    app.db
        .call(move |db| db::sent_message(db, &channel, &request))
        .await
        .map(Json)
}

async fn send(
    State(app): State<App>,
    Path(c): Path<String>,
    body: Body<SendMessage>,
) -> Result<Json<Event>> {
    app.db.write(Command::Send(c, parse(body)?)).await.map(Json)
}
/// RFC 5987 ext-value: unreserved characters stay, every other UTF-8 byte is percent-encoded.
fn show_attachment_name(name: &str) -> String {
    let mut out = String::new();
    for byte in name.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}
/// POST /v1/attachments: store the metadata of one upload (the blob follows via PUT).
async fn create_attachment(
    State(app): State<App>,
    body: Body<AttachmentUpload>,
) -> Result<Json<AttachmentCreated>> {
    let input = parse(body)?;
    let name = crate::storage::sanitize_name(&input.name).ok_or(Error::Invalid)?;
    let mime = crate::storage::mime_for(&name).ok_or(Error::Invalid)?;
    if !input.mime.eq_ignore_ascii_case(mime) {
        return Err(Error::Invalid);
    }
    if input.bytes < 0 || input.bytes > crate::storage::MAX_ATTACHMENT_BYTES as i64 {
        return Err(Error::Invalid);
    }
    if !crate::storage::is_sha256(&input.sha256) {
        return Err(Error::Invalid);
    }
    if input
        .text_excerpt
        .as_deref()
        .is_some_and(|t| t.len() > crate::storage::MAX_EXCERPT_BYTES)
    {
        return Err(Error::Invalid);
    }
    // Images and other binaries carry no extracted text; only text/office files do.
    if mime.starts_with("image/") && input.text_excerpt.is_some() {
        return Err(Error::Invalid);
    }
    let excerpt_chars = input.excerpt_chars.unwrap_or(0);
    if !(0..=MAX_SAFE).contains(&excerpt_chars) {
        return Err(Error::Invalid);
    }
    let sha = input.sha256;
    let excerpt = input.text_excerpt;
    let bytes = input.bytes;
    let id = format!("att-{}", uuid::Uuid::new_v4());
    let created = app
        .db
        .mutate(move |db| {
            let now = dispatch::now(db)?;
            db.execute(
                "INSERT INTO attachment(id,sha256,name,mime,bytes,text_excerpt,excerpt_chars,created_at)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
                rusqlite::params![id, sha, name, mime, bytes, excerpt, excerpt_chars, now],
            )?;
            Ok(id)
        })
        .await?;
    Ok(Json(AttachmentCreated { id: created }))
}
/// PUT /v1/attachments/{id}/blob: raw bytes; checked against the declared size and sha256
/// before the blob is renamed into `<local>/attachments/<sha[..2]>/<sha>`.
async fn upload_attachment_blob(
    State(app): State<App>,
    Path(id): Path<String>,
    headers: HeaderMap,
    data: std::result::Result<axum::body::Bytes, axum::extract::rejection::BytesRejection>,
) -> Result<Json<AttachmentCreated>> {
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|v| {
            v.split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase()
        });
    if content_type.as_deref() != Some("application/octet-stream") {
        return Err(Error::Invalid);
    }
    let data = data.map_err(|e| {
        if e.status() == StatusCode::PAYLOAD_TOO_LARGE {
            Error::TooLarge
        } else {
            Error::Invalid
        }
    })?;
    let look = id.clone();
    let (sha, bytes) = app
        .db
        .call(move |db| {
            let row: Option<(String, i64)> = db
                .query_row(
                    "SELECT sha256, bytes FROM attachment WHERE id=?",
                    [&look],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            let (sha, bytes) = row.ok_or(Error::Missing)?;
            let bound: Option<String> = db
                .query_row(
                    "SELECT message_id FROM message_attachment WHERE attachment_id=?",
                    [&look],
                    |r| r.get(0),
                )
                .optional()?;
            if bound.is_some() {
                return Err(Error::Invalid);
            }
            Ok((sha, bytes))
        })
        .await?;
    if data.len() as i64 != bytes {
        return Err(Error::Invalid);
    }
    let root = app.db.attachments().to_path_buf();
    crate::storage::write_blob(&root, &sha, &data)?;
    // The orphan sweep may have deleted this unbound row while the blob was being written.
    // Re-check under the write lock; if the row is gone, remove the blob unless another row
    // shares the same sha, and report Missing.
    let settle_id = id.clone();
    let settle_sha = sha.clone();
    app.db
        .mutate(move |db| crate::storage::settle_blob(db, &root, &settle_id, &settle_sha))
        .await?;
    Ok(Json(AttachmentCreated { id }))
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct AttachmentSlice {
    offset: Option<u64>,
}

/// Preview stays bounded. Only a message's committed attachment can be saved in chunks.
async fn attachment_content(
    State(app): State<App>,
    Path(id): Path<String>,
    q: std::result::Result<Query<AttachmentSlice>, axum::extract::rejection::QueryRejection>,
) -> Result<Response> {
    let Query(AttachmentSlice { offset }) = q.map_err(|_| Error::Invalid)?;
    let look = id.clone();
    let (sha, name): (String, String) = app
        .db
        .call(move |db| {
            db.query_row(
                "SELECT sha256, name FROM attachment WHERE id=?1 AND
                 (?2=0 OR EXISTS (SELECT 1 FROM message_attachment WHERE attachment_id=?1))",
                rusqlite::params![look, offset.is_some()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
            .ok_or(Error::Missing)
        })
        .await?;
    let bytes = match offset {
        Some(at) => crate::storage::read_part(app.db.attachments(), &sha, at)?,
        None => crate::storage::read_blob(app.db.attachments(), &sha)?,
    };
    let disposition = format!(
        "attachment; filename*=UTF-8''{}",
        show_attachment_name(&name)
    );
    let mut response = Response::new(axum::body::Body::from(bytes));
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("application/octet-stream"),
    );
    headers.insert(
        header::CONTENT_DISPOSITION,
        header::HeaderValue::from_str(&disposition).map_err(|_| Error::Storage)?,
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        header::HeaderValue::from_static("nosniff"),
    );
    Ok(response)
}
/// GET /v1/attachments/{id}: metadata only (id, name, mime, bytes). Never returns the
/// storage path or sha256. The desktop preview handler checks the real extension against
/// this name before serving content (S137).
async fn attachment_meta(
    State(app): State<App>,
    Path(id): Path<String>,
) -> Result<Json<AttachmentMeta>> {
    let look = id.clone();
    let meta = app
        .db
        .call(move |db| {
            db.query_row(
                "SELECT id, name, mime, bytes FROM attachment WHERE id=?",
                [&look],
                |r| {
                    Ok(AttachmentMeta {
                        id: r.get(0)?,
                        name: r.get(1)?,
                        mime: r.get(2)?,
                        bytes: r.get(3)?,
                    })
                },
            )
            .optional()?
            .ok_or(Error::Missing)
        })
        .await?;
    Ok(Json(meta))
}
async fn direct_activity(
    State(app): State<App>,
    Path(c): Path<String>,
) -> Result<Json<DirectActivity>> {
    app.db
        .call(move |db| activity::snapshot(db, &c))
        .await
        .map(Json)
}
async fn draft(State(app): State<App>, Path(c): Path<String>) -> Result<Json<Draft>> {
    app.db.call(move |db| db::draft(db, &c)).await.map(Json)
}
async fn save_draft(
    State(app): State<App>,
    Path(c): Path<String>,
    body: Body<SaveDraft>,
) -> Result<Json<Event>> {
    app.db
        .write(Command::Draft(c, parse(body)?))
        .await
        .map(Json)
}
async fn team_override(
    State(app): State<App>,
    Path((team, p)): Path<(String, String)>,
) -> Result<Json<TeamOverride>> {
    app.db
        .call(move |db| db::team_override(db, &team, &p))
        .await
        .map(Json)
}
async fn set_override(
    State(app): State<App>,
    Path((team, p)): Path<(String, String)>,
    body: Body<SetOverride>,
) -> Result<Json<Event>> {
    app.db
        .write(Command::Override(team, p, parse(body)?))
        .await
        .map(Json)
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Replay {
    after: i64,
    limit: Option<i64>,
}
async fn events(
    State(app): State<App>,
    q: std::result::Result<Query<Replay>, axum::extract::rejection::QueryRejection>,
) -> Result<Json<EventPage>> {
    let Query(q) = q.map_err(|_| Error::Invalid)?;
    app.db
        .call(move |db| db::events(db, q.after, q.limit.unwrap_or(BATCH)))
        .await
        .map(Json)
}

async fn upgrade(State(app): State<App>, ws: WebSocketUpgrade) -> Response {
    ws.max_message_size(1024)
        .max_frame_size(1024)
        .on_upgrade(move |socket| stream(app, socket))
}
async fn close(socket: &mut WebSocket, code: u16) {
    let _ = timeout(
        Duration::from_secs(1),
        socket.send(Frame::Close(Some(CloseFrame {
            code,
            reason: "".into(),
        }))),
    )
    .await;
}
async fn stream(app: App, mut socket: WebSocket) {
    let hello = match timeout(Duration::from_secs(5), socket.recv()).await {
        Ok(Some(Ok(Frame::Text(s)))) => serde_json::from_str::<Subscribe>(&s).ok(),
        _ => None,
    };
    let Some(Subscribe {
        after: mut cursor, ..
    }) = hello.filter(|h| app.authenticated(&h.token).is_some())
    else {
        return close(&mut socket, 4401).await;
    };
    // Subscribe first. Watch only wakes us; SQL is authoritative even for slow clients.
    let mut changes = app.db.changes.subscribe();
    loop {
        let page = match app.db.call(move |db| db::events(db, cursor, BATCH)).await {
            Ok(page) => page,
            Err(Error::Cursor | Error::Invalid) => return close(&mut socket, 4409).await,
            Err(_) => return close(&mut socket, 1011).await,
        };
        for event in page.items {
            let Ok(body) = serde_json::to_string(&event) else {
                return;
            };
            if !matches!(
                timeout(
                    Duration::from_secs(10),
                    socket.send(Frame::Text(body.into()))
                )
                .await,
                Ok(Ok(()))
            ) {
                return;
            }
            cursor = event.seq;
        }
        if cursor < page.seq {
            continue;
        }
        loop {
            tokio::select! {
                result=changes.changed()=>{if result.is_err(){return;}break;},
                frame=socket.recv()=>match frame{
                    Some(Ok(Frame::Ping(_)|Frame::Pong(_)))=>continue,
                    _=>return,
                }
            }
        }
    }
}

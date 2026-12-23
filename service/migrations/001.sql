-- One workspace and one owner per profile database. Remote devices never open this file.
CREATE TABLE workspace (
    id TEXT PRIMARY KEY CHECK(id='local'), name TEXT NOT NULL
) STRICT;
CREATE TABLE device (
    id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL DEFAULT 'local' REFERENCES workspace,
    name TEXT NOT NULL, platform TEXT NOT NULL
) STRICT;
CREATE TABLE profile (
    id TEXT PRIMARY KEY CHECK(id='owner'), device_id TEXT NOT NULL REFERENCES device,
    name TEXT NOT NULL, avatar TEXT NOT NULL, locale TEXT NOT NULL
) STRICT;
CREATE TABLE provider_account (
    id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES device, provider TEXT NOT NULL,
    credential_ref TEXT, billing TEXT NOT NULL CHECK(billing IN ('api','subscription'))
) STRICT;
CREATE TABLE partner (
    id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES device,
    account_id TEXT REFERENCES provider_account, provider TEXT NOT NULL, name TEXT NOT NULL,
    avatar TEXT NOT NULL, model TEXT, effort TEXT
) STRICT;
CREATE TABLE team (
    id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES device, name TEXT NOT NULL
) STRICT;
CREATE TABLE membership (
    team_id TEXT NOT NULL REFERENCES team, partner_id TEXT NOT NULL REFERENCES partner,
    PRIMARY KEY(team_id,partner_id)
) STRICT;
CREATE TABLE team_override (
    team_id TEXT NOT NULL, partner_id TEXT NOT NULL, model TEXT, effort TEXT,
    revision INTEGER NOT NULL CHECK(revision>0), device_id TEXT NOT NULL REFERENCES device,
    PRIMARY KEY(team_id,partner_id),
    FOREIGN KEY(team_id,partner_id) REFERENCES membership
) STRICT;
CREATE TABLE channel (
    id TEXT PRIMARY KEY, team_id TEXT NOT NULL REFERENCES team, name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('team','direct')), partner_id TEXT,
    channel_seq INTEGER NOT NULL DEFAULT 0 CHECK(channel_seq>=0),
    CHECK((kind='direct')=(partner_id IS NOT NULL)),
    FOREIGN KEY(team_id,partner_id) REFERENCES membership
) STRICT;
CREATE INDEX channel_team ON channel(team_id);
CREATE TABLE draft (
    channel_id TEXT PRIMARY KEY REFERENCES channel, device_id TEXT NOT NULL REFERENCES device,
    text TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0)
) STRICT;
CREATE TABLE message (
    id TEXT PRIMARY KEY, channel_id TEXT NOT NULL REFERENCES channel,
    channel_seq INTEGER NOT NULL CHECK(channel_seq>0), request_id TEXT NOT NULL UNIQUE,
    author_id TEXT NOT NULL, author_name TEXT NOT NULL, avatar TEXT NOT NULL,
    device_id TEXT NOT NULL REFERENCES device, text TEXT NOT NULL, created_at INTEGER NOT NULL,
    UNIQUE(channel_id,channel_seq)
) STRICT;
CREATE TABLE recipient (
    message_id TEXT NOT NULL REFERENCES message, partner_id TEXT NOT NULL REFERENCES partner,
    PRIMARY KEY(message_id,partner_id)
) STRICT;
CREATE TABLE run (
    id TEXT PRIMARY KEY, message_id TEXT NOT NULL, partner_id TEXT NOT NULL,
    device_id TEXT NOT NULL REFERENCES device, status TEXT NOT NULL, model TEXT, effort TEXT,
    FOREIGN KEY(message_id,partner_id) REFERENCES recipient
) STRICT;

-- An event is an immutable reference. Draft contents stay in draft only.
CREATE TABLE event (
    seq INTEGER PRIMARY KEY AUTOINCREMENT CHECK(seq BETWEEN 1 AND 9007199254740991),
    id TEXT NOT NULL UNIQUE, channel_id TEXT REFERENCES channel, channel_seq INTEGER,
    kind TEXT NOT NULL, entity_id TEXT NOT NULL, partner_id TEXT REFERENCES partner, version INTEGER NOT NULL CHECK(version>0),
    device_id TEXT NOT NULL REFERENCES device, created_at INTEGER NOT NULL,
    request_id TEXT UNIQUE, digest BLOB, CHECK((request_id IS NULL)=(digest IS NULL)),
    CHECK((channel_id IS NULL)=(channel_seq IS NULL)), UNIQUE(channel_id,channel_seq)
) STRICT;
CREATE TABLE outbox (
    event_seq INTEGER NOT NULL REFERENCES event, endpoint_id TEXT NOT NULL REFERENCES notification_endpoint,
    delivered_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(event_seq,endpoint_id)
) STRICT;

CREATE TABLE task (
    id TEXT PRIMARY KEY, channel_id TEXT NOT NULL REFERENCES channel, title TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL, device_id TEXT NOT NULL REFERENCES device
) STRICT;
CREATE TABLE claim (
    task_id TEXT NOT NULL REFERENCES task, version INTEGER NOT NULL,
    partner_id TEXT NOT NULL REFERENCES partner, created_at INTEGER NOT NULL,
    PRIMARY KEY(task_id,version)
) STRICT;
CREATE TABLE asset (
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, sha256 TEXT NOT NULL, relative_path TEXT NOT NULL UNIQUE,
    bytes INTEGER NOT NULL CHECK(bytes>=0), retention TEXT NOT NULL
) STRICT;
CREATE TABLE artifact (
    id TEXT PRIMARY KEY, task_id TEXT REFERENCES task, name TEXT NOT NULL
) STRICT;
CREATE TABLE revision (
    artifact_id TEXT NOT NULL REFERENCES artifact, version INTEGER NOT NULL,
    asset_id TEXT NOT NULL REFERENCES asset, created_at INTEGER NOT NULL, PRIMARY KEY(artifact_id,version)
) STRICT;
CREATE TABLE submission (
    id TEXT PRIMARY KEY, partner_id TEXT NOT NULL REFERENCES partner, artifact_id TEXT NOT NULL,
    version INTEGER NOT NULL, created_at INTEGER NOT NULL,
    FOREIGN KEY(artifact_id,version) REFERENCES revision, UNIQUE(artifact_id,version)
) STRICT;
CREATE TABLE question (
    id TEXT PRIMARY KEY, channel_id TEXT NOT NULL REFERENCES channel, partner_id TEXT NOT NULL REFERENCES partner,
    body TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('open','answered','dismissed')), reply TEXT
) STRICT;
CREATE TABLE tool_call (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES run, operation TEXT NOT NULL, status TEXT NOT NULL
) STRICT;
CREATE TABLE approval (
    id TEXT PRIMARY KEY, call_id TEXT NOT NULL REFERENCES tool_call, device_id TEXT NOT NULL REFERENCES device,
    summary TEXT NOT NULL, resource_version TEXT NOT NULL, expires_at INTEGER NOT NULL
) STRICT;
CREATE TABLE decision (
    approval_id TEXT PRIMARY KEY REFERENCES approval, device_id TEXT NOT NULL REFERENCES device,
    allowed INTEGER NOT NULL CHECK(allowed IN (0,1)), created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE round_summary (
    channel_id TEXT NOT NULL REFERENCES channel, round_id TEXT NOT NULL, version INTEGER NOT NULL,
    body TEXT NOT NULL, PRIMARY KEY(channel_id,round_id,version)
) STRICT;

-- Money is stored in millionths of the original currency. No binary floating point.
CREATE TABLE price_version (
    id TEXT PRIMARY KEY, provider TEXT NOT NULL, model TEXT NOT NULL, currency TEXT NOT NULL,
    rule_json TEXT NOT NULL, effective_at INTEGER NOT NULL, source TEXT NOT NULL
) STRICT;
CREATE TABLE subscription_period (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES provider_account, plan TEXT NOT NULL,
    currency TEXT NOT NULL, paid_micros INTEGER NOT NULL CHECK(paid_micros>=0), channel TEXT NOT NULL,
    starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL CHECK(ends_at>starts_at)
) STRICT;
CREATE TABLE fx_rate (
    id TEXT PRIMARY KEY, base TEXT NOT NULL, quote TEXT NOT NULL, rate_decimal TEXT NOT NULL, as_of INTEGER NOT NULL
) STRICT;
CREATE TABLE usage_event (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES provider_account, request_id TEXT NOT NULL,
    source TEXT NOT NULL, run_id TEXT REFERENCES run, model TEXT NOT NULL, occurred_at INTEGER NOT NULL,
    input_hit INTEGER, input_miss INTEGER, output INTEGER, price_id TEXT REFERENCES price_version,
    subscription_id TEXT REFERENCES subscription_period, fx_id TEXT REFERENCES fx_rate, currency TEXT,
    cost_micros INTEGER, UNIQUE(account_id,request_id,source)
) STRICT;
CREATE INDEX usage_period ON usage_event(account_id,occurred_at);
CREATE TABLE quota_snapshot (
    account_id TEXT NOT NULL REFERENCES provider_account, window TEXT NOT NULL, used_ppm INTEGER,
    resets_at INTEGER, observed_at INTEGER NOT NULL, PRIMARY KEY(account_id,window,observed_at)
) STRICT;

CREATE TABLE pairing (
    device_id TEXT PRIMARY KEY REFERENCES device, public_key BLOB NOT NULL, generation INTEGER NOT NULL,
    revoked_at INTEGER
) STRICT;
CREATE TABLE remote_session (
    id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES pairing, generation INTEGER NOT NULL,
    started_at INTEGER NOT NULL, ended_at INTEGER
) STRICT;
-- Audit records only. Never reconstruct live permissions from grant rows.
CREATE TABLE "grant" (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES remote_session,
    scope TEXT NOT NULL, created_at INTEGER NOT NULL, ended_at INTEGER
) STRICT;
CREATE TABLE audit (
    id INTEGER PRIMARY KEY, device_id TEXT NOT NULL REFERENCES device, action TEXT NOT NULL,
    outcome TEXT NOT NULL, created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE job (
    id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES device, kind TEXT NOT NULL,
    input_id TEXT REFERENCES asset, status TEXT NOT NULL
) STRICT;
CREATE TABLE job_attempt (
    job_id TEXT NOT NULL REFERENCES job, attempt INTEGER NOT NULL, status TEXT NOT NULL,
    output_id TEXT REFERENCES asset, PRIMARY KEY(job_id,attempt)
) STRICT;
CREATE TABLE provider_task (
    provider TEXT NOT NULL, external_id TEXT NOT NULL, job_id TEXT NOT NULL, attempt INTEGER NOT NULL,
    PRIMARY KEY(provider,external_id), FOREIGN KEY(job_id,attempt) REFERENCES job_attempt
) STRICT;
CREATE TABLE import_batch (
    id TEXT PRIMARY KEY, source_id TEXT NOT NULL, created_at INTEGER NOT NULL, state TEXT NOT NULL,
    UNIQUE(id,source_id)
) STRICT;
CREATE TABLE legacy_map (
    batch_id TEXT NOT NULL, source_id TEXT NOT NULL, kind TEXT NOT NULL, old_id TEXT NOT NULL,
    new_id TEXT NOT NULL, imported_version INTEGER NOT NULL,
    FOREIGN KEY(batch_id,source_id) REFERENCES import_batch(id,source_id),
    PRIMARY KEY(source_id,kind,old_id)
) STRICT;
CREATE TABLE skill_install (
    id TEXT PRIMARY KEY, version TEXT NOT NULL, manifest_hash TEXT NOT NULL, source TEXT NOT NULL
) STRICT;
CREATE TABLE tool_grant (
    partner_id TEXT NOT NULL REFERENCES partner, skill_id TEXT NOT NULL REFERENCES skill_install,
    manifest_hash TEXT NOT NULL, tool TEXT NOT NULL, PRIMARY KEY(partner_id,skill_id,manifest_hash,tool)
) STRICT;
CREATE TABLE schedule (
    id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES device, rule TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE TABLE preference (
    profile_id TEXT NOT NULL REFERENCES profile, key TEXT NOT NULL, value_json TEXT NOT NULL, PRIMARY KEY(profile_id,key)
) STRICT;
CREATE TABLE notification_endpoint (
    id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES device, credential_ref TEXT NOT NULL
) STRICT;

INSERT INTO workspace VALUES('local','Tellurion');
INSERT INTO device(id,name,platform) VALUES('desktop','Tellurion','desktop');
INSERT INTO profile VALUES('owner','desktop','You','owner','zh-CN');
INSERT INTO team VALUES('home','desktop','Tellurion');
INSERT INTO channel(id,team_id,name,kind) VALUES('general','home','Tellurion','team');

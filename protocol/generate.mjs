// Single source of truth for the wire format. Run with Node, no install required.
import { readFileSync, writeFileSync } from 'node:fs';
import { controlTools } from './control.mjs';

const version = 1;
const controlOps = controlTools.filter(t=>!['desktop_windows','desktop_look'].includes(t.name))
  .map(t=>t.name.slice(8)).map(s=>s[0].toUpperCase()+s.slice(1));
const enums = {
  ControlOperation: controlOps,
  ControlState: ['Pending','Claimed','Cancelled'],
  EventKind: ['MessageCreated', 'DraftChanged', 'OverrideChanged', 'HistoryImported', 'ActivityChanged','ChannelsChanged','CollaborationChanged','QuotaChanged','PartnersChanged','MemoryCleared'],
  PartnerKind: ['Api','Cli'],
  PartnerAccess: ['Active','Paused','Removed'],
  ApiBrand: ['Moonshot','Dashscope','Minimax','Zhipu','Openrouter','Custom'],
  ImportState: ['Running', 'Done', 'Failed'],
  ImportMemberPolicy: ['Manual', 'Match'],
  ActivityPhase: ['Idle','Queued','Running','Completed','Failed','Interrupted'],
  ChannelKind: ['Team', 'Direct'],
  UsageWindow: ['Peak', 'Offpeak'],
  AttachmentKind: ['Image', 'File'],
  // S159: per-team responder model (progress questions + summaries).
  TeamResponder: ['Auto', 'Off', 'Deepseek', 'Claude', 'Codex', 'Gemini'],
  ResponderModel: ['Deepseek', 'Claude', 'Codex', 'Gemini', 'Local', 'Steps'],
  ResponderProvider: ['Deepseek', 'Claude', 'Codex', 'Gemini', 'Local'],
};
const records = {
  QueuedRun: 'run_id:String message_id:String channel_seq:i64',
  QueuedInterruption: 'run_id:String message_id:String steps:String[]',
  DirectActivity: 'channel_id:String partner_id:String seq:i64 run_id:?String message_id:?String phase:ActivityPhase queued:i64 busy_since:?i64 thinking_seconds:i64 steps:String[] queue:QueuedRun[] interruptions:QueuedInterruption[]',
  ImportSelection: 'preview_id:String team_ids:String[] member_policy:?ImportMemberPolicy',
  ImportRequest: 'request_id:String source_path:String preview:bool selection:?ImportSelection',
  ImportDelta: 'changed:bool new_team:bool tasks:i64 cards:i64 mailbox:i64',
  ImportTeam: 'team_id:String channel_id:String name:String messages:i64 added:i64 room_sends:i64 phone_sends:i64 mailbox:i64 tasks:i64 cards:i64 delta:?ImportDelta',
  ImportProgress: 'request_id:String preview:bool state:ImportState total_teams:i64 teams:ImportTeam[] error:?String',
  Ready: 'protocol:u32 port:u16',
  Session: 'protocol:u32 token:String',
  Subscribe: 'token:String after:i64',
  ApiError: 'code:String',
  Health: 'protocol:u32 schema:i64 workspace_id:String device_id:String seq:i64',
  Partner: 'id:String name:String provider:String avatar:String model:?String effort:?String kind:?PartnerKind brand:?ApiBrand base_url:?String models:?String[] efforts:?String[] revision:?i64',
  CreatePartner: 'request_id:String name:String brand:ApiBrand base_url:String models:String[] default_model:String efforts:String[] default_effort:?String',
  PatchPartner: 'request_id:String expected_revision:i64 name:?String brand:?ApiBrand base_url:?String models:?String[] default_model:?String efforts:?String[] default_effort:?String',
  DeletePartner: 'request_id:String expected_revision:i64',
  DeletedPartner: 'id:String revision:i64',
  ForgetPartner: 'request_id:String',
  ForgottenPartner: 'team_id:String partner_id:String forgotten_at:i64 version:i64',
  InactivePartner: 'partner:Partner state:PartnerAccess',
  PartnerList: 'items:Partner[] seq:i64 inactive:?InactivePartner[]',
  SetPartnerAccess: 'request_id:String partner_id:String expected_seq:i64 state:PartnerAccess',
  PartnerAccessReceipt: 'seq:i64',
  // S159: responder is the team's responder model ('auto' | 'off' | provider id); old mocks may omit it.
  // S325: archived/revision are the team's archive flag and data revision (optionals keep old mocks type-checking).
  Channel: 'id:String team_id:String kind:ChannelKind name:String channel_seq:i64 member_ids:String[] partner_id:?String members:?TeamMember[] workspace_dir:?String workspace_extra_dirs:String[] file_policy:String responder:TeamResponder archived:bool revision:i64 incarnation:?i64',
  TeamMember: 'partner_id:String nickname:?String permission:?String permission_until:?i64',
  SetMemberPermission: 'request_id:String partner_id:String mode:String duration:String expected_revision:i64',
  TeamNickname: 'partner_id:String nickname:String',
  ArchivedDirect: 'id:String team_id:String partner_id:String name:String channel_seq:i64',
  ChannelList: 'items:Channel[] seq:i64 archived_directs:?ArchivedDirect[]',
  MessageQuote: 'id:String channel_seq:i64 author_id:String author_name:String text:String excerpt:?String',
  Attachment: 'id:String name:String mime:String bytes:i64 kind:AttachmentKind text_chars:?i64',
  AttachmentUpload: 'name:String mime:String bytes:i64 sha256:String text_excerpt:?String excerpt_chars:?i64',
  AttachmentCreated: 'id:String',
  AttachmentMeta: 'id:String name:String mime:String bytes:i64',
  // S216 (#123 B2): snapshot for kind='cross_team' messages (absent on every other message).
  // target_partner_id is only present when someone in the target team was woken.
  CrossTeamInfo: 'source_team_id:String source_team_name:String source_partner_id:String source_partner_name:String target_partner_id:?String',
  // S223: peer dispatch (research/partner-dispatch.md §1.1/§2). Present on kind='peer' messages
  // (recipients in `to`, or `all`) and on replies that were auto-reported to their dispatcher
  // (`report_to` lists those dispatchers).
  PeerInfo: 'to:String[] all:bool report_to:String[] chain_id:String',
  Message: 'id:String channel_id:String channel_seq:i64 author_id:String author_name:String avatar:String device_id:String text:String created_at:i64 request_id:String reply_to:?MessageQuote attachments:?Attachment[] kind:?String interrupted:?bool cross_team:?CrossTeamInfo peer:?PeerInfo imported:?bool recipient_ids:?String[]',
  MessagePage: 'items:Message[] next_before:?i64 seq:i64',
  RunSteps: 'run_id:String reply_id:String message_id:String partner_id:String phase:ActivityPhase thinking_seconds:i64 steps:String[] started_at:?i64 completed_at:i64',
  RunStepsPage: 'items:RunSteps[]',
  // note=true (1b 4.2) stores the message + emits MessageCreated but skips activity::route().
  SendMessage: 'request_id:String text:String draft_revision:?i64 recipient_ids:?String[] reply_to_id:?String attachments:?String[] note:?bool injected_ids:?String[] reply_excerpt:?String',
  // S216 (#123 B2): POST /v1/internal/cross-team/send (bearer-protected, main process only).
  CrossTeamSend: 'run_id:String channel_id:String partner_id:String target_team_id:String message:String to_partner_name:?String',
  CrossTeamResult: 'team_id:String team_name:String hop:i64 woke:bool woke_partner_name:?String',
  // S223: POST /v1/internal/team/send (bearer-protected, main process only). `to` is a teammate
  // name or nickname, "all", or "auto"; `prefer` (names) only narrows the "auto" candidates.
  TeamSend: 'run_id:String channel_id:String partner_id:String to:String message:String prefer:?String[]',
  // S223 response contract (same shape the main-process broker validates, S224 D2):
  // success = `{queued:[{partnerId,name}], picked: null | {partnerId,name,quotaUsed,quotaFresh}}`.
  // Business refusals are HTTP 200 `{error, status, partners?}` (codes: INVALID, FORBIDDEN,
  // UNKNOWN_PARTNER, NO_FREE_PARTNER, CHAIN_STOPPED, CHAIN_LIMIT, RUN_LIMIT, RATE_LIMIT, DEPTH_LIMIT).
  // `picked` is only set for to:"auto"; `partners` on NO_FREE_PARTNER holds each candidate's state.
  TeamSendQueued: 'partner_id:String name:String',
  TeamSendPicked: 'partner_id:String name:String quota_used:i64 quota_fresh:bool',
  // S228: `limited_until` is only present when a queued recipient is under a quota hold
  // (ms epoch of the recorded reset time).
  TeamSendResult: 'queued:TeamSendQueued[] picked:?TeamSendPicked limited_until:?i64',
  PeerPartnerState: 'name:String busy:bool quota_used:i64 quota_fresh:bool',
  // S223: POST /v1/channels/{channel}/chains/{chain}/stop.
  ChainStopped: 'chain_id:String interrupted:i64 voided:i64',
  // S228: GET /v1/channels/{channel}/chains/active (desktop route, chains not yet ended).
  ChainActive: 'chain_id:String rounds:i64 max_rounds:i64 started_at:i64',
  ChainActiveList: 'chains:ChainActive[]',
  // S228: POST /v1/internal/team/tasks (peer actor; op = list | create | update).
  // S231: `parent_id`, `checklist` (full replacement on update), `note` (submission note).
  TeamTasks: 'run_id:String channel_id:String partner_id:String op:String status:?String title:?String description:?String owner:?String blocked_by:?String[] id:?String expected_updated_at:?i64 parent_id:?String checklist:?ChecklistItem[] note:?String',
  // S231: goal-board fields appended (tree position, checklist, review workflow, submission).
  TeamTaskRow: 'id:String title:String status:String owner:?String blocked_by:String[] updated_at:i64 parent_id:?String position:i64 checklist:ChecklistItem[] needs_review:bool review_state:String reviewer:?String review_round:i64 review_note:?String description:?String submission_note:?String owner_id:?String reviewer_id:?String assign_run_id:?String review_run_id:?String previous_owner_id:?String created_by:?String batch_id:?String created_at:?i64 started_at:?i64 completed_at:?i64 interruption_reason:?String',
  TeamTasksList: 'tasks:TeamTaskRow[]',
  TeamTaskResult: 'task:TeamTaskRow',
  // S231: goal board (research/goal-board.md §1-§3, §5).
  ChecklistItem: 'title:String done:bool',
  TaskChange: 'task_id:String field:String from:?String to:?String reason:String discussed_by:String[] expected_updated_at:i64',
  TeamGoal: 'run_id:String channel_id:String partner_id:String',
  GoalView: 'goal_title:?String autopilot:bool tasks:TeamTaskRow[]',
  GoalPatch: 'goal_title:?String autopilot:?bool',
  TeamReview: 'run_id:String channel_id:String partner_id:String id:String verdict:String note:?String',
  TeamProposal: 'run_id:String channel_id:String partner_id:String id:String field:String to:?String reason:String discussed_by:String[]',
  TeamProposalResult: 'id:String task_id:String field:String',
  // S236: duty model server side (research/partner-dispatch.md §2b, internal /v1/internal/duty/* routes).
  // POST /v1/internal/duty/status = one wake of the duty model (counts toward 60 per rolling day).
  DutyStatusReq: 'team_id:String',
  DutyStatus: 'team_id:String wake_id:String actions_left:i64 wakes_today:i64 wakes_limit:i64 events:DutyEvent[] wait_until:?i64 partners:DutyPartner[] unclaimed:DutyTask[] stuck:DutyTask[] waiting:DutyWait[] last:?DutyLast',
  DutyPartner: 'partner_id:String name:String quota_used:?i64 quota_resets_at:?i64 quota_fresh:bool limited_until:?i64 doing:?String queued:i64',
  DutyTask: 'task_id:String title:String status:String owner:?String reason:String',
  DutyWait: 'waiter:String waiting_for:String queued:i64 channel_id:String',
  DutyLast: 'wake_id:String started_at:i64 result:String actions:String[]',
  DutyTriggersReq: 'team_id:String',
  DutyTriggers: 'wait_until:?i64 events:DutyEvent[]',
  DutyEvent: 'id:String kind:String channel_id:?String partner_id:?String partner:?String item_id:?String note:String created_at:i64',
  DutyWakeReq: 'team_id:String wake_id:String partner_id:String note:?String',
  DutyReassignReq: 'team_id:String wake_id:String item_id:String to:String',
  DutyNotifyReq: 'team_id:String wake_id:String text:String',
  DutyWaitReq: 'team_id:String wake_id:String until:i64',
  DutyReportReq: 'team_id:String wake_id:String result:String',
  DutyReport: 'wake_id:String result:String',
  DutyAction: 'id:String kind:String summary:String actions_left:i64',
  FirstMessage: 'text:String draft_revision:?i64 recipient_ids:?String[]',
  CreateTeam: 'request_id:String name:?String member_ids:String[] first_message:?FirstMessage nicknames:?TeamNickname[]',
  // S147: dir null clears the team's workspace folder; mode is 'ask' | 'auto-edit'.
  SetTeamWorkspace: 'request_id:String dir:?String extra_dirs:?String[] mode:String',
  PatchTeam: 'request_id:String name:?String member_ids:?String[] archived:?bool',
  TeamResult: 'team:Channel directs:Channel[] message:?Message',
  // S325: DELETE /v1/teams/{id}. expectedRevision must equal the team's revision;
  // DeletedTeam returns what was removed so the UI can show it.
  DeleteTeam: 'request_id:String expected_revision:i64',
  DeletedTeam: 'id:String channels:i64 messages:i64 tasks:i64 cards:i64 memories:i64 members:i64 overrides:i64 goals:i64 cron_jobs:i64 channel_id:?String incarnation:?i64',
  UsageRow: 'partner_id:String provider:?String team_id:?String channel_id:String channel_kind:ChannelKind window:?UsageWindow day:String model:?String billing:?String input:?i64 output:?i64 cache_read:?i64 runs:i64',
  UsagePage: 'items:UsageRow[] seq:i64',
  QuotaRow: 'partner_id:String limit_id:String window_minutes:u32 used_percent:u32 resets_at:?i64 observed_at:i64',
  QuotaPage: 'items:QuotaRow[] seq:i64',
  // S231: `choice` is only used by task_change cards: "approve" | "reject".
  Answer: 'request_id:String reply:?String choice:?String',
  Decide: 'request_id:String allowed:bool resource_version:String',
  CreateTask: 'request_id:String title:String description:?String blocked_by:?String[] owner_id:?String',
  SetStatus: 'request_id:String status:String expected_updated_at:i64',
  // S231 (G1b): the user can turn the review requirement off/on per task from the goal panel.
  SetNeedsReview: 'request_id:String needs_review:bool expected_updated_at:i64',
  SetBlockedBy: 'request_id:String blocked_by:String[] expected_updated_at:i64',
  Assign: 'request_id:String partner_id:?String expected_updated_at:i64',
  ResumeTask: 'request_id:String expected_updated_at:i64',
  DeleteTask: 'request_id:String expected_updated_at:i64',
  ReorderTask: 'request_id:String expected_updated_at:i64 before_id:?String',
  ReviewSubmission: 'request_id:String decision:String reply:?String',
  StartSummary: 'request_id:String partner_id:String redo:?bool',
  // S159: responder model wiring (progress questions live in main; these are the service routes).
  SetTeamResponder: 'request_id:String responder:TeamResponder',
  ResponderReply: 'request_id:String text:String model:ResponderModel',
  StartResponderSummary: 'request_id:String redo:?bool',
  ResponderSummaryStart: 'round_id:String version:i64 prompt:String range_start_seq:i64 range_end_seq:i64 request_message_id:String',
  CompleteResponderSummary: 'version:i64 body:String provider:ResponderProvider model:?String',
  MarkSummaryRead: 'request_id:String',
  SetNickname: 'request_id:String nickname:?String',
  CronJob: 'id:String name:String expr:String channel_id:String recipient_ids:?String[] text:String enabled:bool on_missed:String next_run_at:i64 last_run_at:?i64 last_status:?String last_error:String last_run_id:?String run_count:i64 created_at:i64 updated_at:i64',
  CronJobs: 'items:CronJob[]',
  CreateCronJob: 'request_id:String name:String expr:String channel_id:String recipient_ids:?String[] text:String enabled:?bool on_missed:?String',
  PatchCronJob: 'request_id:String expected_updated_at:i64 name:?String expr:?String channel_id:?String recipient_ids:?String[] text:?String enabled:?bool on_missed:?String',
  DeleteCronJob: 'request_id:String',
  RunCronJob: 'request_id:String',
  CronRun: 'message_id:String',
  CronDeleted: 'id:String',
  TeamMemory: 'id:String team_id:String text:String source_message_id:?String created_at:i64 updated_at:i64 revision:i64',
  TeamMemories: 'items:TeamMemory[]',
  AddTeamMemory: 'request_id:String text:String source_message_id:?String',
  PatchTeamMemory: 'request_id:String text:String expected_revision:i64',
  DeleteTeamMemory: 'request_id:String expected_revision:i64',
  DeletedTeamMemory: 'id:String',
  TeamStopped: 'interrupted:i64 voided:i64',
  ControlProposal: 'run_id:String call_id:String operation:ControlOperation summary:String resource_version:String expires_at:i64',
  ControlClaim: 'run_id:String call_id:String resource_version:String',
  ControlTicket: 'run_id:String call_id:String resource_version:String expires_at:i64 state:ControlState',
  // S147: generic CLI approval card (operation kind stored as text, not a ControlOperation).
  ApprovalProposal: 'run_id:String call_id:String operation:String summary:String resource_version:String expires_at:i64',
  ApprovalCancel: 'run_id:String resource_version:String',
  // 1b #20: workspace file edit ledger (record + collision check before approval cards).
  RecordCommand: 'run_id:String channel_id:String partner_id:String command:String',
  CommandRecord: 'run_id:String partner_id:String command:String allowed_at:i64',
  FileEditRecord: 'run_id:String paths:String[]',
  FileEditRecorded: 'recorded:i64',
  FileConflict: 'path:String partner_id:String partner_name:String minutes_ago:i64',
  FileConflicts: 'conflicts:FileConflict[]',
  Draft: 'channel_id:String text:String revision:i64',
  SaveDraft: 'request_id:String text:String expected_revision:i64',
  TeamOverride: 'team_id:String partner_id:String model:?String effort:?String revision:i64',
  SetOverride: 'request_id:String model:?String effort:?String expected_revision:i64',
  Event: 'id:String seq:i64 channel_id:?String channel_seq:?i64 kind:EventKind entity_id:String partner_id:?String version:i64 device_id:String created_at:i64 request_id:?String message:?Message activity:?DirectActivity',
  EventPage: 'items:Event[] seq:i64',
};
// Rust query result structs live next to their SQL in collaboration_reads.rs / search.rs.
const projections = {
  QuestionRow:'id:String partner_id:String body:String options:?String[] kind:?String payload:?TaskChange',
  BoardRow:'id:String title:String status:String version:i64 device_id:String partner_id:?String description:?String owner_id:?String blocked_by:String[] updated_at:i64 parent_id:?String has_children:bool',
  SubmissionRow:'id:String artifact_id:?String name:String version:i64 partner_id:String created_at:i64 summary:?String commit:?String files:?String[] state:?String task_id:?String review_note:?String reviewed_at:?i64',
  ImportedCard:'id:String partner_id:?String kind:String body:String state:String created_at:i64 reply:?String',
  PendingApproval:'id:String partner_id:String summary:String resource_version:String expires_at:i64',
  SummaryRow:'round_id:String version:i64 body:String message_id:?String author_partner_id:?String created_at:i64 read_at:?i64 range_start_seq:i64 range_end_seq:i64 responder:?String',
  FileCollision:'path:String partner_ids:String[] minutes_ago:i64 edited_at:i64',
  Collaboration:'seq:i64 questions:QuestionRow[] board:BoardRow[] next_task:?String next_summary:?String submissions:SubmissionRow[] cards:ImportedCard[] approvals:PendingApproval[] summaries:SummaryRow[] unread_summaries:i64 collisions:FileCollision[]',
  SearchSnippet:'text:String start:u32 len:u32',
  SearchHit:'channel_id:String channel_name:String channel_seq:i64 message_id:String author_id:String created_at:i64 snippet:SearchSnippet imported_author_name:?String',
  SearchPage:'items:SearchHit[] next_before:?String',
};
const camel = s => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
const lower = s => s[0].toLowerCase() + s.slice(1);
const rust = t => t.startsWith('?') ? 'Option<' + rust(t.slice(1)) + '>' :
  t.endsWith('[]') ? 'Vec<' + rust(t.slice(0,-2)) + '>' : t;
const ts = t => t.startsWith('?') ? ts(t.slice(1)) + ' | null' :
  t.endsWith('[]') ? ts(t.slice(0,-2)) + '[]' :
  ({ bool: 'boolean', String: 'string', u16: 'number', u32: 'number', i64: 'number' })[t] ?? t;
const banner = '// Generated by protocol/generate.mjs. Do not edit.\n';
let rs = banner + 'use serde::{Deserialize, Serialize};\n\npub const PROTOCOL: u32 = ' + version + ';\n';
let types = banner + 'export const PROTOCOL = ' + version + ' as const;\n';
const derive = '\n#[derive(Clone, Serialize, Deserialize)]\n#[serde(rename_all = "camelCase", deny_unknown_fields)]\n';
for (const [name, values] of Object.entries(enums)) {
  const control = name === 'ControlOperation';
  const wireName = x => control ? 'desktop_' + lower(x) : lower(x);
  rs += derive + 'pub enum ' + name + ' {\n' + values.map(x =>
    (control ? '    #[serde(rename = "' + wireName(x) + '")]\n' : '') + '    ' + x + ',\n').join('') + '}\n';
  types += '\nexport type ' + name + ' = ' + values.map(x => JSON.stringify(wireName(x))).join(' | ') + ';\n';
}
for (const [name, spec] of Object.entries(records)) {
  const traits = ['ImportTeam', 'ImportDelta'].includes(name) ? derive.replace('Clone,', 'Clone, PartialEq,') : derive;
  rs += traits + 'pub struct ' + name + ' {\n';
  types += '\nexport interface ' + name + ' {\n';
  for (const field of spec.split(' ')) {
    const [key, type] = field.split(':');
    // Old receipts omit the per-team counts of newly imported items.
    const selection = name === 'ImportRequest' && key === 'selection';
    const memberPolicy = name === 'ImportSelection' && key === 'member_policy';
    const extension = (name === 'MessageQuote' && key === 'excerpt') || selection || memberPolicy || (name === 'ImportTeam' && key === 'delta') ||
      (name === 'Partner' && ['kind','brand','base_url','models','efforts','revision'].includes(key)) ||
      (name === 'UsageRow' && key === 'provider') ||
      (name === 'Channel' && key === 'incarnation') ||
      (name === 'DeletedTeam' && ['channel_id','incarnation'].includes(key)) ||
      (name === 'PartnerList' && key === 'inactive') ||
      (name === 'ChannelList' && key === 'archived_directs') ||
      (name === 'Message' && ['imported', 'recipient_ids'].includes(key)) ||
      (name === 'Channel' && key === 'members') ||
      // S346b: per-team extra folders the user granted; older clients omit it.
      (name === 'SetTeamWorkspace' && key === 'extra_dirs');
    const peerOptional = (name === 'TeamMember' && ['permission','permission_until'].includes(key)) ||
      (name === 'Message' && key === 'peer') ||
      (name === 'TeamSend' && key === 'prefer') ||
      (name === 'TeamSendResult' && ['picked', 'limited_until'].includes(key)) ||
      (name === 'TeamTasks' && ['status', 'title', 'description', 'owner', 'blocked_by', 'id', 'expected_updated_at', 'parent_id', 'checklist', 'note'].includes(key)) ||
      (name === 'TeamTaskRow' && ['owner', 'parent_id', 'reviewer', 'review_note', 'description', 'submission_note', 'owner_id', 'reviewer_id', 'assign_run_id', 'review_run_id', 'previous_owner_id', 'created_by', 'batch_id', 'created_at', 'started_at', 'completed_at', 'interruption_reason'].includes(key));
    const optional = extension || (['FirstMessage','PatchTeam','CreatePartner','PatchPartner'].includes(name) && type.startsWith('?')) || (name==='SendMessage' && ['recipient_ids','reply_to_id','attachments','note','injected_ids','reply_excerpt'].includes(key)) || (name === 'Message' && ['reply_to', 'attachments', 'kind', 'interrupted', 'cross_team'].includes(key)) || peerOptional || (name === 'CrossTeamInfo' && key === 'target_partner_id') || (name === 'CrossTeamSend' && key === 'to_partner_name') || (name === 'StartSummary' && key === 'redo') || (name === 'StartResponderSummary' && key === 'redo') || (name === 'CompleteResponderSummary' && key === 'model') || (name === 'Channel' && ['member_ids', 'partner_id', 'workspace_dir', 'file_policy', 'responder', 'archived', 'revision'].includes(key)) || (name === 'Event' && key === 'activity') ||
      (name === 'TeamTaskRow' && ['position', 'checklist', 'needs_review', 'review_state', 'review_round'].includes(key)) ||
      (name === 'Answer' && key === 'choice') ||
      (name === 'GoalPatch' && ['goal_title', 'autopilot'].includes(key)) ||
      (name === 'GoalView' && key === 'goal_title') ||
      (name === 'TeamReview' && key === 'note') ||
      (name === 'TeamProposal' && key === 'to') ||
      (name === 'TaskChange' && ['from', 'to'].includes(key)) ||
      (name === 'UsageRow' && ['team_id', 'window'].includes(key)) ||
      (name === 'Attachment' && key === 'text_chars') ||
      (name === 'AttachmentUpload' && ['text_excerpt', 'excerpt_chars'].includes(key)) ||
      (name === 'CreateTask' && ['description', 'blocked_by', 'owner_id'].includes(key)) ||
      (name === 'CreateTeam' && key === 'nicknames') ||
      (name === 'CreateCronJob' && ['recipient_ids', 'enabled', 'on_missed'].includes(key)) ||
      (name === 'PatchCronJob' && ['name', 'expr', 'channel_id', 'recipient_ids', 'text', 'enabled', 'on_missed'].includes(key)) ||
      (name === 'CronJob' && ['recipient_ids', 'last_run_at', 'last_status', 'last_run_id'].includes(key)) ||
      (name === 'TeamMemory' && key === 'source_message_id') ||
      (name === 'AddTeamMemory' && key === 'source_message_id') ||
      (name.startsWith('Duty') && type.startsWith('?'));
    if (extension || (name === 'PatchTeam' && key === 'archived') || (name==='SendMessage' && ['recipient_ids','reply_to_id','attachments','note','injected_ids','reply_excerpt'].includes(key)) || (name === 'Message' && ['reply_to', 'attachments', 'kind', 'interrupted', 'cross_team'].includes(key)) || peerOptional || (name === 'CrossTeamInfo' && key === 'target_partner_id') || (name === 'CrossTeamSend' && key === 'to_partner_name') || (name === 'Attachment' && key === 'text_chars') ||
      (name === 'CronJob' && ['recipient_ids', 'last_run_at', 'last_status', 'last_run_id'].includes(key)) ||
      (name === 'TeamMemory' && key === 'source_message_id') ||
      (name.startsWith('Duty') && type.startsWith('?'))) rs += '    #[serde(skip_serializing_if = "Option::is_none")]\n';
    // `queue` is newer than stored activity_snapshot JSON, so Rust defaults it to
    // empty; TS keeps it optional so old snapshots/mocks without it still type-check.
    const queueField = name === 'DirectActivity' && key === 'queue';
    // S346b: extra workspace folders; empty lists stay off the wire so older rows look unchanged.
    const omitEmpty = (name === 'Channel' && key === 'workspace_extra_dirs') ||
      (name === 'DirectActivity' && key === 'interruptions');
    if (omitEmpty) rs += '    #[serde(default, skip_serializing_if = "Vec::is_empty")]\n';
    else if (name === 'Channel' && key === 'responder') rs += '    #[serde(default = "default_responder")]\n';
    else if (selection) rs += '    #[serde(default, deserialize_with = "import_selection")]\n';
    else if (memberPolicy) rs += '    #[serde(default, deserialize_with = "import_member_policy")]\n';
    else if (optional || queueField) rs += '    #[serde(default)]\n';
    rs += '    pub ' + key + ': ' + rust(type) + ',\n';
    types += '  ' + camel(key) + (optional || queueField || omitEmpty ? '?' : '') + ': ' + ts(extension ? type.slice(1) : type) + ';\n';
  }
  rs += '}\n';
  types += '}\n';
}
// Only absence means a legacy full import. An explicit null must not widen a selection.
rs += '\nfn import_selection<\'de, D: serde::Deserializer<\'de>>(\n    d: D,\n) -> Result<Option<ImportSelection>, D::Error> {\n    ImportSelection::deserialize(d).map(Some)\n}\n';
// Explicit null cannot mean legacy membership matching.
rs += '\nfn import_member_policy<\'de, D: serde::Deserializer<\'de>>(\n    d: D,\n) -> Result<Option<ImportMemberPolicy>, D::Error> {\n    ImportMemberPolicy::deserialize(d).map(Some)\n}\n';
// S159: older rows without a responder setting default to "auto".
rs += '\nfn default_responder() -> TeamResponder {\n    TeamResponder::Auto\n}\n';
for (const [name,spec] of Object.entries(projections)) {
  types+='\nexport interface '+name+' {\n';
  if (name === 'PendingApproval') types+='  operation?: ControlOperation;\n';
  for(const pair of spec.split(' ')) {
    const [key,type]=pair.split(':');
    // Newer columns are optional so older mocks/clients without them still type-check.
    const boardExtra = (name === 'SearchHit' && key === 'imported_author_name') ||
      (name === 'BoardRow' && ['description','owner_id','blocked_by','updated_at','parent_id','has_children'].includes(key)) ||
      (name === 'SummaryRow' && ['message_id','author_partner_id','created_at','read_at','range_start_seq','range_end_seq','responder'].includes(key)) ||
      (name === 'Collaboration' && ['unread_summaries', 'next_summary', 'collisions'].includes(key)) ||
      (name === 'QuestionRow' && ['options', 'kind', 'payload'].includes(key)) ||
      (name === 'SubmissionRow' && ['artifact_id','summary','commit','files','state','task_id','review_note','reviewed_at'].includes(key));
    types+='  '+camel(key)+(boardExtra?'?':'')+': '+ts(type)+';\n';
  }
  types+='}\n';
}
types += "\nexport interface DesktopControlSettings {\n  enabled: boolean;\n  scope: 'desktop' | 'window';\n  commandBarEnabled: boolean;\n  shortcut: string;\n}\n";
types += '\nexport type ControlToolCall =\n' + controlTools.map(({name,inputSchema})=>{
  const fields=Object.entries(inputSchema.properties).map(([k,v])=>
    k+': '+(v.enum ? v.enum.map(value=>JSON.stringify(value)).join(' | ') : v.type==='integer'?'number':'string'));
  return '  | { name: '+JSON.stringify(name)+'; arguments: '+(fields.length?'{ '+fields.join('; ')+' }':'Record<string, never>')+' }';
}).join('\n')+';\n';
types += `
export type DevicePlatform = 'android' | 'ios' | 'ipados';
export interface Invitation { inviteId: string; code: string; expiresAt: number }
export interface Candidate { name: string; platform: DevicePlatform; fingerprint: string }
export interface Pending extends Candidate { inviteId: string; expiresAt: number }
export interface Device extends Candidate { id: string; generation: number; pairedAt: number }
export interface DevicePage {
  now: number;
  items: Device[];
  pending: Pending | null;
  invitation: Omit<Invitation,'code'> | null;
}
export type PairingDecision = { allow: true; fingerprint: string } | { allow: false; fingerprint: null };
export interface RevokedDevice { id: string; generation: number; revokedAt: number }
export interface PairDevice {
  inviteId: string; code: string; name: string; platform: DevicePlatform; publicKey: string; signature: string;
}
export interface DeviceIdentity { deviceId: string; generation: number }
export interface DeviceChallenge extends DeviceIdentity { nonce: string; expiresAt: number }
export interface DeviceProof extends DeviceIdentity { nonce: string; signature: string }
export interface PhoneApproval {
  id: string; operation: 'command' | 'file_edit' | 'other'; summaryHash: string; resourceVersion: string; expiresAt: number;
  hint: 'write' | 'edit' | 'files' | 'git-status' | 'git-diff' | 'test' | 'build' | 'command' | 'other';
}
export interface PhoneLane { channelId: string; partnerId: string; name: string; version: string; runId: string; approvals?: PhoneApproval[] }
export interface PhoneInboxBatch {
  items: {id:string; version:string; kind:'question'|'notice'|'summary'|'proposal'|'unsupported';
    name:string|null; body:string|null; options:string[]|null; canAnswer:boolean}[];
  partial:boolean;
}
export interface PhoneDirectory {
  partners: {id:string; name:string}[]; createVersion: string;
  teams: {channelId:string; version:string; members: {id:string;name:string}[];
    taskCount?:number; display?: {id:string; provider:string; model:string|null; permission?:string}[]}[];
}
export interface PhoneUpload { token: string; name: string; bytes: number; sha256: string; expiresAt: number }
export type PhoneInboxAction = 'answer' | 'dismiss' | 'ackNote' | 'readSummary';
export interface PhoneCommand extends DeviceProof {
  card?: {room:string;id:string};
  requestId: string; expiresAt: number; channelId: string; partnerId: string; version: string;
  action: 'send' | 'stop' | 'allow' | 'deny' | 'chat' | 'create' | PhoneInboxAction; runId: string; text: string; approval?: PhoneApproval;
  recipientIds?: string[]; dispatch?: boolean; upload?: PhoneUpload;
}
export interface PhoneReceipt { requestId: string; duplicate: boolean }

export type RemoteAsk = 'view' | 'control';
export interface RemoteRequest {
  id: string;
  deviceId: string;
  deviceName: string;
  kind: RemoteAsk;
  expiresAt: number;
}
export interface RemoteSession {
  id: string;
  deviceId: string;
  deviceName: string;
  startedAt: number;
  control: boolean;
}
export interface RemoteState {
  requests: RemoteRequest[];
  session: RemoteSession | null;
}

/** S407: what a phone's own connection may know. Main process only. */
export interface RemoteConnection {
  asking: RemoteAsk | null;
  usedView: boolean;
  usedControl: boolean;
  sessionId: string | null;
  control: boolean;
}

export type ControlToolResult =
  | { ok: true; kind: 'windows'; windows: {windowId:string; title:string}[] }
  | { ok: true; kind: 'view'; viewId:string; width:number; height:number; controls:string }
  | { ok: true; kind: 'done' }
  | { ok: false; code: 'INVALID' | 'UNAVAILABLE' | 'DENIED' | 'STALE' | 'BUSY' | 'CANCELLED' | 'TIMEOUT' | 'UNKNOWN_RESULT' };
`;
for (const [path, body] of [['./index.ts', types], ['../service/src/wire.rs', rs]]) {
  const url = new URL(path, import.meta.url);
  if (process.argv.includes('--check')) {
    if (readFileSync(url, 'utf8').replaceAll('\r\n', '\n') !== body) throw Error('Out of date: ' + path);
  } else writeFileSync(url, body);
}

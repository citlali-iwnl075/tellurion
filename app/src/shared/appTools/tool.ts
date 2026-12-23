import { utf8ByteLength, validateLocalSkillInput, type LocalSkillDraft } from '../skills/localSkill';

export const APP_SERVER = 'tellurion_app';
export const BROKER_ENV = 'TELLURION_APP_BROKER';
export const TOKEN_ENV = 'TELLURION_APP_TOKEN';

/** Settings cards a partner may point the user to. It can never change a setting itself. */
export const SETTINGS_PAGES = ['skills', 'partners', 'dispatch', 'updates'] as const;
export type SettingsPage = (typeof SETTINGS_PAGES)[number];

/** S418 (#121): nothing here takes effect until the user acts on it. */
export type Proposal =
  | { kind: 'skill'; draft: LocalSkillDraft }
  | { kind: 'conversation'; title: string }
  | { kind: 'team'; team: { name: string; memberIds: string[] } }
  | { kind: 'settings'; page: SettingsPage; note: string };
export type PendingProposal = Proposal & { id: string; partnerId: string; channelId: string };

const id = { type: 'string', pattern: '^[A-Za-z0-9_-]{1,128}$' };
const text = (maxLength: number) => ({ type: 'string', minLength: 1, maxLength });
function tool(name: string, description: string, properties: Record<string, unknown>, required = Object.keys(properties)) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}

export const APP_TOOLS = [
  tool('cron_list', 'List schedules in this channel only. Use updatedAt when disabling a job.', {}),
  tool('cron_create', 'Create an enabled recurring message in this channel. Five-field cron in computer local time. In a team specify up to 12 active member IDs or [] for everyone. Omit recipientIds in private chats.', {
    name: text(80), expr: text(128), text: text(65536),
    recipientIds: { type: 'array', items: id, maxItems: 12, uniqueItems: true },
    onMissed: { type: 'string', enum: ['skip', 'run_once'] },
  }, ['name', 'expr', 'text']),
  tool('cron_disable', 'Disable one schedule in this channel using its current id and updatedAt from cron_list.', {
    id, updatedAt: { type: 'integer', minimum: 0 },
  }),
  tool('skill_draft', 'Propose an editable local skill for user review in the app. Only the user can save it. Use a lowercase ASCII slug (2–40 letters, digits or hyphens).', {
    name: text(40), description: text(300), content: text(131072),
  }),
  tool('conversation_draft', 'Suggest a separate empty conversation with you. Only the user can open it. No message is sent and no history is copied.', {
    title: text(80),
  }),
  tool('team_draft', 'Suggest a new team for separate work. The user reviews the name and members in the app and decides whether to create it. Give member IDs you already know, or [] to let the user choose.', {
    name: text(80), memberIds: { type: 'array', items: id, maxItems: 12, uniqueItems: true },
  }),
  tool('settings_suggest', 'Ask the user to change something in settings that you cannot change yourself. note says in one sentence what to change and why. The app shows it with a button that opens that page.', {
    page: { type: 'string', enum: SETTINGS_PAGES }, note: text(200),
  }),
  tool('office_create', 'Create a new file in the team project folder. Supply one filename ending in .docx, .xlsx or .pptx matching the outline kind. No paths. Never overwrites. Outline examples: {"kind":"docx","blocks":[{"type":"paragraph","text":"Hello"}]}, {"kind":"xlsx","sheets":[{"name":"Sheet1","rows":[["Name",1]]}]}, {"kind":"pptx","slides":[{"title":"Title","bullets":["Point"]}]}. Plain content only.', {
    filename: { ...text(101), description: 'Example: Report.docx' }, outline: { type: 'object', properties: {
      kind: { type: 'string', enum: ['docx','xlsx','pptx'] }, title: text(512),
      blocks: { type:'array', description:'Word: paragraph with text, heading with level 1–3 and text, bullets or numbers with string items, table with string rows.', items:{type:'object'} },
      sheets: { type:'array', description:'Excel: name, optional boolean header, rows of strings, numbers, booleans or null.', items:{type:'object'} },
      slides: { type:'array', description:'PowerPoint: title and optional array of up to 12 bullet strings in bullets.', items:{type:'object'} },
    }, required:['kind'], additionalProperties:false },
  }),
];

export type AppAction =
  | { name: 'office_create'; filename: string; outline: Record<string, unknown> }
  | { name: 'cron_list' }
  | { name: 'cron_create'; job: { name: string; expr: string; text: string; recipientIds?: string[]; onMissed: 'skip' | 'run_once' } }
  | { name: 'cron_disable'; id: string; updatedAt: number }
  | { name: 'skill_draft'; draft: LocalSkillDraft }
  | { name: 'conversation_draft'; title: string }
  | { name: 'team_draft'; team: { name: string; memberIds: string[] } }
  | { name: 'settings_suggest'; page: SettingsPage; note: string };

// eslint-disable-next-line no-control-regex
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/;
const label = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.trim() !== '' && [...v.trim()].length <= max && !HIDDEN.test(v);

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
export function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

// Parse again in main. No routing, path, run identity or service request ID comes from the model.
export function parseAction(name: unknown, args: unknown): AppAction | null {
  const tool = APP_TOOLS.find(t => t.name === name);
  if (!tool || !record(args) || Object.keys(args).some(k => !Object.hasOwn(tool.inputSchema.properties, k))) return null;
  if (name === 'office_create') {
    const { filename, outline } = args;
    if (!record(outline) || typeof filename !== 'string' || filename.length > 101) return null;
    const match = /^([\p{L}\p{N}_()（） -]{1,96})\.(docx|xlsx|pptx)$/iu.exec(filename);
    if (!match || match[2]!.toLowerCase() !== outline.kind || match[1]!.trim() !== match[1]
      || /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i.test(match[1]!)) return null;
    return { name, filename, outline };
  }
  if (name === 'cron_list') return { name };
  if (name === 'cron_disable') {
    const { id, updatedAt } = args;
    return validId(id) && typeof updatedAt === 'number' && Number.isSafeInteger(updatedAt) && updatedAt >= 0
      ? { name, id, updatedAt } : null;
  }
  if (name === 'skill_draft') {
    const checked = validateLocalSkillInput(args);
    return checked.ok && !checked.draft.content.includes('\0') ? { name, draft: checked.draft } : null;
  }
  if (name === 'conversation_draft') {
    return label(args.title, 80) ? { name, title: args.title.trim() } : null;
  }
  if (name === 'team_draft') {
    const { name: title, memberIds } = args;
    return label(title, 80) && Array.isArray(memberIds) && memberIds.length <= 12 && memberIds.every(validId)
      && new Set(memberIds).size === memberIds.length ? { name, team: { name: title.trim(), memberIds } } : null;
  }
  if (name === 'settings_suggest') {
    const { page, note } = args;
    return (SETTINGS_PAGES as readonly unknown[]).includes(page) && label(note, 200)
      ? { name, page: page as SettingsPage, note: note.trim() } : null;
  }
  if (name !== 'cron_create') return null;
  const { name: title, expr, text, recipientIds, onMissed = 'skip' } = args;
  if (typeof title !== 'string' || !title.trim() || [...title.trim()].length > 80 || /[\x00-\x1f\x7f]/.test(title)
    || typeof expr !== 'string' || !expr.trim() || expr.length > 128 || /[\x00-\x1f\x7f]/.test(expr)
    || typeof text !== 'string' || !text.trim() || text.includes('\0') || utf8ByteLength(text) > 65536
    || (onMissed !== 'skip' && onMissed !== 'run_once')) return null;
  if (recipientIds !== undefined && (!Array.isArray(recipientIds) || recipientIds.length > 12
    || !recipientIds.every(validId) || new Set(recipientIds).size !== recipientIds.length)) return null;
  return { name, job: { name: title.trim(), expr: expr.trim(), text, onMissed, ...(recipientIds ? { recipientIds } : {}) } };
}

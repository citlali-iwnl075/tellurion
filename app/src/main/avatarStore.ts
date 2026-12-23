// Optional AI娘 pictures for the partners, from the community repo shuaizenge/ai-girls.
// Nothing is bundled: pictures only exist after the user presses "download", and live in
// <userData>/partner-avatars/ together with the artist credits shown next to them.
// This module has no Electron imports so it can be tested with a fake fetch and cropper.

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const PARTNER_IDS = ['claude', 'codex', 'gemini', 'deepseek'] as const;
export type PartnerId = (typeof PARTNER_IDS)[number];
export type AvatarForm = 'chibi' | 'adult';
export type AvatarStyle = 'brand' | 'character';

export interface AvatarCredit {
  partnerId: PartnerId;
  form: AvatarForm;
  creators: string[];
  licence: string | null;
  workUrl: string;
}
export interface AvatarPrefs {
  style: AvatarStyle;
  form: AvatarForm;
}
export interface AvatarState {
  prefs: AvatarPrefs;
  credits: AvatarCredit[];
}
export interface DownloadResult {
  state: AvatarState;
  /** Partners that still have no picture after this run. */
  failed: PartnerId[];
}

export const REPO_URL = 'https://github.com/shuaizenge/ai-girls';
const RAW = 'https://raw.githubusercontent.com/shuaizenge/ai-girls/main/';
/** ai-girls calls the Codex character "gpt". */
const REPO_IDS: Record<PartnerId, string> = { claude: 'claude', codex: 'gpt', gemini: 'gemini', deepseek: 'deepseek' };

const MAX_PICTURE = 1024 * 1024; // previews are 20–60 KB
const MAX_CATALOG = 512 * 1024;
const TIMEOUT_MS = 20_000;
const JPEG = Buffer.from('ffd8ff', 'hex');
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

/** Centre of the face and crop width, as fractions of the picture. */
export const FACE: Record<AvatarForm, { x: number; y: number; side: number }> = {
  chibi: { x: 0.48, y: 0.2, side: 0.5 },
  adult: { x: 0.5, y: 0.13, side: 0.45 },
};

export type Cropper = (jpeg: Buffer, focus: { x: number; y: number; side: number }) => Buffer | null;
export type Fetcher = (url: string, init: { signal: AbortSignal }) => Promise<{
  ok: boolean;
  headers: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

interface Stored {
  prefs: Partial<AvatarPrefs>;
  items: AvatarCredit[];
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const isPartner = (v: unknown): v is PartnerId => typeof v === 'string' && (PARTNER_IDS as readonly string[]).includes(v);
const isForm = (v: unknown): v is AvatarForm => v === 'chibi' || v === 'adult';
const isHttps = (v: unknown): v is string => typeof v === 'string' && /^https:\/\/\S+$/.test(v) && v.length < 300;

function text(v: unknown, max = 80): string | null {
  if (typeof v !== 'string') return null;
  // eslint-disable-next-line no-control-regex -- control characters are what we strip
  const t = v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').trim();
  return t && [...t].length <= max ? t : null;
}
const texts = (v: unknown) => (Array.isArray(v) ? v.map((x) => text(x)).filter((x): x is string => x !== null) : []);

function cleanPrefs(raw: unknown): Partial<AvatarPrefs> {
  const r = obj(raw);
  const p: Partial<AvatarPrefs> = {};
  if (r.style === 'brand' || r.style === 'character') p.style = r.style;
  if (isForm(r.form)) p.form = r.form;
  return p;
}

function cleanItem(raw: unknown): AvatarCredit | null {
  const r = obj(raw);
  if (!isPartner(r.partnerId) || !isForm(r.form) || !isHttps(r.workUrl)) return null;
  return { partnerId: r.partnerId, form: r.form, creators: texts(r.creators), licence: text(r.licence, 40), workUrl: r.workUrl };
}

const pictureFile = (id: PartnerId, form: AvatarForm) => `${id}-${form}.jpg`;
const faceFile = (id: PartnerId, form: AvatarForm) => `${id}-${form}-face.png`;

export function createAvatarStore(opts: { dir: string; fetch: Fetcher; crop: Cropper }) {
  const { dir, fetch, crop } = opts;
  let inFlight: Promise<DownloadResult> | undefined;

  async function read(): Promise<Stored> {
    try {
      const data = obj(JSON.parse((await readFile(join(dir, 'state.json'), 'utf8')).replace(/^﻿/, '')));
      const items = Array.isArray(data.items) ? data.items.map(cleanItem).filter((x): x is AvatarCredit => x !== null) : [];
      return { prefs: cleanPrefs(data.prefs), items };
    } catch {
      return { prefs: {}, items: [] };
    }
  }

  async function write(s: Stored): Promise<void> {
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'state.json');
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(s, null, 2), 'utf8');
    await rename(tmp, file);
  }

  const toState = (s: Stored): AvatarState => ({
    prefs: { style: s.prefs.style ?? 'brand', form: s.prefs.form ?? 'chibi' },
    credits: s.items,
  });

  async function bytes(url: string, limit: number): Promise<Buffer | null> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(url, { signal: ctl.signal });
      if (!res.ok || Number(res.headers.get('content-length') ?? 0) > limit) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      return buf.length > 0 && buf.length <= limit ? buf : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Which preview to take for each partner and form, with its credits. */
  function pick(catalog: Record<string, unknown>) {
    const assets = Array.isArray(catalog.assets) ? catalog.assets.map(obj) : [];
    const sources = obj(catalog.sources);
    return PARTNER_IDS.flatMap((partnerId) =>
      (['chibi', 'adult'] as const).flatMap((form) => {
        const all = assets.filter((a) => a.character_id === REPO_IDS[partnerId] && a.form === form);
        const a = all.find((x) => x.asset_type === 'original_portrait') ?? all.find((x) => x.asset_type === 'video_frame_reference');
        if (!a || typeof a.preview !== 'string' || !/^previews\/[\w.-]+\.jpg$/.test(a.preview)) return [];
        const page = obj(sources[String(a.source_id)]).page_url;
        const credit: AvatarCredit = {
          partnerId,
          form,
          creators: texts(a.creators),
          licence: text(obj(a.license).identifier, 40),
          workUrl: isHttps(page) ? page : REPO_URL,
        };
        return [{ credit, url: RAW + a.preview }];
      }),
    );
  }

  async function save(c: AvatarCredit, jpeg: Buffer): Promise<boolean> {
    if (!jpeg.subarray(0, JPEG.length).equals(JPEG)) return false;
    const face = crop(jpeg, FACE[c.form]);
    if (!face || !face.subarray(0, PNG.length).equals(PNG)) return false;
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, pictureFile(c.partnerId, c.form)), jpeg);
    await writeFile(join(dir, faceFile(c.partnerId, c.form)), face);
    return true;
  }

  async function run(): Promise<DownloadResult> {
    const stored = await read();
    const catBytes = await bytes(RAW + 'catalog.json', MAX_CATALOG);
    let got: AvatarCredit[] = [];
    if (catBytes) {
      let catalog: Record<string, unknown> = {};
      try {
        catalog = obj(JSON.parse(catBytes.toString('utf8')));
      } catch {
        // unreadable catalog: nothing new this time
      }
      const results = await Promise.all(
        pick(catalog).map(async ({ credit, url }) => {
          const jpeg = await bytes(url, MAX_PICTURE);
          return jpeg && (await save(credit, jpeg)) ? credit : null;
        }),
      );
      got = results.filter((x): x is AvatarCredit => x !== null);
    }
    // Keep earlier pictures this run could not refresh (one file offline, say).
    const fresh = new Set(got.map((c) => `${c.partnerId}-${c.form}`));
    const items = [...got, ...stored.items.filter((c) => !fresh.has(`${c.partnerId}-${c.form}`))];
    // First successful download switches the avatars on; the user can switch back.
    const prefs = items.length > 0 && stored.prefs.style === undefined ? { ...stored.prefs, style: 'character' as const } : stored.prefs;
    const next = { prefs, items };
    await write(next);
    const have = new Set(items.map((c) => c.partnerId));
    return { state: toState(next), failed: PARTNER_IDS.filter((id) => !have.has(id)) };
  }

  async function readChecked(file: string, magic: Buffer): Promise<Buffer | null> {
    try {
      const b = await readFile(join(dir, file));
      return b.length <= MAX_PICTURE && b.subarray(0, magic.length).equals(magic) ? b : null;
    } catch {
      return null; // removed by hand: the brand mark is shown instead
    }
  }

  /** The stored item for this partner in the chosen form, else the other form. */
  function itemFor(s: Stored, id: PartnerId): AvatarCredit | undefined {
    const form = toState(s).prefs.form;
    return s.items.find((c) => c.partnerId === id && c.form === form) ?? s.items.find((c) => c.partnerId === id);
  }

  return {
    async state(): Promise<AvatarState> {
      return toState(await read());
    },

    async setPrefs(raw: unknown): Promise<AvatarState> {
      const s = await read();
      const next = { ...s, prefs: { ...s.prefs, ...cleanPrefs(raw) } };
      await write(next);
      return toState(next);
    },

    /** Concurrent presses share one run. */
    download(): Promise<DownloadResult> {
      inFlight ??= run().finally(() => {
        inFlight = undefined;
      });
      return inFlight;
    },

    /** Delete every picture and credit; the chosen form stays, style goes back to brand. */
    async remove(): Promise<AvatarState> {
      const s = await read();
      await Promise.all(
        PARTNER_IDS.flatMap((id) =>
          (['chibi', 'adult'] as const).flatMap((f) => [pictureFile(id, f), faceFile(id, f)].map((n) => rm(join(dir, n), { force: true }))),
        ),
      );
      const next: Stored = { prefs: { ...s.prefs, style: 'brand' }, items: [] };
      await write(next);
      return toState(next);
    },

    /** Round crops as data: URLs, only when the user chose character avatars. */
    async faces(): Promise<Partial<Record<PartnerId, string>>> {
      const s = await read();
      if (toState(s).prefs.style !== 'character') return {};
      const out: Partial<Record<PartnerId, string>> = {};
      for (const id of PARTNER_IDS) {
        const item = itemFor(s, id);
        const b = item && (await readChecked(faceFile(id, item.form), PNG));
        if (b) out[id] = `data:image/png;base64,${b.toString('base64')}`;
      }
      return out;
    },

    /** The whole picture as published (so the artist's signature stays visible) with its credit. */
    async full(raw: unknown): Promise<{ url: string; credit: AvatarCredit } | null> {
      if (!isPartner(raw)) return null;
      const s = await read();
      const item = itemFor(s, raw);
      const b = item && (await readChecked(pictureFile(raw, item.form), JPEG));
      return item && b ? { url: `data:image/jpeg;base64,${b.toString('base64')}`, credit: item } : null;
    },
  };
}

export type AvatarStore = ReturnType<typeof createAvatarStore>;

// Custom API partners (any OpenAI-compatible service becomes a new partner).
// The local service keeps the registry (protocol「自订 API 伙伴」); keys go to main separately and
// never come back. Here: a small store of the registered partners, mapped onto the app's Partner.

import { useMemo, useSyncExternalStore } from 'react';
import type { ApiBrand, Partner as WirePartner, PartnerList, PartnerAccess } from '../../../../../protocol/index';
import { EFFORT_ORDER } from '@/lib/effortLevels';
import { PARTNERS, type Effort, type Partner } from '@/mock/data';
import { onServiceEvent, serviceBridge, withRetry } from '@/lib/service';
import { providerBridge } from '@/lib/providers';
import { refreshGemini } from '@/lib/providerReady';

export interface BrandPreset {
  brand: ApiBrand;
  /** Shown under the partner's name, like "Claude Code" for Claude. */
  product: string;
  color: string;
  /** Prefilled, editable. Empty for「自己填」. */
  baseUrl: string;
  /** reasoning_effort levels the vendor accepts (empty: not sent, no slider). */
  efforts: Effort[];
  /** Common model IDs from the vendor's docs, offered as one-click picks (the only way for
   *  vendors without GET /models). */
  models: string[];
}

// From the vendors' docs, checked 12/17 (research/custom-api-providers.md;
// addresses and levels verified against the official pages). China-site addresses; the user can switch to the
// international one. Kimi K3 and GLM-5.3+ reject levels other than low / high / max.
export const BRAND_PRESETS: BrandPreset[] = [
  { brand: 'moonshot', product: 'Kimi', color: '#16191E', baseUrl: 'https://api.moonshot.cn/v1', efforts: ['low', 'high', 'max'], models: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3'] },
  { brand: 'dashscope', product: 'Qwen', color: '#615CED', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], models: ['qwen4-max', 'qwen3.7-plus', 'qwen3.8-flash'] },
  { brand: 'minimax', product: 'MiniMax', color: '#E2167E', baseUrl: 'https://api.minimax.cn/v1', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], models: ['MiniMax-M4', 'MiniMax-M4-Highspeed', 'MiniMax-M3.1-Flash'] },
  { brand: 'zhipu', product: 'GLM', color: '#3859FF', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', efforts: ['low', 'high', 'max'], models: ['glm-5.4', 'glm-5.3', 'glm-5.3-flash'] },
  { brand: 'openrouter', product: 'OpenRouter', color: '#6566F1', baseUrl: 'https://openrouter.ai/api/v1', efforts: ['low', 'medium', 'high', 'xhigh'], models: [] },
  { brand: 'custom', product: 'API', color: '#5B6170', baseUrl: '', efforts: ['low', 'medium', 'high'], models: [] },
];
export const presetOf = (brand: ApiBrand | undefined) => BRAND_PRESETS.find((p) => p.brand === brand) ?? BRAND_PRESETS[BRAND_PRESETS.length - 1]!;

export const isCustomPartnerId = (id: string) => id.startsWith('custom-');
const isCustom = (p: WirePartner) => isCustomPartnerId(p.id) && p.kind === 'api';

// S369/S371: CLI agents spoken to over ACP (protocol/acpAgents.mjs). The service only creates the
// partner row after the user adds it in Settings; brand look follows the matching API preset.
export const ACP_LOOK: Record<string, { product: string; provider: Partner['provider']; color: string }> = {
  qwen: { product: 'Qwen Code', provider: 'dashscope', color: '#615CED' },
  kimi: { product: 'Kimi Code', provider: 'moonshot', color: '#16191E' },
  copilot: { product: 'GitHub Copilot CLI', provider: 'custom', color: '#24292F' },
  cursor: { product: 'Cursor CLI', provider: 'custom', color: '#1E1E1E' },
  opencode: { product: 'OpenCode', provider: 'custom', color: '#3B3B3B' },
  'gemini-cli': { product: 'Gemini CLI', provider: 'google', color: '#2467CB' },
  'codebuddy': { product: 'CodeBuddy', provider: 'custom', color: '#1464CE' },
  'droid': { product: 'Droid', provider: 'custom', color: '#AC481B' },
  'goose': { product: 'Goose', provider: 'custom', color: '#3D514B' },
  'auggie': { product: 'Auggie', provider: 'custom', color: '#315ACE' },
  'qoder': { product: 'Qoder', provider: 'custom', color: '#187957' },
  'vibe': { product: 'Mistral Vibe', provider: 'custom', color: '#BA491D' },
  'kiro': { product: 'Kiro', provider: 'custom', color: '#6533A8' },
  'hermes': { product: 'Hermes', provider: 'custom', color: '#925A15' },
  'snow': { product: 'Snow CLI', provider: 'custom', color: '#24679D' },
  'aion-cli': { product: 'Aion CLI', provider: 'custom', color: '#5258B5' },
  'openclaw': { product: 'OpenClaw', provider: 'custom', color: '#BA363D' },
  'pi': { product: 'Pi', provider: 'custom', color: '#6149B3' },
  'autohand': { product: 'Autohand Code', provider: 'custom', color: '#0E6480' },
  'deepagents': { product: 'DeepAgents', provider: 'custom', color: '#245454' },
  'dimcode': { product: 'DimCode', provider: 'custom', color: '#374ABC' },
  'dirac': { product: 'Dirac', provider: 'custom', color: '#2D4666' },
  'glm-agent': { product: 'GLM Agent', provider: 'zhipu', color: '#3450B7' },
  'grok-build': { product: 'Grok Build', provider: 'custom', color: '#282829' },
  'kilo': { product: 'Kilo Code', provider: 'custom', color: '#806400' },
  'nova': { product: 'Nova', provider: 'custom', color: '#8B3980' },
  'sigit': { product: 'siGit Code', provider: 'custom', color: '#345EB2' },
  'amp': { product: 'Amp', provider: 'custom', color: '#AC3A16' },
  'cortex-code': { product: 'Cortex Code', provider: 'custom', color: '#1477A1' },
  'corust-agent': { product: 'Corust Agent', provider: 'custom', color: '#8C472B' },
  'devin': { product: 'Devin', provider: 'custom', color: '#216B97' },
  'harn': { product: 'Harn', provider: 'custom', color: '#1D665D' },
  'junie': { product: 'Junie', provider: 'custom', color: '#207450' },
  'poolside': { product: 'Poolside', provider: 'custom', color: '#3559CC' },
  'stakpak': { product: 'Stakpak', provider: 'custom', color: '#324A63' },
  'vtcode': { product: 'VT Code', provider: 'custom', color: '#514D98' },
  'mimo-code': { product: 'MiMo Code', provider: 'custom', color: '#BC4B05' },
  'omp': { product: 'omp', provider: 'custom', color: '#6D51AA' },
  'cline': { product: 'Cline', provider: 'custom', color: '#353D52' },
  'gitlab-duo': { product: 'GitLab Duo', provider: 'custom', color: '#AE3D1E' },
  'minimax-code': { product: 'MiniMax Code', provider: 'minimax', color: '#C52F48' },
  'kimchi': { product: 'Kimchi', provider: 'custom', color: '#AD3431' },
  'crow-cli': { product: 'Crow CLI', provider: 'custom', color: '#374557' },
  'fast-agent': { product: 'fast-agent', provider: 'custom', color: '#304D86' },
  'minion-code': { product: 'Minion Code', provider: 'custom', color: '#655092' },
};
export const isAcpPartnerId = (id: string) => Object.prototype.hasOwnProperty.call(ACP_LOOK, id);

export function toAcpPartner(w: WirePartner): Partner {
  const look = ACP_LOOK[w.id];
  const models = w.models?.length ? w.models : w.model ? [w.model] : [];
  return {
    id: w.id,
    nickname: w.name,
    product: look.product,
    provider: look.provider,
    connection: 'cli',
    device: '本机',
    model: w.model ?? models[0] ?? '',
    models,
    effort: 'medium',
    efforts: [],
    status: 'idle',
    // No live subscription reader for ACP agents (S369): usage stays unknown.
    quota: { kind: 'metered', usedPercent: null },
    color: look.color,
    initial: [...w.name.trim()][0] ?? '?',
  };
}

// ── Store ──

let catalog: PartnerList | null = null;
const listeners = new Set<() => void>();
let stop: (() => void) | null = null;
let loading = 0;

function publish(next: PartnerList | null) {
  catalog = next;
  listeners.forEach((fn) => fn());
}

export async function reloadCustomPartners(): Promise<void> {
  const b = serviceBridge();
  if (!b) return;
  const ticket = ++loading;
  const r = await withRetry(() => b.partners()).catch(() => null);
  // A newer read started meanwhile: let that one win.
  if (ticket !== loading || !r?.ok) return;
  publish(r.data);
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  if (listeners.size === 1) {
    const off = onServiceEvent((e) => {
      if (e === 'reset' || e.kind === 'partnersChanged' || e.kind === 'historyImported') void reloadCustomPartners();
    }, () => void reloadCustomPartners());
    const offStatus = serviceBridge()?.onStatus?.(s => {
      if (s.state === 'ready') void reloadCustomPartners();
    });
    stop = () => { off(); offStatus?.(); };
  }
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0) {
      stop?.();
      stop = null;
    }
  };
}

/** Tests: forget what was loaded. */
export function resetCustomPartners() {
  loading++;
  publish(null);
}

export function usePartnerCatalog() {
  return useSyncExternalStore(subscribe, () => catalog);
}

export function useCustomPartnerRecords(): WirePartner[] {
  const data = usePartnerCatalog();
  return useMemo(() => data?.items.filter(isCustom) ?? [], [data]);
}

/** Reuse a single request id and the snapshot the user saw, including after a lost reply. */
export async function setPartnerAccess(partnerId: string, state: PartnerAccess, expectedSeq: number) {
  const b = serviceBridge();
  if (!b?.setPartnerAccess) return { ok: false as const, code: 'OFFLINE', status: 0 };
  const change = { requestId: crypto.randomUUID(), partnerId, state, expectedSeq };
  const result = await withRetry(() => b.setPartnerAccess!(change)).catch(() => ({ ok: false as const, code: 'OFFLINE', status: 0 }));
  await reloadCustomPartners();
  if (result.ok && partnerId === 'gemini') {
    const bridge = providerBridge();
    if (bridge?.geminiCatalog) refreshGemini(bridge, null);
  }
  return result;
}

/** A registered partner as the rest of the app sees it (badge, cards, slider). */
export function toPartner(w: WirePartner): Partner {
  const preset = presetOf(w.brand);
  const models = w.models?.length ? w.models : w.model ? [w.model] : [];
  const efforts = (w.efforts ?? []).filter((e): e is Effort => (EFFORT_ORDER as readonly string[]).includes(e));
  return {
    id: w.id,
    nickname: w.name,
    product: preset.product,
    provider: preset.brand,
    connection: 'api',
    device: '本机',
    model: w.model ?? models[0] ?? '',
    models,
    effort: (efforts.includes(w.effort as Effort) ? (w.effort as Effort) : efforts[0]) ?? 'medium',
    efforts,
    status: 'idle',
    quota: { kind: 'metered', usedPercent: null },
    color: preset.color,
    initial: [...w.name.trim()][0] ?? '?',
  };
}

/** The default roster is for actions. Only history and management include inactive profiles. */
export function useAllPartners(includeInactive = false): Partner[] {
  const data = usePartnerCatalog();
  return useMemo(() => {
    // Avoid flashing removed cards on startup. Browser previews and older bridges
    // without a live catalog retain their legacy built-in defaults.
    if (!data) return window.tellurion?.isDesktop && serviceBridge()?.setPartnerAccess ? [] : PARTNERS;
    const inactive = data.inactive ?? [];
    const visible = includeInactive ? PARTNERS : PARTNERS.filter(p => !inactive.some(row => row.partner.id === p.id));
    const registered = includeInactive ? [...data.items, ...inactive.map(row => row.partner)] : data.items;
    return [...visible, ...registered.filter(p => isAcpPartnerId(p.id)).map(toAcpPartner), ...registered.filter(isCustom).map(toPartner)];
  }, [data, includeInactive]);
}

// ── Actions ──

export interface PartnerForm {
  name: string;
  brand: ApiBrand;
  baseUrl: string;
  models: string[];
  defaultModel: string;
  efforts: Effort[];
  /** New key, or null to keep the saved one (only allowed while the address stays the same). */
  apiKey: string | null;
}

/** status kept so callers can tell a busy partner (409) from other failures. */
export type Failure = { ok: false; code: string; status?: number };
export type SaveResult = { ok: true; id: string; keySaved: boolean } | Failure;

async function saveKey(id: string, baseUrl: string, key: string | null): Promise<boolean> {
  if (key === null) return true;
  const pb = providerBridge();
  if (!pb?.setPartnerKey) return false;
  const r = await pb.setPartnerKey(id, baseUrl, key);
  return r.ok;
}

export async function createCustomPartner(form: PartnerForm, requestId: string): Promise<SaveResult> {
  const b = serviceBridge();
  if (!b?.createPartner) return { ok: false, code: 'OFFLINE' };
  const r = await withRetry(() =>
    b.createPartner!({
      requestId,
      name: form.name.trim(),
      brand: form.brand,
      baseUrl: form.baseUrl,
      models: form.models,
      defaultModel: form.defaultModel,
      efforts: form.efforts,
      ...(form.efforts.length ? { defaultEffort: form.efforts.includes('high') ? 'high' : form.efforts[0]! } : {}),
    }),
  );
  if (!r.ok) return { ok: false, code: r.code, status: r.status };
  const keySaved = await saveKey(r.data.id, r.data.baseUrl ?? form.baseUrl, form.apiKey);
  return { ok: true, id: r.data.id, keySaved };
}

export async function updateCustomPartner(old: WirePartner, form: PartnerForm, requestId: string): Promise<SaveResult> {
  const b = serviceBridge();
  if (!b?.patchPartner) return { ok: false, code: 'OFFLINE' };
  const same = (a: unknown, c: unknown) => JSON.stringify(a) === JSON.stringify(c);
  const patch = {
    ...(form.name.trim() !== old.name ? { name: form.name.trim() } : {}),
    ...(form.brand !== old.brand ? { brand: form.brand } : {}),
    ...(form.baseUrl !== old.baseUrl ? { baseUrl: form.baseUrl } : {}),
    ...(!same(form.models, old.models) ? { models: form.models } : {}),
    ...(form.defaultModel !== old.model ? { defaultModel: form.defaultModel } : {}),
    ...(!same(form.efforts, old.efforts ?? []) ? { efforts: form.efforts } : {}),
  };
  let saved = old;
  if (Object.keys(patch).length) {
    const r = await withRetry(() => b.patchPartner!(old.id, { requestId, expectedRevision: old.revision ?? 1, ...patch }));
    if (!r.ok) return { ok: false, code: r.code, status: r.status };
    saved = r.data;
  }
  const keySaved = await saveKey(old.id, saved.baseUrl ?? form.baseUrl, form.apiKey);
  return { ok: true, id: old.id, keySaved };
}

export async function deleteCustomPartner(old: WirePartner, requestId: string): Promise<{ ok: true } | Failure> {
  const b = serviceBridge();
  if (!b?.deletePartner) return { ok: false, code: 'OFFLINE' };
  const r = await withRetry(() => b.deletePartner!(old.id, requestId, old.revision ?? 1));
  return r.ok ? { ok: true } : { ok: false, code: r.code, status: r.status };
}

// Independent, in-memory state for a single task's computer-control authorization (batch 7).
// desktopRun owns the grant. Only the trusted main process may call begin() after the user explicitly
// confirmed the task. Credentials never leave this process and are never persisted.
import type { DesktopControlSettings } from '../../../../protocol/index';
import { readIdentity, sameIdentity, type HelperIdentity } from './windowIdentity';
import { parseControlSettings } from '../../shared/control/settings';

/** The seven reserved reasons: 关闭、改范围、用户急停、接管、断开、过期、任务结束. */
export const CONTROL_REVOKE_REASONS = [
  'closed',
  'scope-changed',
  'emergency-stop',
  'takeover',
  'disconnected',
  'expired',
  'task-ended',
] as const;

export type ControlRevokeReason = (typeof CONTROL_REVOKE_REASONS)[number];

/** Cleanup callback: fired once per revoked authorization, after it is already invalid. */
export type ControlRevokeListener = (reason: ControlRevokeReason) => void;

export interface ControlSessionOptions {
  /** Injected millisecond clock (tests use a fake one; production passes Date.now). */
  now: () => number;
  onRevoke?: ControlRevokeListener;
}

/** Read-only credential for one approved task. Never persist it or pass it over IPC. */
export interface ControlGrant {
  readonly runId: string;
  readonly generation: number;
  readonly expiresAt: number;
  readonly scope: DesktopControlSettings['scope'];
  readonly allowed: readonly HelperIdentity[];
  readonly signal: AbortSignal;
}

export interface BeginControlInput {
  runId: string;
  settings: DesktopControlSettings;
  confirmed: boolean;
  allowed: readonly HelperIdentity[];
  expiresAt: number;
}

export interface ControlSession {
  /** One grant per active task, or null when anything is missing / not confirmed / busy / invalid. */
  begin(input: unknown): ControlGrant | null;
  /** Identity, generation, expiry, abort and optional hwnd+pid+stamp target match; never throws. */
  stillWanted(grant: ControlGrant | null | undefined, target?: HelperIdentity): boolean;
  /** Invalidate synchronously, clear the timer, then abort and call onRevoke (once). */
  revoke(reason: ControlRevokeReason): boolean;
  /** Revoke only when this exact credential is still the active one (late task callbacks). */
  revokeIfCurrent(grant: ControlGrant | null | undefined, reason: ControlRevokeReason): boolean;
}

const MAX_GRANT_MS = 180_000;
const MAX_ALLOWED = 1024;
const BEGIN_KEYS = ['runId', 'settings', 'confirmed', 'allowed', 'expiresAt'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readAllowed(raw: unknown): readonly HelperIdentity[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_ALLOWED) return null;
  const seen = new Map<string, HelperIdentity>();
  const allowed: HelperIdentity[] = [];
  for (const item of raw) {
    const identity = readIdentity(item);
    if (!identity) return null;
    const existing = seen.get(identity.hwnd);
    if (existing !== undefined) {
      if (!sameIdentity(existing, identity)) return null; // 同一窗口号对应不同进程或启动时间
      continue; // 完全相同的重复项：去重
    }
    seen.set(identity.hwnd, identity);
    allowed.push(identity);
  }
  return allowed.length === 0 ? null : Object.freeze(allowed);
}

function isRevokeReason(value: unknown): value is ControlRevokeReason {
  return typeof value === 'string' && (CONTROL_REVOKE_REASONS as readonly string[]).includes(value);
}

export function createControlSession(options: ControlSessionOptions): ControlSession {
  const now = options.now;
  const onRevoke = options.onRevoke;
  let generation = 0;
  let active: ControlGrant | null = null;
  let controller: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let revoking = false; // 同步清理（abort / onRevoke）未完成前不得重入 begin

  /** 统一安全读取时钟：非有限或抛错时返回 null，由调用方让授权失效。 */
  function safeNow(): number | null {
    let value: number;
    try {
      value = now();
    } catch {
      return null;
    }
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }

  function clearTimer(): void {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
  }

  /** Returns false when the clock is unusable or already expired (caller must revoke). */
  function armExpiry(grant: ControlGrant): boolean {
    clearTimer();
    const at = safeNow();
    if (at === null) return false;
    const remaining = grant.expiresAt - at;
    if (!Number.isFinite(remaining) || remaining <= 0) return false;
    let handle: ReturnType<typeof setTimeout>;
    try {
      handle = setTimeout(() => {
        // 老 timer 先核对凭据身份，再清 timer 引用：绝不能清掉下一任务的定时器。
        if (active !== grant) return;
        timer = null;
        const nowMs = safeNow();
        if (nowMs === null || nowMs >= grant.expiresAt) {
          revokeInternal('expired'); // 时钟坏或已到期：保守失效
          return;
        }
        if (!armExpiry(grant)) revokeInternal('expired');
      }, remaining);
    } catch {
      return false;
    }
    timer = handle;
    if (
      typeof handle === 'object' &&
      handle !== null &&
      typeof (handle as { unref?: () => void }).unref === 'function'
    ) {
      (handle as { unref: () => void }).unref();
    }
    return true;
  }

  function revokeInternal(reason: ControlRevokeReason): boolean {
    const grant = active;
    if (!grant) return false;
    // 1) 同步失效：先摘下活动凭据并清定时器，abort 监听与 onRevoke 里都已经是无效状态。
    active = null;
    clearTimer();
    const ctrl = controller;
    controller = null;
    // 2) 再 abort 并调用清理回调；清理期间 begin 会被重入保护拒绝。
    revoking = true;
    try {
      try {
        ctrl?.abort(reason);
      } catch {
        // ignore listener errors — the grant is already invalid
      }
      if (onRevoke) {
        try {
          onRevoke(reason);
        } catch {
          // ignore cleanup errors — the grant is already invalid
        }
      }
    } finally {
      revoking = false;
    }
    return true;
  }

  function begin(input: unknown): ControlGrant | null {
    if (revoking) return null; // 急停/清理尚未完成，不得立即重新授权
    const startedAt = safeNow();
    if (startedAt === null) {
      if (active) revokeInternal('expired'); // 时钟坏：不留有效授权
      return null;
    }
    // 已过期的活动授权视同已撤销，不阻挡下一任务。
    if (active && startedAt >= active.expiresAt) revokeInternal('expired');
    if (active) return null; // 同一时间只允许一个活动任务

    if (!isRecord(input)) return null;
    const keys = Object.keys(input);
    if (keys.length !== BEGIN_KEYS.length || !BEGIN_KEYS.every((key) => keys.includes(key))) return null;

    const runId = input.runId;
    if (typeof runId !== 'string' || runId.trim().length === 0) return null; // 拒绝空或纯空白 runId
    if (input.confirmed !== true) return null; // 必须是主进程在用户明确确认之后调用
    const settings = parseControlSettings(input.settings);
    if (!settings || !settings.enabled) return null;

    const expiresAt = input.expiresAt;
    if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return null;
    if (expiresAt <= startedAt || expiresAt - startedAt > MAX_GRANT_MS) return null;

    const allowed = readAllowed(input.allowed);
    if (!allowed) return null; // 明确的非空窗口集合
    if (settings.scope === 'window' && allowed.length !== 1) return null; // window 模式恰好一项

    generation += 1;
    const ctrl = new AbortController();
    const grant: ControlGrant = Object.freeze({
      runId,
      generation,
      expiresAt,
      scope: settings.scope,
      allowed,
      signal: ctrl.signal,
    });
    active = grant;
    controller = ctrl;
    // 建凭据与设 timer 之间时钟可能坏掉或已经过期：必须撤销，不能留下无定时器的有效凭据。
    if (!armExpiry(grant)) {
      revokeInternal('expired');
      return null;
    }
    const checkedAt = safeNow();
    if (checkedAt === null || checkedAt >= grant.expiresAt) {
      revokeInternal('expired');
      return null;
    }
    return grant;
  }

  function stillWanted(grant: ControlGrant | null | undefined, target?: HelperIdentity): boolean {
    if (!grant || active === null || grant !== active) return false; // 当前凭据对象身份
    if (grant.generation !== generation) return false; // 授权代次
    if (grant.signal.aborted) return false; // 未中止
    const at = safeNow();
    if (at === null || at >= grant.expiresAt) {
      revokeInternal('expired'); // 每次检查再判时间：过期、时钟非有限或抛错都失效
      return false;
    }
    if (target !== undefined) {
      if (!isRecord(target)) return false;
      const requested = readIdentity(target);
      if (!requested || !grant.allowed.some(item => sameIdentity(item, requested))) return false;
    }
    return true;
  }

  function revoke(reason: ControlRevokeReason): boolean {
    if (!isRevokeReason(reason)) return false;
    return revokeInternal(reason);
  }

  function revokeIfCurrent(
    grant: ControlGrant | null | undefined,
    reason: ControlRevokeReason,
  ): boolean {
    if (!isRevokeReason(reason)) return false;
    if (!grant || active === null || grant !== active) return false;
    if (grant.generation !== generation || grant.signal.aborted) return false;
    return revokeInternal(reason);
  }

  return { begin, stillWanted, revoke, revokeIfCurrent };
}

// S493: system resources in the title bar: free memory and disk at a glance, everything else on click.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '@/i18n';
import { host } from '@/lib/host';
import { SYSTEM_RESOURCES_IDLE_MS, SYSTEM_RESOURCES_POLL_MS, useSystemResources } from '@/lib/systemResources';
import type { ResourceAmount, SystemResourcesDetails } from '../../../shared/systemResources/types';

export const RESOURCE_WARN_PERCENT = 85;
export const DISK_WARN_GB = 10;
const DETAILS_MS = 10000;

const known = (value: number | null | undefined): value is number => typeof value === 'number' && Number.isFinite(value);
const size = (value: number | null | undefined) => (known(value) ? `${value.toFixed(1)} GB` : '—');
const used = (a: ResourceAmount) => ((a.totalGb - a.freeGb) / a.totalGb) * 100;

function Row({ id, name, value, percent, high }: { id: string; name: string; value: string; percent: number; high: boolean }) {
  return (
    <li data-resource={id} data-high={high}>
      <span>{name}</span>
      <b>{value}</b>
      <i aria-hidden="true"><i style={{ width: `${Math.min(100, Math.max(0, percent))}%` }} /></i>
    </li>
  );
}

function useDetails(open: boolean) {
  const [details, setDetails] = useState<SystemResourcesDetails | null>(null);
  useEffect(() => {
    const bridge = host()?.systemResources;
    if (!open || !bridge?.details) {
      setDetails(null);
      return;
    }
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const next = async () => {
      if (document.visibilityState !== 'hidden') {
        const result = await bridge.details!().catch(() => null);
        if (!alive) return;
        setDetails(result?.ok ? result.data : null);
      }
      timer = setTimeout(() => void next(), DETAILS_MS);
    };
    void next();
    return () => { alive = false; clearTimeout(timer); };
  }, [open]);
  return details;
}

export function ResourcePill() {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const { available, snapshot } = useSystemResources(open ? SYSTEM_RESOURCES_POLL_MS : SYSTEM_RESOURCES_IDLE_MS);
  const details = useDetails(open);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState({ top: 0, right: 0 });

  useLayoutEffect(() => {
    if (!open) return;
    const move = () => {
      const box = button.current?.getBoundingClientRect();
      if (box) setPlace({ top: box.bottom + 8, right: Math.max(8, document.documentElement.clientWidth - box.right) });
    };
    move();
    panel.current?.focus();
    const outside = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!panel.current?.contains(target) && !button.current?.contains(target)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setOpen(false);
      button.current?.focus();
    };
    window.addEventListener('resize', move);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', key, true);
    return () => {
      window.removeEventListener('resize', move);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', key, true);
    };
  }, [open]);

  if (!available) return null;
  const memory = snapshot?.memoryPercent;
  const disk = snapshot?.diskFreeGb;
  const tight = (known(memory) && memory > RESOURCE_WARN_PERCENT) || (known(disk) && disk < DISK_WARN_GB);
  const state = snapshot ? (tight ? 'tight' : 'ok') : 'unknown';
  const amount = (a: ResourceAmount) =>
    t('team.resources.amount', { free: a.freeGb.toFixed(1), total: a.totalGb.toFixed(1) });
  const percents = [
    ...(details?.memory ? [] : [['memory', t('team.resources.memory'), memory] as const]),
    ['cpu', t('team.resources.cpu'), snapshot?.cpuPercent] as const,
    ['gpu', t('team.resources.gpu'), snapshot?.gpuPercent] as const,
    ['vram', t('team.resources.vram'), snapshot?.vramPercent] as const,
  ];
  const top = details?.processes ?? [];

  return (
    <>
      <button ref={button} type="button" className="res-pill" data-testid="resource-pill" data-state={state}
        aria-haspopup="dialog" aria-expanded={open} title={t('team.resources.title')} onClick={() => setOpen(!open)}>
        <span className="res-dot" aria-hidden="true" />
        <span>{t('team.resources.memory')} <b>{size(snapshot?.memoryFreeGb)}</b></span>
        <span className="res-pill-disk">{host()?.platform === 'darwin' ? t('team.resources.homeDisk') : t('team.resources.diskShort')} <b>{size(disk)}</b></span>
        <span className="res-pill-free">{t('team.resources.free')}</span>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
      </button>
      {open && createPortal(
        <div ref={panel} className="res-panel" role="dialog" aria-label={t('team.resources.title')} tabIndex={-1} style={place}>
          <header>
            <h2>{t('team.resources.title')}</h2>
            {state !== 'unknown' && <span data-state={state}>{t(tight ? 'team.resources.tight' : 'team.resources.ok')}</span>}
          </header>
          <ul>
            {details?.memory && <Row id="memory" name={t('team.resources.memory')} value={amount(details.memory)}
              percent={used(details.memory)} high={used(details.memory) > RESOURCE_WARN_PERCENT} />}
            {details?.commit && <Row id="commit" name={t('team.resources.commit')} value={amount(details.commit)}
              percent={used(details.commit)} high={used(details.commit) > RESOURCE_WARN_PERCENT} />}
            {percents.map(([id, name, value]) => known(value) && <Row key={id} id={id} name={name}
              value={`${Math.round(value)}%`} percent={value} high={value > RESOURCE_WARN_PERCENT} />)}
            {details?.disks.map((d) => <Row key={d.name} id={d.name} name={d.name} value={amount(d)}
              percent={used(d)} high={d.freeGb < DISK_WARN_GB} />)}
          </ul>
          {top.length > 0 && <section>
            <h3>{t('team.resources.top')}</h3>
            <ol>{top.map((p) => <li key={p.name}>
              <bdi title={p.name}>{p.name}</bdi>
              <i aria-hidden="true"><i style={{ width: `${top[0]!.gb > 0 ? (p.gb / top[0]!.gb) * 100 : 0}%` }} /></i>
              <b>{size(p.gb)}</b>
            </li>)}</ol>
          </section>}
        </div>, document.body)}
    </>
  );
}

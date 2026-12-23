// S482 (#15): the draft box above the composer, and the part that sends it once partners are idle.
import { useEffect, useMemo, useState } from 'react';
import { useDispatchBlocked } from '@/components/DispatchSettings';
import { useI18n } from '@/i18n';
import {
  changeHeld, editHeld, keepFiles, moveHeld, removeHeld, sendHeldNow, sendWhenIdle, useDraftBox, useHeldChannels, type Held, type MergeWords,
} from '@/lib/draftBox';
import { host } from '@/lib/host';
import { linkPhoneDrafts } from '@/lib/phoneDrafts';
import { serviceBridge, useTeamActivities } from '@/lib/service';

const KEEP_MS = 10 * 60 * 1000;
/** Waits between looks while an answer stays unclear; the last one repeats. */
const AGAIN_MS = [2_000, 5_000, 15_000, 30_000, 60_000];

function useMergeWords(): MergeWords {
  const { t } = useI18n();
  return useMemo(() => ({
    intro: (count) => t('box.intro', { count }),
    quote: (author, text) => t('box.quote', { author, text }),
  }), [t]);
}

/** Lives beside the screens, so drafts go out whichever screen is open. */
export function DraftBoxRunner() {
  const channels = useHeldChannels();
  const words = useMergeWords();
  useEffect(() => {
    const phone = host()?.draftBox;
    return phone ? linkPhoneDrafts(phone, words) : undefined;
  }, [words]);
  return <>{channels.map((id) => <ChannelRunner key={id} channelId={id} />)}</>;
}

function ChannelRunner({ channelId }: { channelId: string }) {
  const box = useDraftBox(channelId);
  const activities = useTeamActivities(channelId);
  const blocked = useDispatchBlocked();
  const words = useMergeWords();
  useEffect(() => {
    const bridge = serviceBridge();
    if (!bridge || blocked) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const look = async (n: number) => {
      const again = await sendWhenIdle(bridge, channelId, words);
      if (again && !stopped) timer = setTimeout(() => void look(n + 1), AGAIN_MS[Math.min(n, AGAIN_MS.length - 1)]);
    };
    void look(0);
    return () => { stopped = true; clearTimeout(timer); };
  }, [box, activities, blocked, channelId, words]);
  const files = box.items.flatMap((i) => i.files.map((f) => f.token)).join(' ');
  useEffect(() => {
    if (!files) return;
    const keep = () => { for (const token of files.split(' ')) void keepFiles([token]); };
    keep();
    const timer = setInterval(keep, KEEP_MS);
    return () => clearInterval(timer);
  }, [files]);
  return null;
}

/** `only`: a partner's own column shows the drafts that partner is among the recipients of. */
export function DraftBox({ channelId, nameOf, everyone, only }: { channelId: string; nameOf: (id: string) => string; everyone: number; only?: string }) {
  const { t } = useI18n();
  const { items: all, out, parked } = useDraftBox(channelId);
  const items = only ? all.filter((i) => i.to.includes(only)) : all;
  const blocked = useDispatchBlocked();
  const words = useMergeWords();
  const [open, setOpen] = useState(true);
  const [edit, setEdit] = useState<{ id: string; text: string } | null>(null);
  const [dragged, setDragged] = useState<string | null>(null);
  // Leaving the team while a draft is open: it may go out again.
  useEffect(() => () => { if (edit) editHeld(channelId, edit.id, false); }, [channelId, edit?.id]);
  if (!items.length) return null;
  const now = (ids: string[]) => {
    const bridge = serviceBridge();
    if (bridge && !blocked) void sendHeldNow(bridge, channelId, ids, words);
  };
  const toWhom = (i: Held) => (i.to.length >= everyone ? t('home.everyone') : i.to.map(nameOf).join('、'));
  return (
    <section className="draft-box" aria-label={t('box.title')}>
      <header>
        <button type="button" className="draft-box-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6" /></svg>
          {t('box.title')} <b>{items.length}</b>
        </button>
        <span className="draft-box-hint">{t('box.hint')}</span>
        <button type="button" className="btn ghost sm" disabled={blocked || !!edit} onClick={() => now(items.map((i) => i.id))}>{t('box.sendAll')}</button>
      </header>
      {open ? (
        <ol>
          {items.map((item, index) => {
            const going = !!out?.ids.includes(item.id);
            const group = parked?.find((o) => o.ids.includes(item.id))?.ids.length ?? 0;
            const waits = group > 0; // not arrived; its wording is fixed
            const editingThis = edit?.id === item.id;
            const close = () => setEdit(null);
            return (
              <li
                key={item.id}
                data-dragged={dragged === item.id ? '' : undefined}
                onDragOver={(e) => {
                  if (!dragged) return;
                  e.preventDefault();
                  if (dragged !== item.id) moveHeld(channelId, dragged, all.indexOf(item));
                }}
                onDrop={(e) => { if (dragged) e.preventDefault(); }}
              >
                <button
                  type="button"
                  className="draft-box-grip"
                  aria-label={t('box.move')}
                  title={t('box.move')}
                  draggable={!out}
                  onDragStart={(e) => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', ''); setDragged(item.id); }}
                  onDragEnd={() => setDragged(null)}
                  onKeyDown={(e) => {
                    const step = e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0;
                    if (!step) return;
                    e.preventDefault();
                    const next = items[index + step];
                    if (next) moveHeld(channelId, item.id, all.indexOf(next));
                  }}
                >
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01" /></svg>
                </button>
                <div className="draft-box-body">
                  {editingThis ? (
                    <textarea
                      autoFocus
                      rows={3}
                      value={edit.text}
                      aria-label={t('box.edit')}
                      onChange={(e) => setEdit({ id: item.id, text: e.target.value })}
                      onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }}
                    />
                  ) : <p>{item.text}</p>}
                  <small>
                    <span>{toWhom(item)}</span>
                    {item.quote ? <span>{t('box.withQuote', { author: item.quote.authorName })}</span> : null}
                    {item.files.length ? <span>{t('box.withFiles', { count: item.files.length })}</span> : null}
                    {going ? <span role="status">{t('box.sending')}</span> : waits ? <span role="status">{t('box.waits')}</span> : item.problem ? <span className="draft-box-problem" role="alert">{t(`box.${item.problem}`)}</span> : null}
                  </small>
                </div>
                <div className="draft-box-actions">
                  {editingThis ? (
                    <>
                      <button type="button" className="btn ghost sm" onClick={close}>{t('box.cancel')}</button>
                      <button type="button" className="btn sm" disabled={!edit.text.trim() && !item.files.length} onClick={() => { changeHeld(channelId, item.id, edit.text); close(); }}>{t('box.save')}</button>
                    </>
                  ) : (
                    <>
                      <button type="button" className="btn ghost sm" disabled={going || blocked} onClick={() => now([item.id])}>{group > 1 ? t('box.sendGroup', { count: group }) : t('box.sendNow')}</button>
                      <button type="button" className="btn ghost sm" disabled={going || waits} onClick={() => { editHeld(channelId, item.id, true); setEdit({ id: item.id, text: item.text }); }}>{t('box.edit')}</button>
                      <button type="button" className="btn ghost sm" disabled={going || waits} onClick={() => removeHeld(channelId, item.id)}>{t('box.remove')}</button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      ) : null}
    </section>
  );
}

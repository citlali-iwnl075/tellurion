import { useEffect, useRef, useState } from 'react';
import { useI18n } from '@/i18n';

/** Where a card may go among its siblings. undefined = no move that way; null = to the end. */
export function siblingMoves<T extends { id: string }>(siblings: readonly T[], id: string, moreBelow: boolean) {
  const at = siblings.findIndex((s) => s.id === id);
  const up = at > 0 ? siblings[at - 1]!.id : undefined;
  let down: string | null | undefined;
  if (at >= 0 && at < siblings.length - 1) {
    const after = siblings[at + 2]?.id;
    // With unread pages below, "to the end" would jump past cards the user cannot see.
    down = after ?? (moreBelow ? undefined : null);
  }
  return { up, down };
}

/** S436 (#167): the user's own reorder and delete controls. Partners still have to propose changes. */
export function BoardCardActions({ title, version, hasChildren, disabled, up, down, onMove, onDelete }: {
  title: string;
  /** Changes whenever the card does; a confirmation only counts for the version it was asked about. */
  version: number;
  hasChildren: boolean;
  disabled: boolean;
  up?: string;
  down?: string | null;
  onMove?: (beforeId: string | null) => void;
  onDelete?: (version: number) => Promise<boolean>;
}) {
  const { t } = useI18n();
  const [asked, setAsked] = useState<{ title: string; version: number } | null>(null);
  const asking = asked !== null;
  const opener = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (asking) cancel.current?.focus(); }, [asking]);
  const close = () => { setAsked(null); requestAnimationFrame(() => opener.current?.focus()); };
  const arrow = (d: string) => (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>
  );
  if (asked) {
    const changed = asked.version !== version;
    const question = changed ? t('team.board.deleteChanged', { title }) : t('team.board.deleteAsk', { title: asked.title });
    return (
      <div className="board-confirm" role="group" aria-label={question}
        onKeyDown={(e) => { if (e.key === 'Escape' && !disabled) { e.stopPropagation(); close(); } }}>
        <p role={changed ? 'alert' : undefined}>{question}{changed ? null : <span>{t(hasChildren ? 'team.board.deleteKeepsChildren' : 'team.board.deleteKeeps')}</span>}</p>
        <div className="board-form-row">
          {changed ? (
            <button key="again" type="button" className="btn sm" disabled={disabled}
              onClick={() => { setAsked({ title, version }); cancel.current?.focus(); }}>{t('team.board.deleteAgain')}</button>
          ) : (
            // detail > 1: the second half of a double click must not confirm what just appeared.
            <button key="delete" type="button" className="btn danger sm" disabled={disabled}
              onClick={(e) => { if (e.detail < 2) void onDelete?.(asked.version).then((ok) => { if (!ok) close(); }); }}>{t('team.board.delete')}</button>
          )}
          <button type="button" className="btn ghost sm" ref={cancel} disabled={disabled} onClick={close}>{t('common.cancel')}</button>
        </div>
      </div>
    );
  }
  return (
    <span className="board-actions">
      {onMove ? (
        <>
          <button type="button" className="board-icon" title={t('team.board.moveUp')} aria-label={t('team.board.moveUpFor', { title })}
            disabled={disabled || up === undefined} onClick={() => up !== undefined && onMove(up)}>{arrow('M12 19V5M6 11l6-6 6 6')}</button>
          <button type="button" className="board-icon" title={t('team.board.moveDown')} aria-label={t('team.board.moveDownFor', { title })}
            disabled={disabled || down === undefined} onClick={() => down !== undefined && onMove(down)}>{arrow('M12 5v14M6 13l6 6 6-6')}</button>
        </>
      ) : null}
      {onDelete ? (
        <button type="button" className="board-icon board-del" ref={opener} title={t('team.board.delete')} aria-label={t('team.board.deleteFor', { title })}
          disabled={disabled} onClick={() => setAsked({ title, version })}>{arrow('M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5')}</button>
      ) : null}
    </span>
  );
}

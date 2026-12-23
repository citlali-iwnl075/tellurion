import { createContext, useContext, useId } from 'react';
import { PhoneFace, type Face } from './PhoneFace';

export type PillInfo = { face: Face; busy?: boolean; status?: string; hint?: string };
/** Set inside a team: where the row of partners sits, and what is known about each one. */
export const PillSlot = createContext<{ slot: HTMLElement | null; info: Map<string, PillInfo> } | null>(null);

export function MemberPill({ id, name, info, pressed, disabled, onToggle }: {
  id: string; name: string; info?: PillInfo; pressed?: boolean; disabled?: boolean; onToggle?: () => void;
}) {
  const detail = useId();
  const body = <>
    <PhoneFace face={info ? { ...info.face, name } : { name }} busy={info?.busy} />
    <span className="pt-pill-text">
      <bdi>{name}</bdi>
      {(info?.status || info?.hint) && <small id={detail}>
        {info.status && <span className={info.busy ? 'pt-busy' : undefined}>{info.status}</span>}
        {info.hint && <span>{info.hint}</span>}
      </small>}
    </span>
  </>;
  return onToggle
    ? <button type="button" className="phone-compose-chip pt-member" data-member={id} aria-label={name}
        aria-describedby={info?.status || info?.hint ? detail : undefined} aria-pressed={pressed} disabled={disabled} onClick={onToggle}>{body}</button>
    : <div className="pt-member" data-member={id}>{body}</div>;
}

/** The writer's face. A computer that does not say who wrote a line only sends a name: use it when it is unique in the team. */
export function AuthorFace({ name, by, mark }: { name: string; by?: string; mark?: Face['mark'] }) {
  const info = useContext(PillSlot)?.info;
  const known = by === undefined ? undefined : info?.get(by);
  if (known) return <PhoneFace face={known.face} />;
  if (mark) return <PhoneFace face={{ name, mark }} />;
  const same = info ? [...info.values()].filter(i => i.face.name === name) : [];
  return <PhoneFace face={same.length === 1 ? same[0]!.face : { name }} />;
}

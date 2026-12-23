import { createContext, useContext, useEffect, useState } from 'react';
import { BrandLogo } from '@/components/BrandLogo';
import type { Progress, TeamDisplay } from '../../../shared/phone/wire';

export type Face = { name: string; mark?: TeamDisplay['mark']; avatar?: string };

/** Reads one partner picture over the paired link. Null while this phone has no such right. */
export const FaceSource = createContext<((avatar: string) => Promise<string>) | null>(null);

/** The partner's own picture; until it arrives (or without one), the brand mark or the first letter. */
export function PhoneFace({ face, busy }: { face: Face; busy?: boolean }) {
  const read = useContext(FaceSource);
  const [image, setImage] = useState<{ avatar: string; url: string } | null>(null);
  const { avatar } = face;
  useEffect(() => {
    if (!read || !avatar) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The right to read a picture arrives with each poll, so a miss is worth asking for again.
    const ask = (left: number) => read(avatar).then((url) => { if (live && url) setImage({ avatar, url }); }, () => {
      if (live && left > 0) timer = setTimeout(() => void ask(left - 1), 4000);
    });
    void ask(3);
    return () => { live = false; clearTimeout(timer); };
  }, [read, avatar]);
  return (
    <span className="pt-avatar" data-busy={busy || undefined} aria-hidden="true">
      {image && image.avatar === avatar ? <img src={image.url} alt="" draggable={false} />
        : face.mark ? <BrandLogo provider={face.mark} /> : Array.from(face.name)[0]}
    </span>
  );
}

/** Up to two faces standing for a team; its first letter when nothing is known about its people. */
export function TeamFaces({ team, name }: { team: Progress['teams'][number]; name: string }) {
  const people = team.room?.members ?? team.chat?.members ?? [];
  const names = new Map(people.map(p => [p.id, p.name]));
  const faces = (team.faces?.map(f => ({ ...f, name: names.get(f.id) ?? name })) ?? people).slice(0, 2);
  return <span className="pt-faces" data-count={faces.length}>
    {faces.length ? faces.map(face => <PhoneFace key={face.id} face={face} />) : <PhoneFace face={{ name }} />}
  </span>;
}

import type { PartnerMood } from '@/lib/mood';

/** #49 F5 的 MoodGlyph：打瞌睡两颗往上飘的 z（z1 小的在前、z2 大的在后）；流汗一滴蓝汗珠。 */
export function PartnerMoodGlyph({ mood, label }: { mood: PartnerMood; label: string }) {
  if (mood === 'sleeping')
    return (
      <span className="mood-glyph mood-sleeping" role="img" aria-label={label} title={label}>
        <span className="mood-z mood-z1" aria-hidden="true">
          z
        </span>
        <span className="mood-z mood-z2" aria-hidden="true">
          z
        </span>
      </span>
    );
  return (
    <span className="mood-glyph mood-tired" role="img" aria-label={label} title={label}>
      <svg className="mood-drop" aria-hidden="true" viewBox="0 0 14 14">
        <path d="M7 1.6C7 1.6 2.4 7.1 2.4 9.4a4.6 4.6 0 0 0 9.2 0C11.6 7.1 7 1.6 7 1.6Z" />
      </svg>
    </span>
  );
}

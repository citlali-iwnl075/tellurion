/** Tellurion mark: the user is the earth at the centre, partners are planets on two orbits. */
export function BrandMark({ size = 26 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <rect width="64" height="64" rx="15" fill="var(--bm-tile, #FAF9F6)" stroke="var(--bm-border, rgba(20,20,22,0.12))" strokeWidth="1.5" />
      <g transform="translate(8,8) scale(0.75)">
        <ellipse cx="32" cy="32" rx="25" ry="10.5" transform="rotate(-30 32 32)" stroke="var(--bm-ink, #141416)" strokeWidth="4" />
        <ellipse cx="32" cy="32" rx="24" ry="9" transform="rotate(38 32 32)" stroke="var(--bm-ink, #141416)" strokeWidth="3" opacity="0.8" />
        <circle cx="32" cy="32" r="10.5" fill="var(--bm-ink, #141416)" />
        <path d="M22 32 Q32 36 42 32" stroke="var(--bm-tile, #FAF9F6)" strokeWidth="2.4" strokeLinecap="round" />
        <path d="M32 22 Q37 32 32 42" stroke="var(--bm-tile, #FAF9F6)" strokeWidth="2.4" strokeLinecap="round" />
        <circle cx="53" cy="20" r="4.5" fill="#D97757" />
        <circle cx="11" cy="44" r="3.8" fill="#0B8CA0" />
        <circle cx="15" cy="16" r="3.6" fill="#5856D6" />
        <circle cx="49" cy="48" r="3.2" fill="#3651D4" />
      </g>
    </svg>
  );
}

/** Larger hero orbit for the home screen. Planet colours follow the partners passed in. */
export function SolarOrbit({ colors, width = 120 }: { colors: string[]; width?: number }) {
  const spots: Array<[number, number, number]> = [
    [186, 54, 9.5],
    [28, 100, 9],
    [46, 40, 8.5],
    [164, 112, 8],
    [120, 140, 7],
    [90, 14, 7],
  ];
  return (
    <svg width={width} height={(width * 156) / 210} viewBox="0 0 210 156" fill="none" aria-hidden="true">
      <ellipse cx="105" cy="78" rx="92" ry="42" transform="rotate(-14 105 78)" stroke="var(--brand)" strokeOpacity="0.22" strokeWidth="1.5" strokeDasharray="4 4" />
      <ellipse cx="105" cy="78" rx="68" ry="30" transform="rotate(18 105 78)" stroke="var(--text-3)" strokeOpacity="0.25" strokeWidth="1.5" />
      <circle cx="105" cy="78" r="24" fill="var(--brand-soft)" stroke="var(--brand)" strokeWidth="2" />
      <circle cx="105" cy="78" r="15" fill="var(--brand)" />
      <path d="M91 78 Q105 84 119 78" stroke="#FAF9F6" strokeWidth="1.8" strokeLinecap="round" />
      <path d="M105 64 Q112 78 105 92" stroke="#FAF9F6" strokeWidth="1.8" strokeLinecap="round" />
      {colors.slice(0, spots.length).map((color, i) => {
        const [cx, cy, r] = spots[i]!;
        return <circle key={i} cx={cx} cy={cy} r={r} fill={color} stroke="var(--bg-surface)" strokeWidth="2.5" />;
      })}
    </svg>
  );
}

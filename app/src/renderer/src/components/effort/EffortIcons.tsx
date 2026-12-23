/**
 * Brand artwork for the thinking-level slider: the official Claude / Gemini
 * marks (from the lobe-icons set, MIT; listed in THIRD_PARTY_NOTICES) and the knob
 * glyphs shown on each brand's top level. These are illustrations rather than
 * UI icons, so they are inline SVG instead of icon-park glyphs.
 */

import React, { useId } from 'react';
import type { EffortBrand } from './effortBrands';

type SvgProps = { className?: string; size?: number };

export const CLAUDE_LOGO_PATH =
  'M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z';

export const GEMINI_LOGO_PATH =
  'M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z';

export const ClaudeLogo: React.FC<SvgProps> = ({ className, size = 20 }) => (
  <svg className={className} width={size} height={size} viewBox='0 0 24 24' aria-hidden='true'>
    <path fill='#D97757' d={CLAUDE_LOGO_PATH} />
  </svg>
);

export const GeminiLogo: React.FC<SvgProps> = ({ className, size = 20 }) => {
  // Gradient ids must be unique per instance: several sliders can be mounted at once.
  const id = useId().replace(/:/g, '');
  return (
    <svg className={className} width={size} height={size} viewBox='0 0 24 24' aria-hidden='true'>
      <path d={GEMINI_LOGO_PATH} fill='#3186FF' />
      <path d={GEMINI_LOGO_PATH} fill={`url(#${id}-0)`} />
      <path d={GEMINI_LOGO_PATH} fill={`url(#${id}-1)`} />
      <path d={GEMINI_LOGO_PATH} fill={`url(#${id}-2)`} />
      <defs>
        <linearGradient gradientUnits='userSpaceOnUse' id={`${id}-0`} x1='7' x2='11' y1='15.5' y2='12'>
          <stop stopColor='#08B962' />
          <stop offset='1' stopColor='#08B962' stopOpacity='0' />
        </linearGradient>
        <linearGradient gradientUnits='userSpaceOnUse' id={`${id}-1`} x1='8' x2='11.5' y1='5.5' y2='11'>
          <stop stopColor='#F94543' />
          <stop offset='1' stopColor='#F94543' stopOpacity='0' />
        </linearGradient>
        <linearGradient gradientUnits='userSpaceOnUse' id={`${id}-2`} x1='3.5' x2='17.5' y1='13.5' y2='12'>
          <stop stopColor='#FABC12' />
          <stop offset='.46' stopColor='#FABC12' stopOpacity='0' />
        </linearGradient>
      </defs>
    </svg>
  );
};

/** GPT top level: infinity loop. */
const InfinityGlyph: React.FC<SvgProps> = ({ className }) => (
  <svg
    className={className}
    width='22'
    height='14'
    viewBox='0 0 24 14'
    fill='none'
    stroke='currentColor'
    strokeWidth='1.95'
    aria-hidden='true'
  >
    <path d='M12 7C9.5 4 8 2.7 5.9 2.7a4.3 4.3 0 0 0 0 8.6C10.3 11.3 13.7 2.7 18.1 2.7a4.3 4.3 0 0 1 0 8.6C16 11.3 14.5 10 12 7Z' />
  </svg>
);

/** Claude top level: radiating spark (spins slowly). */
const SparkGlyph: React.FC<SvgProps> = ({ className }) => (
  <svg className={className} width='20' height='20' viewBox='0 0 24 24' aria-hidden='true'>
    <g stroke='currentColor' strokeWidth='2.2' strokeLinecap='round'>
      <path d='M12 3.5v5.2M12 15.3v5.2M3.5 12h5.2M15.3 12h5.2M6 6l3.6 3.6M14.4 14.4L18 18M18 6l-3.6 3.6M9.6 14.4L6 18' />
    </g>
    <circle cx='12' cy='12' r='1.6' fill='currentColor' />
  </svg>
);

/** Gemini top level: neon four-point star (pulses). */
const NeonStarGlyph: React.FC<SvgProps> = ({ className }) => {
  const id = useId().replace(/:/g, '');
  return (
    <svg className={className} width='20' height='20' viewBox='0 0 24 24' fill='none' aria-hidden='true'>
      <defs>
        <linearGradient id={id} x1='2' y1='2' x2='22' y2='22' gradientUnits='userSpaceOnUse'>
          <stop offset='0%' stopColor='#38bdf8' />
          <stop offset='50%' stopColor='#a855f7' />
          <stop offset='100%' stopColor='#f43f5e' />
        </linearGradient>
      </defs>
      <path
        d='M12 1.8C12.95 7.8 16.2 11.05 22.2 12C16.2 12.95 12.95 16.2 12 22.2C11.05 16.2 7.8 12.95 1.8 12C7.8 11.05 11.05 7.8 12 1.8Z'
        fill={`url(#${id})`}
      />
    </svg>
  );
};

/** Glyph that appears inside the knob on the brand's top level. */
export const EffortKnobGlyph: React.FC<SvgProps & { brand: EffortBrand }> = ({ brand, className }) => {
  if (brand === 'gpt') return <InfinityGlyph className={className} />;
  if (brand === 'claude') return <SparkGlyph className={className} />;
  return <NeonStarGlyph className={className} />;
};

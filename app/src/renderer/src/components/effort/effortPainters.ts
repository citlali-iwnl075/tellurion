/**
 * Canvas painters for the thinking-level slider, one per brand skin.
 *
 * The engine owns geometry, timing and input; a painter only turns one frame
 * of state into pixels inside the filled part of the track. Every painter
 * honours `animate === false` (reduced motion) by drawing a static gradient.
 * Brand palettes are visual data, so they are kept as literals here.
 */

import { sampleRamp, type EffortBrand } from './effortBrands';

export type EffortFrame = {
  ctx: CanvasRenderingContext2D;
  /** Track size in CSS pixels. */
  width: number;
  height: number;
  /** Knob centre, CSS pixels from the track's left edge. */
  knobX: number;
  /** Right edge of the filled capsule. */
  fillRight: number;
  /** Smoothed level ratio, 0 = lowest level, 1 = highest. */
  heat: number;
  /** Smoothed weight (0..1) of the top level's signature effect. */
  special: number;
  /** Smoothed weight (0..1) of the GPT "ultra" lightning effect. */
  lightning: number;
  /** Seconds since the previous frame. */
  dt: number;
  /** Seconds since mount. */
  elapsed: number;
  /** Particle speed multiplier (1.5 while GPT fast mode is on). */
  speedBoost: number;
  /** False under prefers-reduced-motion: draw a static gradient only. */
  animate: boolean;
};

export type EffortPainter = {
  paint: (frame: EffortFrame) => void;
  /** CSS box-shadow for the glow around the filled part. */
  glow: (heat: number, special: number) => string;
};

type Rgb = readonly number[];

const hexToRgb = (hex: string): number[] => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const rgb = (c: Rgb, alpha = 1) => `rgba(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])},${alpha})`;
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const clamp01 = (x: number) => Math.max(0, Math.min(1, x));
const rand = (a: number, b: number) => a + Math.random() * (b - a);

/** Clip to the filled capsule `[0, fillRight] x [0, height]`. */
function clipCapsule(ctx: CanvasRenderingContext2D, fillRight: number, height: number) {
  const r = height / 2;
  const right = Math.max(height, fillRight);
  ctx.beginPath();
  ctx.moveTo(r, 0);
  ctx.lineTo(right - r, 0);
  ctx.arc(right - r, r, r, -Math.PI / 2, Math.PI / 2);
  ctx.lineTo(r, height);
  ctx.arc(r, r, r, Math.PI / 2, Math.PI * 1.5);
  ctx.closePath();
  ctx.clip();
}

/** Canvas equivalent of CSS `linear-gradient(<deg>deg, ...)` over a w x h box. */
function cssAngleGradient(ctx: CanvasRenderingContext2D, w: number, h: number, deg: number) {
  const rad = (deg * Math.PI) / 180;
  const dx = Math.sin(rad);
  const dy = -Math.cos(rad);
  const half = (Math.abs(w * dx) + Math.abs(h * dy)) / 2;
  return ctx.createLinearGradient(w / 2 - dx * half, h / 2 - dy * half, w / 2 + dx * half, h / 2 + dy * half);
}

// ─── GPT: violet nebula, drifting stars, ultra lightning, ∞ light trail ──────

const GPT_STAGES = [
  { colors: ['#a599d2', '#b1a2df', '#c2b5ec'], count: 9, speed: 4, glow: 0 },
  { colors: ['#6851b0', '#9175d4', '#ab91e6'], count: 25, speed: 7, glow: 0.04 },
  { colors: ['#553896', '#845cd1', '#9770d6'], count: 34, speed: 10, glow: 0.07 },
  { colors: ['#493087', '#7952cf', '#8554c3'], count: 43, speed: 14, glow: 0.11 },
  { colors: ['#372078', '#7242c5', '#8e5cd3'], count: 52, speed: 18, glow: 0.17 },
  { colors: ['#2c1a7b', '#6940cf', '#7444c5'], count: 61, speed: 25, glow: 0.23 },
  { colors: ['#2f1765', '#6541aa', '#63458f'], count: 70, speed: 29, glow: 0.25 },
].map(({ colors, count, speed, glow }) => ({ rgb: colors.map(hexToRgb), count, speed, glow }));

const OCEAN_STAGES = [
  { colors: ['#65a5c3', '#70c4d4', '#88d7d9'], count: 8, speed: 4, glow: 0 },
  { colors: ['#27769f', '#15a5b7', '#46c8c6'], count: 24, speed: 8, glow: 0.05 },
  { colors: ['#125ba0', '#0087a8', '#12b9b1'], count: 45, speed: 15, glow: 0.12 },
  { colors: ['#103e86', '#006e9a', '#00a59e'], count: 67, speed: 25, glow: 0.22 },
].map(({ colors, count, speed, glow }) => ({ rgb: colors.map(hexToRgb), count, speed, glow }));

function createStarPainter(stages: typeof GPT_STAGES): EffortPainter {
  const maxCount = stages[stages.length - 1].count;
  // Deterministic, staggered star field so even a short fill shows a few stars.
  const stars = Array.from({ length: maxCount }, (_, i) => ({
    x: (i * 0.618034 + 0.057) % 1,
    y: (i * 0.4273 + 0.34 + 0.29 * Math.sin(i * 4)) % 1,
    size: 0.5 + 1.55 * ((i * 0.754878 + 0.72) % 1) ** 2,
    phase: i * 1.37,
    speed: 0.36 + ((i * 0.4142) % 1),
  }));
  let travel = 0;

  const sample = (heat: number) => {
    const scaled = clamp01(heat) * (stages.length - 1);
    const lo = Math.floor(scaled);
    const hi = Math.min(stages.length - 1, lo + 1);
    const t = scaled - lo;
    const a = stages[lo];
    const b = stages[hi];
    return {
      colors: a.rgb.map((c, i) => c.map((channel, j) => lerp(channel, b.rgb[i][j], t))),
      count: lerp(a.count, b.count, t),
      speed: lerp(a.speed, b.speed, t),
      glow: lerp(a.glow, b.glow, t),
      mid: a.rgb[1].map((channel, j) => lerp(channel, b.rgb[1][j], t)),
    };
  };

  return {
    glow(heat) {
      const stage = sample(heat);
      if (stage.glow < 0.01) return 'none';
      return `0 0 12px ${rgb(stage.mid, stage.glow)}`;
    },
    paint({ ctx, width, height, knobX, fillRight, heat, special, lightning, dt, elapsed, speedBoost, animate }) {
      const stage = sample(heat);
      ctx.save();
      clipCapsule(ctx, fillRight, height);
      const gradient = cssAngleGradient(ctx, fillRight, height, 110);
      stage.colors.forEach((color, i) => gradient.addColorStop(i / 2, rgb(color)));
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, fillRight, height);

      if (animate) {
        travel += dt * stage.speed * speedBoost;
        // Slow nebula halo orbiting inside the fill.
        const orbit = (elapsed * Math.PI * 2) / 7.4;
        const lightX = knobX * (0.5 + 0.36 * Math.sin(orbit));
        const lightY = height * (0.45 + 0.6 * Math.cos(orbit));
        const halo = ctx.createRadialGradient(lightX, lightY, 0, lightX, lightY, knobX * 0.42 + 12);
        halo.addColorStop(0, '#cca7ff');
        halo.addColorStop(1, 'rgba(204,167,255,0)');
        ctx.globalAlpha = 0.19;
        ctx.fillStyle = halo;
        ctx.fillRect(0, 0, fillRight, height);

        const time = elapsed * 1.4;
        ctx.fillStyle = '#fff';
        for (let i = 0; i < stage.count; i++) {
          const star = stars[i];
          const x = (star.x * width + travel * star.speed) % width;
          if (x > knobX + 2) continue;
          const y = 4 + star.y * (height - 8) + 2.3 * Math.sin(time + star.phase);
          ctx.globalAlpha = (0.61 + 0.29 * Math.sin(star.phase + time * star.speed)) * Math.min(1, stage.count - i);
          ctx.beginPath();
          ctx.arc(x, y, star.size, 0, Math.PI * 2);
          ctx.fill();
        }

        if (lightning > 0.001) {
          // Double-flash bolt every 2.8s, scaled to the fill.
          const pulse = elapsed % 2.8;
          const strength = lightning * (Math.exp(-6 * pulse) + 0.5 * Math.exp(-12 * Math.abs(pulse - 0.25)));
          if (strength >= 0.02) {
            const sy = height / 40;
            ctx.strokeStyle = '#d6efff';
            ctx.globalAlpha = clamp01(strength);
            ctx.lineWidth = 1.4;
            ctx.lineJoin = 'round';
            ctx.beginPath();
            ctx.moveTo(5, 24 * sy);
            const path: Array<[number, number]> = [
              [0.19, 15],
              [0.17, 22],
              [0.45, 11],
              [0.4, 25],
              [0.61, 18],
              [0.6, 24],
              [0.9, 14],
            ];
            for (const [x, y] of path) ctx.lineTo(knobX * x, y * sy);
            ctx.stroke();
          }
        }

        if (special > 0.001) {
          // Endless figure-eight comet: the top level's signature.
          const progress = (elapsed * Math.PI * 2) / 4.8;
          const fx = (a: number) => width * (0.48 + 0.42 * Math.sin(a));
          const fy = (a: number) => height * (0.5 - 0.28 * Math.sin(2 * a));
          ctx.strokeStyle = '#ebe2ff';
          ctx.lineCap = 'round';
          for (let i = 0; i < 32; i++) {
            const t = progress - i * 0.026;
            const intensity = 1 - i / 32;
            ctx.globalAlpha = special * intensity * intensity * 0.85;
            ctx.lineWidth = 1.8 * intensity + 0.4;
            ctx.beginPath();
            ctx.moveTo(fx(t), fy(t));
            ctx.lineTo(fx(t - 0.028), fy(t - 0.028));
            ctx.stroke();
          }
        }
      }
      ctx.restore();
    },
  };
}

// ─── Claude: terracotta to coral, warm sparks, ultracode "clone" lanes ───────

const CLAUDE_LOW = ['#c9a08a', '#dcb7a2', '#ecd3c3'].map(hexToRgb);
const CLAUDE_HIGH = ['#4a1a10', '#b4502f', '#f29a6b'].map(hexToRgb);

type ClaudeSpark = {
  x: number;
  y: number;
  r: number;
  life: number;
  max: number;
  tw: number;
  lane: number | null;
  warm: boolean;
};

function createClaudePainter(): EffortPainter {
  const sparks: ClaudeSpark[] = [];

  return {
    glow(heat, special) {
      const g = Math.max(0, heat - 0.55) * 1.6 + special * 0.6;
      if (g < 0.01) return 'none';
      return `0 0 ${(g * 18).toFixed(1)}px ${(g * 2).toFixed(1)}px rgba(217,119,87,.55)`;
    },
    paint({ ctx, width, height, fillRight, heat, special, dt, elapsed, speedBoost, animate }) {
      const ms = elapsed * 1000;
      ctx.save();
      clipCapsule(ctx, fillRight, height);

      const gradient = ctx.createLinearGradient(0, 0, fillRight, 0);
      const flow = animate ? special * 0.08 * Math.sin(ms / 900) : 0;
      CLAUDE_LOW.forEach((low, i) => {
        const stop = clamp01(i / (CLAUDE_LOW.length - 1) + (i === 1 ? flow : 0));
        gradient.addColorStop(stop, rgb(low.map((channel, j) => lerp(channel, CLAUDE_HIGH[i][j], heat))));
      });
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, fillRight, height);

      const highlight = ctx.createLinearGradient(0, 0, 0, height);
      highlight.addColorStop(0, `rgba(255,255,255,${0.18 + 0.1 * heat})`);
      highlight.addColorStop(0.5, 'rgba(255,255,255,0)');
      ctx.fillStyle = highlight;
      ctx.fillRect(0, 0, fillRight, height);

      if (animate) {
        const want = Math.round(lerp(5, 64, heat) * Math.max(0.35, fillRight / width));
        const lanes = special > 0.5;
        while (sparks.length < want) {
          const lane = lanes ? Math.floor(Math.random() * 3) : null;
          sparks.push({
            x: rand(-4, Math.max(8, fillRight - 10)),
            y: lane === null ? rand(6, height - 6) : height * (0.28 + lane * 0.22) + rand(-2.5, 2.5),
            r: rand(0.6, 2.1),
            life: 0,
            max: rand(1.2, 3.2),
            tw: rand(0, Math.PI * 2),
            lane,
            warm: Math.random() < 0.7,
          });
        }
        const speed = lerp(7, 46, heat) * (1 + special * 0.8) * speedBoost;
        for (let i = sparks.length - 1; i >= 0; i--) {
          const p = sparks[i];
          p.life += dt;
          p.x += speed * dt * (p.lane === null ? 0.6 + p.r * 0.25 : 1.5);
          if (p.lane === null) p.y += Math.sin(ms / 600 + p.tw) * 0.08;
          if (p.life > p.max || p.x > fillRight - 8 || sparks.length > want + 6) {
            sparks.splice(i, 1);
            continue;
          }
          const fade = Math.max(0, Math.min(p.life / 0.4, (p.max - p.life) / 0.6, 1));
          const alpha = fade * (0.55 + 0.45 * Math.sin(ms / 260 + p.tw * 3));
          ctx.globalAlpha = alpha;
          ctx.fillStyle = p.warm ? '#fff1e2' : '#ffd2b5';
          ctx.beginPath();
          ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
          ctx.fill();
          if (p.r > 1.3 && heat > 0.45) {
            // Cross glint on bigger sparks once the level gets warm.
            ctx.globalAlpha = alpha * 0.55 * heat;
            ctx.fillRect(p.x - p.r * 3, p.y - 0.4, p.r * 6, 0.8);
            ctx.fillRect(p.x - 0.4, p.y - p.r * 3, 0.8, p.r * 6);
          }
          if (p.lane !== null) {
            // Short trails along three lanes: parallel "clones" at the top level.
            ctx.globalAlpha = alpha * 0.35 * special;
            ctx.fillRect(p.x - 14, p.y - 0.6, 14, 1.2);
          }
        }
      } else {
        sparks.length = 0;
      }
      ctx.restore();
    },
  };
}

// ─── Gemini: blue → violet → rose aurora, four-point stars, neon sweep ───────

const GEMINI_STOPS = [
  {
    colors: [
      [138, 172, 248],
      [169, 146, 238],
      [218, 150, 184],
    ],
    particles: 7,
    speed: 0.42,
    starRatio: 0.25,
    shimmer: 0,
  },
  {
    colors: [
      [99, 148, 248],
      [154, 118, 232],
      [216, 118, 162],
    ],
    particles: 14,
    speed: 0.68,
    starRatio: 0.35,
    shimmer: 0.05,
  },
  {
    colors: [
      [66, 133, 244],
      [155, 114, 203],
      [217, 101, 112],
    ],
    particles: 24,
    speed: 0.98,
    starRatio: 0.5,
    shimmer: 0.14,
  },
  {
    colors: [
      [59, 130, 246],
      [168, 85, 247],
      [225, 65, 136],
    ],
    particles: 38,
    speed: 1.42,
    starRatio: 0.68,
    shimmer: 0.42,
  },
  {
    colors: [
      [56, 189, 248],
      [168, 85, 247],
      [244, 63, 94],
    ],
    particles: 56,
    speed: 2.05,
    starRatio: 0.85,
    shimmer: 1,
  },
];

/** Gemini-style four-point sparkle. */
function drawFourPointStar(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number, alpha: number) {
  ctx.fillStyle = `rgba(255,255,255,${alpha})`;
  ctx.beginPath();
  const inner = r * 0.28;
  for (let i = 0; i < 8; i++) {
    const angle = (i * Math.PI) / 4;
    const dist = i % 2 === 0 ? r : inner;
    const px = cx + Math.cos(angle) * dist;
    const py = cy + Math.sin(angle) * dist;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fill();
}

function createGeminiPainter(): EffortPainter {
  const maxParticles = 60;
  const particles = Array.from({ length: maxParticles }, (_, i) => ({
    x: Math.random(),
    y: 0.14 + Math.random() * 0.72,
    r: 0.9 + Math.random() * 1.9,
    vx: 0.04 + Math.random() * 0.14,
    vy: (Math.random() - 0.5) * 0.06,
    phase: Math.random() * Math.PI * 2,
    twinkle: 1.5 + Math.random() * 3,
    isStar: i % 3 === 0,
    alpha: 0,
  }));

  const sample = (heat: number) => {
    const at = (pick: (stop: (typeof GEMINI_STOPS)[number]) => number) =>
      sampleRamp(
        GEMINI_STOPS.map((stop) => [pick(stop)]),
        heat
      )[0];
    return {
      colors: [0, 1, 2].map((i) =>
        sampleRamp(
          GEMINI_STOPS.map((stop) => stop.colors[i]),
          heat
        )
      ),
      particles: at((stop) => stop.particles),
      speed: at((stop) => stop.speed),
      starRatio: at((stop) => stop.starRatio),
      shimmer: at((stop) => stop.shimmer),
    };
  };

  return {
    glow(heat, special) {
      const high = clamp01((heat - 0.6) / 0.3) * (1 - special);
      const parts: string[] = [];
      if (high > 0.01) parts.push(`0 0 16px rgba(168,85,247,${(0.28 * high).toFixed(3)})`);
      if (special > 0.01) {
        parts.push(`0 0 22px rgba(236,72,153,${(0.42 * special).toFixed(3)})`);
        parts.push(`0 0 10px rgba(56,189,248,${(0.3 * special).toFixed(3)})`);
      }
      return parts.length ? parts.join(', ') : 'none';
    },
    paint({ ctx, height, fillRight, heat, dt, elapsed, speedBoost, animate }) {
      const look = sample(heat);
      ctx.save();
      clipCapsule(ctx, fillRight, height);

      const shift = animate ? Math.sin(elapsed * (0.9 + look.shimmer * 1.4)) * 18 * look.shimmer : 0;
      const gradient = ctx.createLinearGradient(-20 + shift, 0, fillRight + 20 + shift, height * 0.35);
      gradient.addColorStop(0, rgb(look.colors[0]));
      gradient.addColorStop(0.52, rgb(look.colors[1]));
      gradient.addColorStop(1, rgb(look.colors[2]));
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, fillRight, height);

      const sheen = ctx.createLinearGradient(0, 0, 0, height * 0.55);
      sheen.addColorStop(0, 'rgba(255,255,255,0.24)');
      sheen.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = sheen;
      ctx.fillRect(0, 0, fillRight, height * 0.55);

      if (animate) {
        if (look.shimmer > 0.15) {
          // Neon sweep that runs across the fill at the upper levels.
          const waveX = (((elapsed * 0.55) % 1.45) - 0.2) * fillRight;
          const waveW = Math.max(54, fillRight * 0.36);
          const wave = ctx.createLinearGradient(waveX - waveW, 0, waveX + waveW, 0);
          wave.addColorStop(0, 'rgba(255,255,255,0)');
          wave.addColorStop(0.5, `rgba(255,255,255,${0.28 * look.shimmer})`);
          wave.addColorStop(1, 'rgba(255,255,255,0)');
          ctx.fillStyle = wave;
          ctx.fillRect(0, 0, fillRight, height);
        }

        const activeCount = Math.round(look.particles);
        const safeW = Math.max(12, fillRight - 28);
        for (let i = 0; i < maxParticles; i++) {
          const p = particles[i];
          p.alpha = lerp(p.alpha, i < activeCount ? 1 : 0, Math.min(1, dt * 6));
          if (p.alpha < 0.02) continue;
          p.x += p.vx * look.speed * speedBoost * dt;
          p.y += Math.sin(elapsed * 1.4 + p.phase) * p.vy * dt;
          if (p.x > 1.05) {
            p.x = -0.04;
            p.y = 0.15 + Math.random() * 0.7;
          }
          if (p.y < 0.12) p.y = 0.86;
          if (p.y > 0.88) p.y = 0.14;
          const px = p.x * safeW + 6;
          const py = p.y * height;
          const alpha = p.alpha * (0.42 + 0.58 * (0.5 + 0.5 * Math.sin(elapsed * p.twinkle + p.phase))) * 0.92;
          if (p.isStar && i / Math.max(1, activeCount) < look.starRatio) {
            drawFourPointStar(ctx, px, py, p.r * 2.15, alpha);
          } else {
            ctx.fillStyle = `rgba(255,255,255,${alpha})`;
            ctx.beginPath();
            ctx.arc(px, py, p.r, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }
      ctx.restore();
    },
  };
}

const PAINTER_FACTORIES: Record<EffortBrand, () => EffortPainter> = {
  gpt: () => createStarPainter(GPT_STAGES),
  deepseek: () => createStarPainter(OCEAN_STAGES),
  claude: createClaudePainter,
  gemini: createGeminiPainter,
};

/** Fresh painter (with its own particle state) for a brand. */
export function createEffortPainter(brand: EffortBrand): EffortPainter {
  return PAINTER_FACTORIES[brand]();
}

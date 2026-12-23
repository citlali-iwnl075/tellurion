// S385: lens maps for small glass shapes. Light entering a rounded glass edge bends inward
// (Snell's law, glass n = 1.5) while the flat middle stays untouched. We work that out once per
// shape, store it as a red/green displacement map and let an SVG filter bend the backdrop.

const SVG_NS = 'http://www.w3.org/2000/svg';
const GLASS_INDEX = 1.5;
const MAX_FILTERS = 40;
/** Map pixels per CSS px for small shapes: a coarse map shows as stripes along the rim. */
const FINE = 2;
const FINE_LIMIT = 40_000;

export interface LensShape {
  width: number;
  height: number;
  radius: number;
  /** Width of the curved rim in px. */
  bevel: number;
  /** How thick the glass is; thicker bends more. */
  depth: number;
}

/** Shift in px along the inward normal, `t` = 0 at the rim … 1 where the flat top begins. */
export function rimShift(t: number, bevel: number, depth: number): number {
  if (t >= 1) return 0;
  const u = 1 - Math.max(t, 0.02);
  // Convex "squircle" dome: height (1 - u^4)^(1/4), slope from its derivative.
  const height = Math.pow(1 - u ** 4, 0.25);
  const slope = (u ** 3 / Math.pow(1 - u ** 4, 0.75)) * (depth / bevel);
  const incoming = Math.atan(slope);
  const bent = Math.asin(Math.sin(incoming) / GLASS_INDEX);
  return Math.tan(incoming - bent) * height * depth;
}

/** Distance from the rim (positive inside) and the inward normal, for a rounded rectangle. */
function rim(x: number, y: number, s: LensShape): { d: number; nx: number; ny: number } {
  const hw = s.width / 2;
  const hh = s.height / 2;
  const r = Math.min(s.radius, hw, hh);
  const px = x - hw;
  const py = y - hh;
  const qx = Math.abs(px) - (hw - r);
  const qy = Math.abs(py) - (hh - r);
  const sx = Math.sign(px) || 1;
  const sy = Math.sign(py) || 1;
  if (qx > 0 && qy > 0) {
    const len = Math.hypot(qx, qy) || 1;
    return { d: r - len, nx: (-sx * qx) / len, ny: (-sy * qy) / len };
  }
  return qx > qy ? { d: r - qx, nx: -sx, ny: 0 } : { d: r - qy, nx: 0, ny: -sy };
}

/** RGBA pixels (R = x shift, G = y shift, 128 = none) and the filter scale that undoes the packing. */
export function lensPixels(shape: LensShape): { data: Uint8ClampedArray; width: number; height: number; scale: number } {
  const w = Math.max(1, Math.round(shape.width));
  const h = Math.max(1, Math.round(shape.height));
  let max = 0;
  for (let i = 0; i <= 50; i++) max = Math.max(max, rimShift(i / 50, shape.bevel, shape.depth));
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const { d, nx, ny } = rim(x + 0.5, y + 0.5, shape);
      const m = d <= 0 || max === 0 ? 0 : rimShift(d / shape.bevel, shape.bevel, shape.depth) / max;
      const i = (y * w + x) * 4;
      data[i] = 127.5 + nx * m * 127.5;
      data[i + 1] = 127.5 + ny * m * 127.5;
      data[i + 2] = 128;
      data[i + 3] = 255;
    }
  }
  return { data, width: w, height: h, scale: max * 2 };
}

const cache = new Map<string, string>();
let defs: SVGSVGElement | null = null;

function host(): SVGSVGElement {
  if (defs?.isConnected) return defs;
  cache.clear();
  defs = document.createElementNS(SVG_NS, 'svg');
  defs.setAttribute('aria-hidden', 'true');
  defs.setAttribute('data-lens-defs', '');
  defs.style.cssText = 'position:absolute;width:0;height:0;pointer-events:none';
  document.body.prepend(defs);
  return defs;
}

/**
 * `url(#…)` of a filter bending the backdrop like this piece of glass, or null where that cannot
 * be drawn (WebKit, no canvas). Shapes are cached; the map stretches with the element, so a lens
 * may squash and stretch without a new map every frame.
 */
export function lensFilter(shape: LensShape): string | null {
  if (document.documentElement.dataset.refract !== 'on') return null;
  const s: LensShape = { ...shape, width: Math.round(shape.width), height: Math.round(shape.height), radius: Math.round(shape.radius) };
  if (s.width < 4 || s.height < 4) return null;
  const svg = host();
  const key = `tl-lens-${s.width}-${s.height}-${s.radius}-${s.bevel}-${s.depth}`;
  const known = cache.get(key);
  if (known) return known;
  const canvas = document.createElement('canvas');
  const k = s.width * s.height > FINE_LIMIT ? 1 : FINE;
  const map = lensPixels({ width: s.width * k, height: s.height * k, radius: s.radius * k, bevel: s.bevel * k, depth: s.depth * k });
  canvas.width = map.width;
  canvas.height = map.height;
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    ctx = canvas.getContext('2d');
  } catch {
    /* no canvas here */
  }
  if (!ctx) return null;
  const image = ctx.createImageData(map.width, map.height);
  image.data.set(map.data);
  ctx.putImageData(image, 0, 0);

  const make = (name: string, attrs: Record<string, string>) => {
    const el = document.createElementNS(SVG_NS, name);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
  };
  const filter = make('filter', { id: key, x: '0', y: '0', width: '1', height: '1', 'color-interpolation-filters': 'sRGB' });
  filter.append(
    make('feImage', { href: canvas.toDataURL('image/png'), preserveAspectRatio: 'none', result: 'raw' }),
    make('feGaussianBlur', { in: 'raw', stdDeviation: '0.8', result: 'map' }),
    make('feDisplacementMap', { in: 'SourceGraphic', in2: 'map', scale: (map.scale / k).toFixed(2), xChannelSelector: 'R', yChannelSelector: 'G' }),
  );
  if (cache.size >= MAX_FILTERS) {
    const oldest = cache.keys().next().value!;
    cache.delete(oldest);
    document.getElementById(oldest)?.remove();
  }
  svg.append(filter);
  const url = `url(#${key})`;
  cache.set(key, url);
  return url;
}

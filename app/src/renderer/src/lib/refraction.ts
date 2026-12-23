// S366 (step ③ "全部的玻璃"): edge refraction for the liquid-glass panels.
// One hidden SVG filter bends what is behind each glass panel near its edges, like the rim of a
// lens; the middle stays still. backdrop-filter: url(#…) only works in Chromium (Electron,
// Android WebView), so the CSS keys off html[data-refract="on"], which is set only there.
// iOS WKWebView / Safari keep the plain frosted glass. The CSS also drops it for reduced motion.

export const REFRACT_FILTER_ID = 'tl-refract';
/** Max edge shift in CSS px (half each way). The map has no size of its own: feImage fills the
 *  filter region, which is the panel's box, so one filter fits every panel. */
export const REFRACT_SCALE_PX = 28;
const SVG_NS = 'http://www.w3.org/2000/svg';

/** Chromium-based renderer that honours backdrop-filter: url(). iOS browsers are all WebKit. */
export function refractionSupported(ua: string): boolean {
  if (/iPhone|iPad|iPod/i.test(ua)) return false;
  return /Chrome\/|Chromium\/|Electron\//.test(ua);
}

// Displacement map: neutral grey in the middle; red rises toward the left rim and falls toward
// the right rim (x shift), green does the same top→bottom (y shift). Stretched to each panel.
const MAP_SVG =
  `<svg xmlns="${SVG_NS}" width="100" height="100" preserveAspectRatio="none">` +
  '<defs>' +
  '<linearGradient id="x"><stop offset="0" stop-color="#f00"/><stop offset=".08" stop-color="#800"/>' +
  '<stop offset=".92" stop-color="#800"/><stop offset="1" stop-color="#000"/></linearGradient>' +
  '<linearGradient id="y" x2="0" y2="1"><stop offset="0" stop-color="#0f0"/><stop offset=".14" stop-color="#080"/>' +
  '<stop offset=".86" stop-color="#080"/><stop offset="1" stop-color="#000"/></linearGradient>' +
  '</defs>' +
  '<rect width="100" height="100" fill="url(#x)"/>' +
  '<rect width="100" height="100" fill="url(#y)" style="mix-blend-mode:screen"/>' +
  '</svg>';

export const REFRACT_MAP_URL = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(MAP_SVG)}`;

function buildFilterSvg(doc: Document): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('width', '0');
  svg.setAttribute('height', '0');
  svg.setAttribute('data-refract-defs', '');
  svg.style.position = 'absolute';
  svg.style.width = '0';
  svg.style.height = '0';
  svg.style.pointerEvents = 'none';
  const filter = doc.createElementNS(SVG_NS, 'filter');
  filter.setAttribute('id', REFRACT_FILTER_ID);
  filter.setAttribute('x', '0');
  filter.setAttribute('y', '0');
  filter.setAttribute('width', '1');
  filter.setAttribute('height', '1');
  filter.setAttribute('color-interpolation-filters', 'sRGB');
  const img = doc.createElementNS(SVG_NS, 'feImage');
  img.setAttribute('href', REFRACT_MAP_URL);
  img.setAttribute('preserveAspectRatio', 'none');
  img.setAttribute('result', 'map');
  const disp = doc.createElementNS(SVG_NS, 'feDisplacementMap');
  disp.setAttribute('in', 'SourceGraphic');
  disp.setAttribute('in2', 'map');
  disp.setAttribute('scale', String(REFRACT_SCALE_PX));
  disp.setAttribute('xChannelSelector', 'R');
  disp.setAttribute('yChannelSelector', 'G');
  filter.append(img, disp);
  svg.append(filter);
  return svg;
}

export interface RefractionEnv {
  doc?: Document;
  ua?: string;
}

/** Inject the filter once and flag <html data-refract="on"> where it can render. */
export function installRefraction(env: RefractionEnv = {}): () => void {
  const doc = env.doc ?? (typeof document !== 'undefined' ? document : undefined);
  const ua = env.ua ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  const root = doc?.documentElement;
  if (!doc || !root || !doc.body || !refractionSupported(ua)) return () => undefined;
  if (doc.getElementById(REFRACT_FILTER_ID)) {
    root.dataset.refract = 'on';
    return () => undefined;
  }
  const svg = buildFilterSvg(doc);
  doc.body.prepend(svg);
  root.dataset.refract = 'on';
  return () => {
    svg.remove();
    delete root.dataset.refract;
  };
}

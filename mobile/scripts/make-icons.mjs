// Renders the app icon and splash sources into assets/ from the Tellurion logo.
// The build (GitHub Actions) turns them into every Android / iOS size with @capacitor/assets.
// Needs sharp, which is not a dependency of this app. Point SHARP_PATH at any installed copy:
//   SHARP_PATH=/path/to/node_modules/sharp node scripts/make-icons.mjs
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const sharp = createRequire(import.meta.url)(process.env.SHARP_PATH || 'sharp');
const here = dirname(fileURLToPath(import.meta.url));
const mobileRoot = resolve(here, '..');
const repoRoot = resolve(mobileRoot, '..');
const out = join(mobileRoot, 'assets');

// The Tellurion 4A mark, 64-unit grid centred on (32, 32), from the desktop app's brand folder.
const logoPath = join(repoRoot, 'app', 'resources', 'brand', 'tellurion-mark-color.svg');
if (!existsSync(logoPath)) {
  console.error(`Tellurion logo not found: ${logoPath}`);
  process.exit(1);
}
const logo = readFileSync(logoPath, 'utf8');
const logoInner = logo
  .replace(/^[\s\S]*?<svg[^>]*>/, '')
  .replace(/<\/svg>\s*$/, '');

mkdirSync(out, { recursive: true });

const IVORY = '#FAF9F6';
const OBSIDIAN = '#141416';

// `ink` replaces currentColor (Earth + both orbits); the 4 star dots keep their partner colours.
const mark = (ink) => `<g fill="${ink}">${logoInner.replaceAll('currentColor', ink)}</g>`;

/** The 64-unit mark box centred on (cx, cy), `scale` px per grid unit. */
function markAt(cx, cy, scale, ink = OBSIDIAN) {
  const tx = cx - 32 * scale;
  const ty = cy - 32 * scale;
  return `<g transform="translate(${tx} ${ty}) scale(${scale})">${mark(ink)}</g>`;
}

// Ink bbox of the mark in grid units: x 6.655..58.121, y 12.345..51.138 (51.466 x 38.793, centre 32.388, 31.741).
// Used to size and centre the splash by the pixels actually painted, not by the 64-unit box.
const MARK_BBOX_W = 51.466;
const MARK_BBOX_CX = 32.388;
const MARK_BBOX_CY = 31.741;

/** The mark with its painted bbox centred on (cx, cy), `scale` px per grid unit. */
function markCentered(cx, cy, scale, ink = OBSIDIAN) {
  const tx = cx - MARK_BBOX_CX * scale;
  const ty = cy - MARK_BBOX_CY * scale;
  return `<g transform="translate(${tx} ${ty}) scale(${scale})">${mark(ink)}</g>`;
}

const svg = (size, body) =>
  Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">${body}</svg>`);

// Same proportions as the desktop app icon (app/resources/brand/tellurion-app-ivory.svg):
// the 64-unit mark box fills 72.5% of the tile (scale 5.8 on 512 -> 11.6 on 1024), optically centred.
const ICON_SCALE = 11.6;
// Splash mark is ~520px wide (~19% of 2732), centred on the canvas.
const SPLASH_SCALE = 520 / MARK_BBOX_W;

const files = {
  // Full-bleed ivory square: iOS and older Android launchers cut their own corners.
  'icon-only.png': svg(1024, `<rect width="1024" height="1024" fill="${IVORY}"/>${markAt(512, 512, ICON_SCALE)}`),
  // Android adaptive icon. @capacitor/assets insets both layers by 16.7%, so this whole image becomes the
  // visible part of the icon: size the mark like icon-only. Its visible diagonal (~73%) stays inside a circle mask.
  'icon-foreground.png': svg(1024, markAt(512, 512, ICON_SCALE)),
  'icon-background.png': svg(1024, `<rect width="1024" height="1024" fill="${IVORY}"/>`),
  // Splash: plain ivory / obsidian wallpaper with just the mark in the middle, no text.
  'splash.png': svg(2732, `<rect width="2732" height="2732" fill="${IVORY}"/>${markCentered(1366, 1366, SPLASH_SCALE, OBSIDIAN)}`),
  'splash-dark.png': svg(2732, `<rect width="2732" height="2732" fill="${OBSIDIAN}"/>${markCentered(1366, 1366, SPLASH_SCALE, IVORY)}`),
};

for (const [name, data] of Object.entries(files)) {
  // Only the adaptive foreground is see-through; iOS rejects app icons with an alpha channel.
  const backdrop = name === 'splash-dark.png' ? OBSIDIAN : IVORY;
  const image = name === 'icon-foreground.png' ? sharp(data) : sharp(data).flatten({ background: backdrop });
  await image.png().toFile(join(out, name));
  console.log('wrote', name);
}

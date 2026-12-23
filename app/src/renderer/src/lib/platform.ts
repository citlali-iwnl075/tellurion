// S171 (#96): which shell is this renderer running in?
// mobile/scripts/build.mjs injects `import.meta.env.VITE_TELLURION_SHELL = 'mobile'` at build time
// (vite define). The desktop build and the tests leave it undefined. Everything that is desktop-only
// asks this function; when the phone gets a real transport layer later, only this file changes.

export function isMobileShell(): boolean {
  return import.meta.env.VITE_TELLURION_SHELL === 'mobile';
}

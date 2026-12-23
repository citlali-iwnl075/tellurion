/// <reference types="vite/client" />

/** Injected by electron.vite.config.ts from app/package.json `version`. */
declare const __APP_VERSION__: string;

/** 'mobile' only in the Capacitor shell built by mobile/scripts/build.mjs (S171, lib/platform.ts). */
interface ImportMetaEnv {
  readonly VITE_TELLURION_SHELL?: string;
}

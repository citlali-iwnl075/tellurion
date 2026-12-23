/**
 * S323: renderer access to「关于我」(main-process store).
 *
 * The bridge comes from `window.tellurion.aboutMe` (preload); tests can inject one with
 * `setAboutMeBridge`. When no bridge exists (plain browser / phone shell) the card is not shown.
 */
import { useEffect, useState } from 'react';
import { host } from '@/lib/host';
import type { AboutMeBridge, AboutMeErrorCode } from '../../../shared/aboutMe/types';

export type { AboutMeBridge } from '../../../shared/aboutMe/types';
export { ABOUT_ME_MAX_LENGTH } from '../../../shared/aboutMe/types';

let override: AboutMeBridge | null = null;

/** Test / story hook: inject a bridge instead of relying on `window.tellurion`. */
export function setAboutMeBridge(bridge: AboutMeBridge | null): void {
  override = bridge;
}

export function aboutMeBridge(): AboutMeBridge | null {
  return override ?? host()?.aboutMe ?? null;
}

export interface AboutMeControl {
  /** Last saved text; '' until the bridge answers. */
  saved: string;
  /** True once the initial read finished (or when there is no bridge at all). */
  loaded: boolean;
  /** True only when a bridge exists; the settings card is hidden otherwise. */
  available: boolean;
  /** Writes through the bridge; resolves to `null` on success, or the error code on failure. */
  save(text: string): Promise<AboutMeErrorCode | null>;
}

/** Reads the saved text once on mount; `save` writes through the bridge. */
export function useAboutMe(): AboutMeControl {
  const bridge = aboutMeBridge();
  const [saved, setSaved] = useState('');
  const [loaded, setLoaded] = useState(bridge === null);

  useEffect(() => {
    if (!bridge) {
      setLoaded(true);
      return;
    }
    let alive = true;
    void bridge
      .get()
      .then((result) => {
        if (!alive) return;
        if (result?.ok === true && typeof result.data.text === 'string') setSaved(result.data.text);
        setLoaded(true);
      })
      .catch(() => {
        if (alive) setLoaded(true);
      });
    return () => {
      alive = false;
    };
  }, [bridge]);

  const save = async (text: string): Promise<AboutMeErrorCode | null> => {
    if (!bridge) return 'STORAGE';
    try {
      const result = await bridge.set(text);
      if (result?.ok === true) {
        setSaved(result.data.text);
        return null;
      }
      return result?.code ?? 'STORAGE';
    } catch {
      return 'STORAGE';
    }
  };

  return { saved, loaded, available: bridge !== null, save };
}

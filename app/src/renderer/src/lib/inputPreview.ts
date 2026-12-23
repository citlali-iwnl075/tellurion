import { useEffect, useState } from 'react';
import { desktopTaskBridge } from '@/lib/desktopTask';

// The service and the pet only know the summary. Never reuse a literal across cards.
export function useInputPreview({ operation, id, resourceVersion, expiresAt }: {
  operation?: string | null; id: string; resourceVersion: string; expiresAt: number;
}) {
  const [value, setValue] = useState<{ id: string; version: string; text: string; until: number } | null>(null);
  useEffect(() => {
    setValue(null);
    if (operation !== 'desktop_type') return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      const result = await desktopTaskBridge()?.pendingInput?.(id, resourceVersion);
      if (cancelled || !result || typeof result.text !== 'string' || !result.text ||
          !Number.isSafeInteger(result.expiresAt) || result.expiresAt !== expiresAt) return;
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) return;
      setValue({ id, version: resourceVersion, text: result.text, until: expiresAt });
      timer = setTimeout(() => setValue(null), remaining);
    };
    void load().catch(() => { /* Without a local preview, this card can only be denied. */ });
    return () => { cancelled = true; clearTimeout(timer); };
  }, [operation, id, resourceVersion, expiresAt]);
  return operation === 'desktop_type' && value?.id === id && value.version === resourceVersion &&
    value.until === expiresAt && value.until > Date.now() ? value : null;
}

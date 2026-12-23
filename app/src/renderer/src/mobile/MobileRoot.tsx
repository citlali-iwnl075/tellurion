import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Locale } from '@/i18n';
import mark from '../../../../resources/brand/tellurion-mark-color.svg';
import { ComputerLink } from './ComputerLink';
import { nativePhone, remembered } from './link';
import { mobileCopy } from './copy';
import { PhoneLanguage } from './PhoneLanguage';
import { PhoneUpdate } from './PhoneUpdate';
import { LocalChat } from './LocalChat';
import { apiBridge } from './localApi';

type Mode = 'computer' | 'local';
type Copy = typeof mobileCopy[Locale];

function ModeIcon({ mode }: { mode: Mode }) {
  return (
    <svg className="mobile-icon" viewBox="0 0 24 24" aria-hidden="true">
      {mode === 'computer' ? (
        <>
          <rect x="2" y="4" width="20" height="13" rx="2" />
          <path d="M12 17v4m-4 0h8" />
        </>
      ) : (
        <>
          <rect x="5.5" y="2" width="13" height="20" rx="2.5" />
          <path d="M11 18.5h2" />
        </>
      )}
    </svg>
  );
}

function ModeChoice({ copy, select }: { copy: Copy; select: (mode: Mode) => void }) {
  const local = apiBridge(nativePhone()) !== null;
  return (
    <>
      <h1>{copy.choose}</h1>
      <div className="mobile-options">
        {(['computer', 'local'] as const).map((mode) => (
          <button type="button" key={mode} data-mode={mode} onClick={() => select(mode)}>
            <span className="mobile-option-top">
              <ModeIcon mode={mode} />
              {(mode === 'computer' || !local) && <span className="mobile-status">{mode === 'computer' ? copy.offline : copy.unavailable}</span>}
            </span>
            <span className="mobile-title">
              {copy[mode]}
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 5 7 7-7 7" /></svg>
            </span>
            <span className="mobile-hint">{mode === 'computer' ? copy.computerHint : local ? copy.localReady : copy.localHint}</span>
          </button>
        ))}
      </div>
      <p className="mobile-separate">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <rect x="5" y="10" width="14" height="11" rx="2" />
          <path d="M8 10V7a4 4 0 1 1 8 0v3m-4 5v2" />
        </svg>
        {copy.separate}
      </p>
    </>
  );
}

// Only this subtree can start a paired read. Unmount it when changing modes.
function ComputerMode({ copy, locale, leave }: { copy: Copy; locale: Locale; leave: () => void }) {
  const bridge = nativePhone();
  return (
    <section data-mode="computer">
      <ModeIcon mode="computer" />
      <h1 tabIndex={-1}>{copy.computer}</h1>
      {bridge ? <ComputerLink bridge={bridge} locale={locale} leave={leave} leaveLabel={copy.back} /> : <>
        <span className="mobile-status">{copy.offline}</span>
        <p>{copy.offlineDetail}</p>
      </>}
    </section>
  );
}

function LocalMode({ copy, locale }: { copy: Copy; locale: Locale }) {
  const bridge = apiBridge(nativePhone());
  if (bridge) {
    return (
      <section data-mode="local">
        <h1 tabIndex={-1}>{copy.local}</h1>
        <LocalChat bridge={bridge} locale={locale} />
      </section>
    );
  }
  return (
    <section data-mode="local">
      <ModeIcon mode="local" />
      <h1 tabIndex={-1}>{copy.local}</h1>
      <span className="mobile-status">{copy.unavailable}</span>
      <p>{copy.localDetail}</p>
    </section>
  );
}

export function MobileRoot({ locale, onReady }: { locale: Locale; onReady?: () => void }) {
  const copy = mobileCopy[locale];
  // A paired phone opens straight on its computer; the chooser is one tap away in the side panel.
  const [mode, setMode] = useState<Mode | null>(() => nativePhone() && remembered() ? 'computer' : null);
  const previous = useRef<Mode | null>(null);
  const root = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (mode) root.current?.querySelector('h1')?.focus();
    else if (previous.current) root.current?.querySelector<HTMLButtonElement>('button[data-mode="' + previous.current + '"]')?.focus();
    previous.current = mode;
  }, [mode]);
  // S296: tell the launch splash the app has painted for the first time.
  useEffect(() => {
    onReady?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <main className="mobile-home" ref={root}>
      <div className="mobile-content">
        <div className="mobile-brand"><img src={mark} alt="" width="40" height="40" />Tellurion</div>
        {mode === null ? <><PhoneUpdate locale={locale} /><ModeChoice copy={copy} select={setMode} /><PhoneLanguage locale={locale} /></> : (
          <>
            {mode === 'computer' ? <ComputerMode copy={copy} locale={locale} leave={() => setMode(null)} /> : <LocalMode copy={copy} locale={locale} />}
            <button type="button" className="mobile-back" onClick={() => setMode(null)}>
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12H4m7-7-7 7 7 7" /></svg>
              {copy.back}
            </button>
          </>
        )}
      </div>
    </main>
  );
}

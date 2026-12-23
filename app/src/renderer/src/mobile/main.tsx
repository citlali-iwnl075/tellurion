import { StrictMode, useLayoutEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { LaunchSplash } from './LaunchSplash';
import { MobileRoot } from './MobileRoot';
import { usePhoneLocale } from './PhoneLanguage';
import { installPhoneGlass } from './phoneGlass';
import '@/styles/tellurion.css';
import '@/styles/fluid.css';
import './mobile.css';
import './phoneTeam.css';
import './phoneShell.css';
import './phoneSheet.css';
import './phoneGlass.css';
import './phoneLanguage.css';

// Capacitor owns the native splash. Never consult preview flags, desktop bridges or old drafts.
// S296: the static index.html splash stays up until LaunchSplash is committed, then fades out.
const dark = window.matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
  document.documentElement.dataset.theme = dark.matches ? 'dark' : 'light';
}
applyTheme();
dark.addEventListener('change', applyTheme);
installPhoneGlass();

function MobileApp() {
  const locale = usePhoneLocale();
  useLayoutEffect(() => { document.documentElement.lang = locale; }, [locale]);
  const [ready, setReady] = useState(false);
  return (
    <>
      <MobileRoot locale={locale} onReady={() => setReady(true)} />
      <LaunchSplash ready={ready} />
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <MobileApp />
  </StrictMode>,
);

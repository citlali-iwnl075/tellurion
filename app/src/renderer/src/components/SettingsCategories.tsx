import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react';
import { useI18n } from '@/i18n';
import type { MessageKey } from '@/i18n/locales/zh-CN';
import { onSettingsSection } from '@/lib/settingsNav';
import '@/styles/settingsCategories.css';

const categories = [
  { id: 'partners', group: 'ai', keys: ['dispatch', 'assistant', 'partners', 'accounts', 'providers'] },
  { id: 'localModel', group: 'ai', keys: ['localModel'] },
  { id: 'capabilities', group: 'ai', keys: ['skills', 'knowledge', 'tools', 'image', 'video', 'voiceModel', 'cron'] },
  { id: 'personal', group: 'app', keys: ['profile', 'aboutMe', 'sendKey'] },
  { id: 'computer', group: 'app', keys: ['workspace', 'devices', 'control', 'notify', 'telegram', 'mail', 'duty'] },
  { id: 'appearance', group: 'app', keys: ['appearance', 'avatars'] },
  { id: 'other', group: 'app', keys: ['import', 'updates', 'general'] },
] as const;

type Category = typeof categories[number]['id'];
type Item = typeof categories[number]['keys'][number];
export function setting(keywords: MessageKey[], node: ReactElement, names: string[] = []) {
  return { keywords, node, names };
}
export type SettingsCards = Record<Item, ReturnType<typeof setting> | false | null>;

const paths = {
  partners: 'M3 20v-1a6 6 0 0 1 12 0v1M13 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM16 5a3.5 3.5 0 0 1 0 7M18 14a5 5 0 0 1 3 5v1',
  localModel: 'M8 5h8a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3V8a3 3 0 0 1 3-3ZM9.5 9.5h5v5h-5zM9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3',
  capabilities: 'M13 2 4 14h7l-1 8 10-13h-8l1-7Z',
  personal: 'M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4.5 20a7.5 6 0 0 1 15 0',
  computer: 'M12 17H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2v1M9 17v3m-3 0h6M16 10h5a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1Zm2 8.5h1',
  appearance: 'M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9ZM12 3v18M12 8l3.6-3.6M12 13l6.5-6.5M12 18l8.6-8.6M14.5 20.5l6-6',
  other: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
  search: 'M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0ZM15.5 15.5 21 21',
  clear: 'M6 6l12 12M18 6 6 18',
  back: 'm15 5-7 7 7 7',
  next: 'm9 5 7 7-7 7',
};

function Glyph({ name }: { name: keyof typeof paths }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={paths[name]} />
    </svg>
  );
}

const STORAGE_KEY = 'tellurion.settings.category';
function readChoice() {
  try { return localStorage.getItem(STORAGE_KEY); } catch { return null; }
}

// Keep an edited bio or profile in memory while navigating. Never cache credentials or closed dialogs.
function PersonalDraft({ visible, children }: { visible: boolean; children: ReactElement }) {
  const [edited, setEdited] = useState(false);
  if (!visible && !edited) return null;
  return <div className="settings-draft" hidden={!visible} onChangeCapture={() => setEdited(true)}>{children}</div>;
}

export function SettingsCategories({ cards, isPhone }: { cards: SettingsCards; isPhone: boolean }) {
  const { t } = useI18n();
  const [choice, setChoice] = useState(readChoice);
  const [entered, setEntered] = useState(false);
  const [search, setSearch] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const nav = useRef<HTMLElement>(null);
  const pane = useRef<HTMLDivElement>(null);
  const focus = useRef<'back' | 'index' | null>(null);
  const query = search.trim().toLowerCase();
  const available = categories.filter(c => c.keys.some(k => cards[k]));
  const active = available.find(c => c.id === choice) ?? available[0];
  const detail = isPhone && entered && active?.id === choice;
  const index = isPhone && !query && !detail;

  const select = useCallback((id: Category) => {
    setSearch('');
    setChoice(id);
    setEntered(isPhone);
    if (isPhone) focus.current = 'back';
    try { localStorage.setItem(STORAGE_KEY, id); } catch { /* Session only. */ }
  }, [isPhone]);

  useLayoutEffect(() => onSettingsSection(section => {
    const target = categories.find(c => c.keys.some(k => k === section));
    if (target && cards[section]) select(target.id);
  }), [cards, select]);

  useLayoutEffect(() => {
    if (pane.current) pane.current.scrollTop = 0;
    if (focus.current === 'back') back.current?.focus();
    if (focus.current === 'index') {
      nav.current?.querySelector<HTMLButtonElement>(`[data-settings-category="${active?.id}"]`)?.focus();
    }
    focus.current = null;
  }, [active?.id, index, detail, query]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
      const el = e.target;
      if (el instanceof HTMLElement && (el.isContentEditable || el.closest('input, textarea, select, [role="dialog"]'))) return;
      e.preventDefault();
      input.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const matches = (key: Item) => {
    const card = cards[key];
    return card && (!query || card.keywords.some(k => t(k).toLowerCase().includes(query))
      || card.names.some(name => name.toLowerCase().includes(query)));
  };
  const clear = () => { setSearch(''); input.current?.focus(); };
  const showList = () => { focus.current = 'index'; setEntered(false); setSearch(''); };
  const label = (id: Category) => t(`settings.categories.${id}`);
  return (
    <div id="settings-page" className="page-wrap settings-shell">
      <div className="settings-toolbar">
        {detail && (
          <button ref={back} type="button" className="settings-back" aria-label={t('settings.categories.back')} onClick={showList}>
            <Glyph name="back" />
          </button>
        )}
        <h1 className="page-title">{detail && !query ? label(active.id) : t('settings.title')}</h1>
        <div className="settings-search">
          <Glyph name="search" />
          <input type="search" ref={input} value={search} onChange={e => setSearch(e.target.value)}
            aria-label={t('settings.search')} placeholder={t('settings.search')} aria-keyshortcuts="/"
            onKeyDown={e => {
              if (e.key === 'Escape' && !e.nativeEvent.isComposing && search) { e.preventDefault(); clear(); }
            }} />
          {search ? (
            <button type="button" aria-label={t('settings.categories.clear')} onClick={clear}><Glyph name="clear" /></button>
          ) : !isPhone && <kbd className="kbd">/</kbd>}
        </div>
      </div>

      <div className="settings-columns">
        <nav ref={nav} hidden={isPhone && !index} className="settings-nav" aria-label={t('settings.categories.nav')}>
          {(['ai', 'app'] as const).map(group => {
            const rows = available.filter(c => c.group === group);
            return rows.length ? (
              <div className="settings-group" key={group}>
                <h2>{t(`settings.categories.${group}`)}</h2>
                {rows.map(({ id }) => (
                  <button type="button" key={id} data-settings-category={id} onClick={() => select(id)}
                    aria-current={!isPhone && !query && active.id === id ? 'page' : undefined}>
                    <Glyph name={id} />
                    <span>{label(id)}</span>
                    {isPhone && <Glyph name="next" />}
                  </button>
                ))}
              </div>
            ) : null;
          })}
        </nav>

        <div ref={pane} className="settings-panels" hidden={index}>
          {available.map(({ id, keys }) => {
            const visible = !index && (query ? keys.some(matches) : id === active.id);
            return (
              <section key={id} className="settings-panel" aria-label={label(id)} hidden={!visible}>
                {visible && query && <h2 className="settings-result-group"><Glyph name={id} />{label(id)}</h2>}
                {keys.map(key => {
                  const card = cards[key];
                  if (!card) return null;
                  const show = visible && !!matches(key);
                  if (key === 'profile' || key === 'aboutMe') {
                    return <PersonalDraft key={key} visible={show}>{card.node}</PersonalDraft>;
                  }
                  return show ? <div key={key} className="settings-entry">{card.node}</div> : null;
                })}
              </section>
            );
          })}
          {query && (
            <p role="status" className="settings-empty">{t('settings.searchEmpty', { query: search.trim() })}</p>
          )}
        </div>
      </div>
    </div>
  );
}

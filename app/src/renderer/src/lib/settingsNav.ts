// Jump to a settings card from another page or from a filtered settings view.
import { navigate } from '@/lib/teams';

export type SettingsSection = 'skills' | 'partners' | 'dispatch' | 'updates' | 'localModel';

const SECTION_EVENT = 'tellurion:settings-section';
export function onSettingsSection(select: (section: SettingsSection) => void) {
  const listener = (event: Event) => select((event as CustomEvent<SettingsSection>).detail);
  window.addEventListener(SECTION_EVENT, listener);
  return () => window.removeEventListener(SECTION_EVENT, listener);
}

const SECTION_TARGETS: Record<SettingsSection, string> = {
  skills: 'settings-skills-title',
  partners: 'settings-partners-title',
  dispatch: 'dispatch-title',
  updates: 'settings-updates-title',
  localModel: 'settings-local-model-title',
};

/** How long we keep looking for the card after switching to Settings. */
export const SETTINGS_SECTION_WAIT_MS = 2000;
const POLL_MS = 40;

/** Wait for `#<targetId>` to render (React commits after the navigate event), then scroll its card into view. */
export function scrollToSettingsSection(section: SettingsSection): void {
  const targetId = SECTION_TARGETS[section];
  const startedAt = Date.now();
  let selected = false;
  const tick = () => {
    // The category selector mounts after navigate(). Select just once, before looking
    // for a card that might still be hidden by a search or another category.
    if (!selected && document.getElementById('settings-page')) {
      selected = true;
      window.dispatchEvent(new CustomEvent<SettingsSection>(SECTION_EVENT, { detail: section }));
    }
    const heading = document.getElementById(targetId);
    if (heading) {
      const card = heading.closest('.card') ?? heading;
      if (typeof card.scrollIntoView === 'function') card.scrollIntoView({ block: 'start' });
      return;
    }
    if (Date.now() - startedAt < SETTINGS_SECTION_WAIT_MS) setTimeout(tick, POLL_MS);
  };
  tick();
}

/** Switch to the Settings screen and scroll to the given card. */
export function openSettingsSection(section: SettingsSection): void {
  navigate('settings');
  scrollToSettingsSection(section);
}

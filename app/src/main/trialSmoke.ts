import { readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { BrowserWindow } from 'electron';

/**
 * Opt-in packaged smoke on a disposable profile. Use only app controls, never
 * open links, download a model, send a message or change a real workspace.
 */
export async function checkTrialFlows(win: BrowserWindow, profile: string) {
  if (basename(profile) !== 'trial-profile') throw Error('Expected a disposable profile');
  const workspace = join(dirname(profile), 'trial-workspace');
  const root = await win.webContents.executeJavaScript('window.tellurion.workspace.info()');
  if (!root.ok || !root.data.custom || root.data.path !== workspace || readdirSync(workspace).length) {
    throw Error('Expected an empty sibling workspace');
  }
  const result = await win.webContents.executeJavaScript(`(async () => {
    const host = window.tellurion;
    const api = host.service;
    const find = selector => document.querySelector(selector);
    const all = selector => [...document.querySelectorAll(selector)];
    const wait = async (read) => {
      const until = Date.now() + 6000;
      do {
        const value = await read();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 60));
      } while (Date.now() < until);
      throw Error('timeout');
    };
    const button = (selector, label) => wait(() => all(selector).find(b =>
      !b.disabled && (!label || b.textContent.trim() === label)));
    const fill = (el, value) => {
      el.focus();
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    let step = 'freshProfile';
    let failed = false;
    const error = () => { failed = true; };
    window.addEventListener('error', error);
    window.addEventListener('unhandledrejection', error);
    try {
      const [pref, channels, partners, briefs, phone] = await Promise.all([
        host.providers.dispatchState(), api.channels(), api.partners(), api.briefs(), api.phoneLink('read'),
      ]);
      if (!pref.ok || pref.data.active !== false || pref.data.next !== false ||
          !channels.ok || channels.data.items.length !== 1 || channels.data.items[0].id !== 'general' ||
          !partners.ok || partners.data.items.length !== 4 || !briefs.ok || briefs.data.length ||
          !phone.ok || phone.data.enabled !== false || phone.data.writers?.length) return { step };
      step = 'noDemoMessages';
      const empty = await api.messages('general', null, 20);
      if (!empty.ok || empty.data.items.length) return { step };
      step = 'homeSidebar';
      const toggle = await button('.topbar .home-side-toggle');
      const side = await wait(() => find('.home-side:not([hidden])'));
      const rect = side.getBoundingClientRect();
      if (!find('.home-content > .rb-wrap') || Math.abs(rect.top - find('.topbar').getBoundingClientRect().bottom) > 1 ||
          Math.abs(rect.bottom - innerHeight) > 1 || !side.querySelector('[role="separator"]')) return { step };
      toggle.click();
      await wait(() => side.hidden && side.getBoundingClientRect().width === 0);
      step = 'homePicker';
      const html = document.documentElement;
      const glass = html.dataset.glass;
      const inFront = el => {
        const r = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
      };
      try {
        // CSS stacking cannot be checked with a synthetic click alone.
        html.dataset.glass = 'on';
        const chip = await button('.home-composer .effort-chip');
        chip.click();
        const pill = await button('.effort-chip-wrap .pc-pill');
        if (!inFront(pill)) return { step };
        pill.click();
        const model = await button('.effort-chip-wrap .pc-menu > button');
        if (!inFront(model)) return { step };
        model.click();
        const option = await button('.effort-chip-wrap .pc-sub-models [role="menuitemradio"]');
        if (!inFront(option)) return { step };
        chip.click();
        await wait(() => !find('.effort-chip-wrap .partner-card'));
      } finally {
        if (glass === undefined) delete html.dataset.glass;
        else html.dataset.glass = glass;
      }
      toggle.click();
      await wait(() => !side.hidden && side.getBoundingClientRect().width === rect.width);
      step = 'quota';
      await wait(() => all('.partner-grid .p-card .p-quota').length === 4);
      for (const card of all('.partner-grid .p-card .p-quota')) {
        card.scrollIntoView({ block: 'center', behavior: 'instant' });
        card.click();
        if (!card.querySelector('.p-quota-row') || !card.innerText.trim()) return { step };
      }
      step = 'createTeam';
      (await button('.home-wrap button', '+ 新建团队')).click();
      const name = '试用验收';
      fill(await wait(() => find('form.modal input.modal-input')), name);
      if (all('form.modal .target-chip.active').length !== 4) return { step };
      (await button('form.modal button[type=submit]')).click();
      step = 'openTeam';
      const box = await wait(() => find('.app[data-screen=team] .team-textarea'));
      step = 'verifyTeam';
      const teams = await api.channels();
      const team = teams.data.items.find(c => c.name === name && c.kind === 'team');
      if (!team || team.memberIds?.length !== 4 || !team.workspaceDir) return { step };
      step = 'teamQuota';
      const board = await wait(() => find('.team-quota-board'));
      if (board.open || !board.querySelector('.team-quota-sum')?.innerText.trim()) return { step };
      board.querySelector('summary').click();
      await wait(() => board.open && board.querySelectorAll('.team-quota-row').length === 4);
      const rows = [...board.querySelectorAll('.team-quota-row')];
      if (!team.memberIds.every(id => rows.some(r => r.dataset.partnerId === id &&
          r.querySelector('.team-quota-name')?.innerText.trim() && r.dataset.flag))) return { step };
      board.querySelector('summary').click();
      if (board.open) return { step };
      step = 'mention';
      fill(box, '@');
      const option = await button('.mention-menu .mention-item');
      const picked = option.querySelector('.mention-name').textContent;
      option.click();
      await wait(() => box.value.includes('@' + picked) && !find('.mention-menu'));
      step = 'noSend';
      if (!find('.team-composer .spot-tools > button.primary:disabled')) return { step };
      box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      const messages = await api.messages(team.id, null, 20);
      if (!messages.ok || messages.data.items.length || !box.value.includes('@' + picked)) return { step };
      step = 'settingsCategories';
      (await button('.topbar-settings')).click();
      const category = async id => {
        const tab = await button('[data-settings-category="' + id + '"]');
        if (!inFront(tab)) throw Error('Category obscured');
        tab.click();
        await wait(() => tab.getAttribute('aria-current') === 'page');
      };
      await category('personal');
      const bio = await wait(() => find('[data-testid=about-me-card] textarea[aria-label="关于我"]'));
      bio.scrollIntoView({ block: 'center', behavior: 'instant' });
      if (!inFront(bio) || bio.disabled || !host.aboutMe || find('.ps-list')) return { step };
      step = 'voiceConfirmCancel';
      await category('capabilities');
      if (find('[data-testid=about-me-card]')) return { step };
      const card = await wait(() => find('[data-testid=voice-model-card]'));
      card.scrollIntoView({ block: 'center', behavior: 'instant' });
      card.querySelector('.s-card-title').click();
      const model = await host.stt.status();
      if (!model.ok || typeof model.data.modelFound !== 'boolean') return { step };
      if (model.data.modelFound) {
        step = 'existingVoiceModel';
        await wait(() => card.querySelector('.pill.ok') && !card.querySelector('button'));
      } else {
        step = 'cancelVoiceDownload';
        (await button('[data-testid=voice-model-card] .btn', '下载模型')).click();
        (await button('.stt-dialog .btn:not(.primary)', '取消')).click();
        await wait(() => !find('.stt-dialog'));
      }
      step = 'briefSave';
      const select = await wait(() => find('select.cron-brief-channel:enabled'));
      await wait(() => [...select.options].some(o => o.value === team.id));
      select.scrollIntoView({ block: 'center', behavior: 'instant' });
      fill(select, team.id);
      await wait(() => select.value === team.id);
      const template = '只列已完成事项与下一步。';
      fill(await wait(() => find('.cron-brief-time-input:enabled')), '08:25');
      fill(await wait(() => find('.cron-brief textarea:enabled')), template);
      (await button('.cron-brief-add')).click();
      step = 'verifyBrief';
      const saved = await button('.cron-brief-row [role=switch][aria-checked=true]');
      const page = await api.briefs();
      const row = page.data.find(b => b.channelId === team.id);
      if (!row || row.time !== '08:25' || row.template !== template || !row.enabled || row.lastAt !== null) return { step };
      step = 'briefPause';
      saved.click();
      await wait(() => find('.cron-brief-row [role=switch][aria-checked=false]'));
      const paused = await api.briefs();
      if (!paused.ok || paused.data.length !== 1 || paused.data[0].enabled !== false || failed) return { step };
      // The fixture has an empty workspace and no credentials. Check the actual
      // settings, preload and service together, without ever enabling dispatch.
      const assigned = async () => (await api.channels()).data.items.find(c => c.id === team.id).memberIds;
      const roster = async () => (await api.partners()).data;
      step = 'settingsAccounts';
      await category('partners');
      const accounts = await wait(() => find('[data-testid=accounts-card]'));
      accounts.scrollIntoView({ block: 'center', behavior: 'instant' });
      if (!inFront(accounts) || !accounts.querySelector('[role=tab][aria-selected=true]') || find('.cron-brief')) return { step };
      step = 'pausePartner';
      const pause = await button('.ps-item .pa-actions button', '停用');
      pause.scrollIntoView({ block: 'center', behavior: 'instant' });
      if (!inFront(pause)) return { step };
      pause.click();
      const detail = await wait(() => find('.pa-inactive'));
      detail.querySelector('summary').click();
      await wait(async () => (await assigned()).length === 3);
      (await button('.pa-inactive button', '重新启用')).click();
      await wait(async () => (await assigned()).length === 4 && !find('.pa-inactive'));
      step = 'removeAndCancel';
      (await button('.ps-item .pa-remove')).click();
      (await button('.pa-confirm button', '取消')).click();
      await wait(() => !find('.pa-confirm'));
      if ((await assigned()).length !== 4) return { step };
      step = 'removeAll';
      for (let n = 4; n > 0; --n) {
        (await button('.ps-item .pa-remove')).click();
        const confirm = await button('.pa-confirm button', '确认移除');
        confirm.scrollIntoView({ block: 'center', behavior: 'instant' });
        if (!inFront(confirm)) return { step };
        confirm.click();
        await wait(() => all('.ps-item').length === n - 1 && !find('.pa-confirm'));
      }
      const inactive = await roster();
      if (inactive.items.length || inactive.inactive?.length !== 4 ||
          inactive.inactive.some(row => row.state !== 'removed') || (await assigned()).length) return { step };
      step = 'emptyRoster';
      (await button('.dock button', '大厅')).click();
      const manage = await button('.home-composer .pa-empty button', '管理伙伴');
      if (find('.home-composer .effort-chip, .home-composer .target-chip, .partner-grid .p-card') ||
          !find('.home-composer button.primary:disabled') || !find('.home-composer textarea:enabled')) return { step };
      manage.click();
      step = 'restorePartner';
      const list = await wait(() => find('.pa-inactive'));
      if (!list.open) list.querySelector('summary').click();
      (await button('.pa-inactive button', '加回伙伴')).click();
      await wait(() => all('.ps-item').length === 1);
      if ((await roster()).items.length !== 1 || (await assigned()).length || failed) return { step };
      const end = await host.providers.dispatchState();
      if (!end.ok || end.data.active || end.data.next) return { step };
      return { ok: true, existingVoiceModel: model.data.modelFound };
    } catch {
      return { step };
    } finally {
      window.removeEventListener('error', error);
      window.removeEventListener('unhandledrejection', error);
    }
  })()`);
  if (!result?.ok) {
    console.log(JSON.stringify({ trialFlows: false, step: result?.step }));
    throw Error('Packaged flow check failed');
  }
  if (readdirSync(workspace).length !== 1) throw Error('Unexpected workspace');
  console.log(JSON.stringify({ trialFlows: true, homeSidebar: true, homePicker: true, quotaCards: 4, teamCreated: true, mentionWithoutSend: true,
    settingsCategories: true, aboutMe: true, settingsAccounts: true,
    partnerAccess: true, zeroPartners: true, teamQuotaExpanded: true, existingVoiceModel: result.existingVoiceModel,
    voiceDownloadCancelled: !result.existingVoiceModel, briefSavedAndPaused: true }));
}

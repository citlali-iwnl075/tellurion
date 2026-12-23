import { fireEvent, render, screen, cleanup } from '@testing-library/react';
import { afterEach, it, expect, vi } from 'vitest';
import { I18nProvider } from '@/i18n';
import { UpdatesCard } from '@/components/UpdatesCard';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
it('shows the separate program switch, status, versions and per-program action without a release feed',async () => {
  const check = vi.fn(async () => true), setAutomatic = vi.fn(async () => true);
  const onChange = () => () => {};
  vi.stubGlobal('tellurion',{
    updates:{state:async () => ({phase:'unconfigured',automatic:false}), onChange},
    programUpdates:{state:async () => ({automatic:true,rows:{
      claude:{phase:'paused',checked:1},codex:{phase:'updated',version:'1.2.3'},gemini:{phase:'updating'},
    }}),check,setAutomatic,onChange},
  });
  render(<I18nProvider locale="zh-CN"><UpdatesCard /></I18nProvider>);
  expect(await screen.findByText('Codex · 1.2.3')).toBeTruthy();
  expect(screen.getByText(/已暂停自动更新/)).toBeTruthy();
  const toggle = screen.getByRole('switch',{name:'自动检查并更新伙伴程序'});
  expect(toggle.querySelector(':scope > span')).toBeTruthy();
  expect(toggle.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(toggle);
  expect(setAutomatic).toHaveBeenCalledWith(false);
  fireEvent.click(screen.getByRole('button',{name:'Codex 检查并更新'}));
  fireEvent.click(screen.getByRole('button',{name:'Antigravity CLI 检查并更新'}));
  expect(check.mock.calls).toEqual([['codex']]);
});

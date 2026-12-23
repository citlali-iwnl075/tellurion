import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { I18nProvider } from '@/i18n';
import { PARTNERS } from '@/mock/data';
import { PartnerSettingsList } from '@/components/PartnerSettings';
import { resetPartnerSettings, resolvePartner } from '@/lib/partnerSettings';

const claude = PARTNERS.find((p) => p.id === 'claude')!;

describe('PartnerSettingsList', () => {
  beforeEach(() => {
    localStorage.clear();
    resetPartnerSettings();
  });
  afterEach(cleanup);

  function open() {
    render(
      <I18nProvider locale="zh-CN">
        <PartnerSettingsList />
      </I18nProvider>,
    );
  }
  const openName = () => fireEvent.click(screen.getByRole('button', { name: '改Claude的昵称' }));

  it('renames a partner from its name', () => {
    open();
    openName();
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '克克' } });
    fireEvent.click(screen.getByRole('button', { name: '完成' }));
    expect(resolvePartner(claude).nickname).toBe('克克');
    expect(screen.getByRole('button', { name: '改克克的昵称' })).toBeTruthy();
  });

  it('sets the default model, which teams start from', () => {
    open();
    fireEvent.change(screen.getByRole('combobox', { name: 'Claude的模型' }), { target: { value: 'sonnet' } });
    expect(resolvePartner(claude).model).toBe('sonnet');
    expect(resolvePartner(claude, 'any-team').model).toBe('sonnet');
  });

  it('restores the original settings', () => {
    open();
    openName();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '克克' } });
    fireEvent.blur(screen.getByRole('textbox'));
    fireEvent.click(screen.getByRole('button', { name: '恢复默认设置' }));
    expect(resolvePartner(claude).nickname).toBe('Claude');
  });
});

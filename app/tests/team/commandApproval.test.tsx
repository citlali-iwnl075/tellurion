import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { I18nProvider } from '@/i18n';
import { ApprovalCard } from '@/screens/team/TeamDrawer';
import { approvalSummary } from '../../../protocol/providers.mjs';

afterEach(cleanup);

it('shows literal command and explanation even when the generic approval omits operation', () => {
  const command = 'echo **literal** [url](https://example.org)\n' + 'x'.repeat(640);
  const description = '[label](https://example.org) <i>text</i>';
  const summary = approvalSummary('Bash', { command, description }, { cwd: 'D:/project' });
  const a = { id: 'fba050b8-e9a8-4ed2-89d3-40ce58cc4a55', partnerId: 'claude', summary, resourceVersion: 'v1', expiresAt: Date.now() + 60000 };
  const { container } = render(<I18nProvider locale="zh-CN"><ApprovalCard a={a} partners={[]} /></I18nProvider>);
  expect(container.querySelector('.q-card-head code')?.textContent?.trim()).toBe('#fba050b8');
  const body = container.querySelector('.q-card-text')!;
  expect(body.textContent).toBe(summary);
  expect(body.textContent).toContain(command);
  expect(body.textContent).toContain(description);
  expect(body.querySelector('a, strong, i, img')).toBeNull();
});

import { describe, expect, it } from 'vitest';
import {
  cliEnv,
  findUpdreamCli,
  parseEnvelope,
  redactKey,
  resultUrls,
  stripSecrets,
  summarizeStatus,
  taskStatus,
  updreamCredits,
} from '../../src/shared/batch8/updreamCore';
import { normalizeUpdreamKey, parseUpdreamConfig, updreamKeyHint } from '../../src/shared/batch8/updream';

const KEY = 'sk-abcdefghijklmnop1234';

describe('updream config helpers', () => {
  it('accepts only sk- keys and never shows them whole', () => {
    expect(normalizeUpdreamKey(` ${KEY} `)).toBe(KEY);
    expect(normalizeUpdreamKey('abc')).toBeNull();
    expect(normalizeUpdreamKey('sk-short')).toBeNull();
    expect(updreamKeyHint(KEY)).toBe('sk-ab…1234');
  });

  it('treats a missing key as off', () => {
    expect(parseUpdreamConfig(JSON.stringify({ enabled: true }))).toEqual({
      enabled: false,
      apiKey: undefined,
      cliPath: undefined,
    });
    expect(parseUpdreamConfig('not json')).toEqual({ enabled: false });
    expect(parseUpdreamConfig(JSON.stringify({ enabled: true, apiKey: KEY })).enabled).toBe(true);
  });
});

describe('output helpers', () => {
  it('redacts the key from arbitrary text', () => {
    expect(redactKey(`bad ${KEY} key`, KEY)).toBe('bad sk-ab…1234 key');
    expect(redactKey('nothing', '')).toBe('nothing');
  });

  it('parses the CLI JSON envelope', () => {
    expect(parseEnvelope('oops', 1)).toMatchObject({ ok: false, code: 'CLI_OUTPUT' });
    expect(
      parseEnvelope('{"schema":"updream.cli/v1","ok":true,"data":{"user":{"name":"小明"}}}', 0)
    ).toEqual({ ok: true, data: { user: { name: '小明' } } });
    const failed = parseEnvelope(`{"ok":false,"error":{"code":"AUTH_INVALID","message":"bad ${KEY}"}}`, 3);
    expect(failed).toMatchObject({ ok: false, code: 'AUTH_INVALID' });
  });

  it('drops the user shell Updream settings', () => {
    const env = cliEnv(
      { PATH: '/bin', UPDREAM_API_KEY: 'sk-old', UPDREAM_PROJECT: '1', UPDREAM_COLOR: 'x' },
      KEY,
      '/h'
    );
    expect(env).toEqual({ PATH: '/bin', UPDREAM_API_KEY: KEY, HOME: '/h', USERPROFILE: '/h' });
  });

  it('only exports numeric available and frozen counters and keeps zero', () => {
    const data = {
      api_key: KEY,
      user: { phone: 'hidden' },
      credits: { temporary_credits: 100, frozen_credits: 4, balance_credits: '0' },
    };
    expect(updreamCredits(data)).toEqual({ available: 0, frozen: 4 });
    expect(summarizeStatus(data).credits).toBe('0');
    expect(updreamCredits({ credits: { balance_credits: KEY } }).available).toBeUndefined();
  });

  it('finds account and credits', () => {
    expect(summarizeStatus({ user: { nickname: 'x', api_key: 'sk-…' }, credits: { balance: 120 } })).toEqual({
      account: 'x',
      credits: '120',
    });
  });

  it('strips credential fields', () => {
    expect(stripSecrets({ api_key: KEY, token: 't', nested: { note: `k=${KEY}` } }, KEY)).toEqual({
      nested: { note: 'k=sk-ab…1234' },
    });
  });

  it('does not pass unrelated secrets to the child or expose them in summaries', () => {
    expect(cliEnv({ OTHER_API_KEY: 'private', AUTH_TOKEN: 'private', PATH: '/bin' }, KEY, '/h'))
      .toEqual({ PATH: '/bin', UPDREAM_API_KEY: KEY, HOME: '/h', USERPROFILE: '/h' });
    expect(summarizeStatus({ secret: { name: 'private' }, credits: { balance_credits: KEY } }))
      .toEqual({ account: undefined, credits: undefined });
    expect(stripSecrets({ 'api-key': 'private', nested: { authorization: 'private' } }, KEY)).toEqual({ nested: {} });
  });

  it('collects https result links only', () => {
    expect(
      resultUrls({
        task: { result_urls: ['https://a/1.png', 'http://b/2.png'] },
        node: { result_url: 'https://a/1.png' },
      })
    ).toEqual(['https://a/1.png']);
  });

  it('reads the task status from the task or the nested task object', () => {
    expect(taskStatus({ status: 'running' })).toBe('running');
    expect(taskStatus({ task: { status: 'succeeded' } })).toBe('succeeded');
    expect(taskStatus({})).toBeUndefined();
  });
});

const exists = (files: string[]) => (file: string) => files.includes(file);

describe('findUpdreamCli', () => {
  it('uses the configured absolute path only', () => {
    expect(findUpdreamCli('D:\\tools\\updream.exe', {}, exists(['D:\\tools\\updream.exe']), 'win32')).toBe(
      'D:\\tools\\updream.exe'
    );
    expect(findUpdreamCli('updream.exe', {}, () => true, 'win32')).toBeUndefined();
  });

  it('falls back to PATH, then the tutorial folder', () => {
    const home = '/home/u';
    const inBin = '/home/u/bin/updream';
    expect(findUpdreamCli(undefined, { Path: 'D:\\tools;D:\\other' }, exists(['D:\\tools\\updream.exe']), 'win32')).toBe('D:\\tools\\updream.exe');
    expect(findUpdreamCli(undefined, { PATH: '', HOME: home }, exists([inBin]), 'linux')).toBe(inBin);
  });

  it('does not find anything without a positive exists probe', () => {
    expect(findUpdreamCli(undefined, { PATH: '/usr/bin', HOME: '/home/u' }, undefined, 'linux')).toBeUndefined();
  });
});

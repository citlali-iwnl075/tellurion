import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { startLocal } from '../../protocol/local.mjs';
import { serviceExe } from './support/exe.mjs';

test('program lease is exclusive, token-bound, and usable before dispatch is enabled', async t => {
  const dir = await mkdtemp(fileURLToPath(new URL('../target/lease-', import.meta.url)));
  let client;
  t.after(async () => {
    await client?.stop();
    await rm(dir, { recursive:true, maxRetries:5, force:true });
  });
  client = await startLocal(serviceExe(),dir);
  const a = randomUUID(), b = randomUUID();
  const lock = (partner,token,acquire) =>
    client.request('/v1/internal/program-update','POST',{partner,token,acquire});
  assert.equal(await lock('unknown',a,true),false);
  assert.equal(await lock('codex',a,true),true);
  assert.equal(await lock('claude',b,true),true);
  assert.equal(await lock('codex',b,false),false);
  assert.equal(await lock('codex',b,true),false);
  assert.equal(await lock('codex',a,false),true);
  assert.equal(await lock('codex',b,true),true);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startLocal } from '../../protocol/local.mjs';
import { serviceExe } from './support/exe.mjs';

test('quota holds can be listed and released only by exact match', async t => {
  const dir = await mkdtemp(join(tmpdir(),'tellurion-limit-'));
  let client;
  t.after(async () => {
    await client?.stop();
    await rm(dir, { recursive:true, maxRetries:5, force:true });
  });
  client = await startLocal(serviceExe(),dir);
  assert.deepEqual(await client.request('/v1/internal/partner-limits'),[]);
  const release = body => client.request('/v1/internal/partner-limits/release','POST',body);
  assert.equal(await release({partnerId:'claude',until:1,version:1}),false);
  await assert.rejects(release({partnerId:'claude'}));
});

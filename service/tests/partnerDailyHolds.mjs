import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startLocal } from '../../protocol/local.mjs';
import { serviceExe } from './support/exe.mjs';

// S402: POST /v1/internal/partner-daily-holds against the real service binary.
// The list lives in a connection-local temp table (not persisted): a fresh service starts
// empty and every request replaces the previous list wholesale.
test('S402 partner daily holds: full-list replace, validation, empty release', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tellurion-daily-holds-'));
  let client;
  t.after(async () => {
    await client?.stop();
    await rm(dir, { recursive: true, maxRetries: 5, force: true });
  });
  // --demo seeds the demo partners (claude / codex / gemini / deepseek).
  client = await startLocal(serviceExe(), dir, { demo: true });
  const post = body => client.request('/v1/internal/partner-daily-holds', 'POST', body);
  const hour = 3_600_000;
  const now = Date.now();
  const until = now + 12 * hour;

  // A fresh service starts empty: an empty list is accepted and releases everybody.
  assert.equal(await post({ holds: [] }), 0);

  // Complete list for two known partners → the stored count comes back.
  assert.equal(
    await post({
      holds: [
        { partnerId: 'claude', until },
        { partnerId: 'codex', until: until + hour },
      ],
    }),
    2
  );
  // Wholesale replacement: only codex remains, and the response is the new count.
  assert.equal(await post({ holds: [{ partnerId: 'codex', until: until + hour }] }), 1);
  // Empty list again releases everyone.
  assert.equal(await post({ holds: [] }), 0);

  // Seed a valid list so the rejected batches below have an old list to protect.
  assert.equal(await post({ holds: [{ partnerId: 'claude', until }] }), 1);

  const bad = [
    ['extra top-level field', { holds: [], extra: 1 }],
    ['extra per-entry field', { holds: [{ partnerId: 'claude', until, extra: 1 }] }],
    ['unknown partnerId', { holds: [{ partnerId: 'nobody', until }] }],
    ['unknown mixed with valid', { holds: [{ partnerId: 'codex', until }, { partnerId: 'nobody', until }] }],
    ['duplicate partnerId', { holds: [{ partnerId: 'claude', until }, { partnerId: 'claude', until: until + 1 }] }],
    ['until earlier than now', { holds: [{ partnerId: 'claude', until: now - 1 }] }],
    ['until later than 26h', { holds: [{ partnerId: 'claude', until: now + 26 * hour + 1_000 }] }],
    ['until not an integer', { holds: [{ partnerId: 'claude', until: 1.5 }] }],
    ['until not a safe integer', { holds: [{ partnerId: 'claude', until: 9_007_199_254_740_992 }] }],
    ['until as string', { holds: [{ partnerId: 'claude', until: String(until) }] }],
    ['missing partnerId', { holds: [{ until }] }],
    ['holds not an array', { holds: 'nope' }],
    ['missing holds', {}],
  ];
  for (const [name, body] of bad) {
    const err = await post(body).then(
      () => null,
      e => e
    );
    assert.ok(err, `${name}: expected rejection`);
    assert.equal(err.status, 400, `${name}: status`);
    assert.equal(err.message, 'INVALID', `${name}: code`);
  }

  // Rejected batches left the old list alone: a good replacement right after still works,
  // and an empty list still releases everybody.
  assert.equal(await post({ holds: [{ partnerId: 'gemini', until: until + 2 * hour }] }), 1);
  assert.equal(await post({ holds: [] }), 0);
});

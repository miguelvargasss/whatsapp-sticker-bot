import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUsageLimiter } from '../src/usageLimiter.js';

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'sticker-limit-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filePath = join(directory, 'data', 'usage.json');
  let time = 1_000_000;
  const config = { filePath, now: () => time, windowMs: 100_000, cooldownMs: 10_000, ...options };
  const limiter = await createUsageLimiter(config);
  return { limiter, config, filePath, advance(ms) { time += ms; } };
}

test('usuario tiene espera y cuota global entre grupos, incluso al reiniciar', async (t) => {
  const f = await fixture(t, { userDailyLimit: 2 });
  assert.deepEqual(await f.limiter.consume({ userId: 'person-id-123', groupId: 'group1' }), { allowed: true });
  assert.deepEqual(await f.limiter.consume({ userId: 'person-id-123', groupId: 'group2' }), {
    allowed: false, reason: 'cooldown', retryAfterMs: 10_000
  });
  f.advance(10_000);
  assert.equal((await f.limiter.consume({ userId: 'person-id-123', groupId: 'group2' })).allowed, true);
  const restarted = await createUsageLimiter(f.config);
  assert.deepEqual(await restarted.consume({ userId: 'person-id-123', groupId: 'group3' }), {
    allowed: false, reason: 'user_daily', retryAfterMs: 90_000
  });
  f.advance(90_000);
  assert.equal((await restarted.consume({ userId: 'person-id-123', groupId: 'group3' })).allowed, true);
  const stored = await readFile(f.filePath, 'utf8');
  assert.equal(stored.includes('person-id-123'), false);
  assert.equal(stored.includes('group3'), false);
});

test('la cuota del grupo es compartida y expira en su ventana móvil', async (t) => {
  const f = await fixture(t, { groupLimit: 2, groupWindowMs: 25_000, cooldownMs: 0 });
  assert.equal((await f.limiter.consume({ userId: 'one', groupId: 'group' })).allowed, true);
  assert.equal((await f.limiter.consume({ userId: 'two', groupId: 'group' })).allowed, true);
  assert.deepEqual(await f.limiter.consume({ userId: 'three', groupId: 'group' }), {
    allowed: false, reason: 'group_daily', retryAfterMs: 25_000
  });
  assert.equal((await f.limiter.consume({ userId: 'three', groupId: 'other' })).allowed, true);
  f.advance(25_000);
  assert.equal((await f.limiter.consume({ userId: 'three', groupId: 'group' })).allowed, true);
});

test('el grupo permite 80 solicitudes por 6 horas sin reiniciar la cuota diaria del usuario', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'sticker-six-hour-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let time = 100_000_000;
  const config = { filePath: join(directory, 'usage.json'), now: () => time, cooldownMs: 0 };
  let limiter = await createUsageLimiter(config);
  // El primer usuario agota sus diez solicitudes de 24 horas.
  for (let i = 0; i < 10; i++) {
    assert.equal((await limiter.consume({ userId: 'one', groupId: 'group' })).allowed, true);
  }
  assert.deepEqual(await limiter.consume({ userId: 'one', groupId: 'group' }), {
    allowed: false, reason: 'user_daily', retryAfterMs: 24 * 60 * 60 * 1000
  });
  for (let i = 0; i < 70; i++) {
    assert.equal((await limiter.consume({ userId: `user-${i}`, groupId: 'group' })).allowed, true);
  }
  limiter = await createUsageLimiter(config);
  assert.deepEqual(await limiter.consume({ userId: 'extra', groupId: 'group' }), {
    allowed: false, reason: 'group_daily', retryAfterMs: 6 * 60 * 60 * 1000
  });
  time += 6 * 60 * 60 * 1000 - 1;
  assert.deepEqual(await limiter.consume({ userId: 'extra', groupId: 'group' }), {
    allowed: false, reason: 'group_daily', retryAfterMs: 1
  });
  time += 1;
  assert.equal((await limiter.consume({ userId: 'extra', groupId: 'group' })).allowed, true);
  assert.deepEqual(await limiter.consume({ userId: 'one', groupId: 'group' }), {
    allowed: false, reason: 'user_daily', retryAfterMs: 18 * 60 * 60 * 1000
  });
  time += 18 * 60 * 60 * 1000;
  assert.equal((await limiter.consume({ userId: 'one', groupId: 'group' })).allowed, true);
});

test('solicitudes simultáneas no sobrepasan la cuota', async (t) => {
  const f = await fixture(t, { userDailyLimit: 2, cooldownMs: 0 });
  const results = await Promise.all(Array.from({ length: 10 }, () =>
    f.limiter.consume({ userId: 'one', groupId: 'group' })));
  assert.equal(results.filter((result) => result.allowed).length, 2);
  assert.equal(results.filter((result) => result.reason === 'user_daily').length, 8);
});

test('no reinicia silenciosamente las cuotas si el archivo está corrupto', async (t) => {
  const f = await fixture(t);
  await f.limiter.consume({ userId: 'one', groupId: 'group' });
  await writeFile(f.filePath, '{malformed');
  await assert.rejects(createUsageLimiter(f.config));
});

import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const DAY_MS = 24 * 60 * 60 * 1000;
const GROUP_WINDOW_MS = 6 * 60 * 60 * 1000;
const hashId = (id) => createHash('sha256').update(id).digest('hex');

function validateCounts(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} debe ser un entero positivo`);
  }
}

function parseState(text) {
  const state = JSON.parse(text);
  if (!state || state.version !== 1 || !state.users || !state.groups ||
      typeof state.users !== 'object' || Array.isArray(state.users) ||
      typeof state.groups !== 'object' || Array.isArray(state.groups)) {
    throw new Error('Archivo de límites inválido');
  }
  for (const records of [state.users, state.groups]) {
    for (const [key, timestamps] of Object.entries(records)) {
      if (!/^[a-f0-9]{64}$/.test(key) || !Array.isArray(timestamps) ||
          !timestamps.every((time) => Number.isSafeInteger(time) && time >= 0)) {
        throw new Error('Archivo de límites inválido');
      }
    }
  }
  return state;
}

function prune(records, cutoff) {
  return Object.fromEntries(Object.entries(records).flatMap(([id, timestamps]) => {
    const active = timestamps.filter((time) => time > cutoff).sort((a, b) => a - b);
    return active.length ? [[id, active]] : [];
  }));
}

/**
 * Cuotas en una ventana móvil. Cada solicitud aceptada consume cuota antes
 * de procesarse, incluso si la conversión falla. Usar un solo proceso por archivo.
 */
export async function createUsageLimiter({
  filePath = join(process.cwd(), 'data', 'usage.json'),
  userDailyLimit = 10,
  groupLimit = 80,
  cooldownMs = 60_000,
  windowMs = DAY_MS,
  groupWindowMs = GROUP_WINDOW_MS,
  now = Date.now
} = {}) {
  validateCounts(userDailyLimit, 'userDailyLimit');
  validateCounts(groupLimit, 'groupLimit');
  validateCounts(windowMs, 'windowMs');
  validateCounts(groupWindowMs, 'groupWindowMs');
  if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 0 || cooldownMs > windowMs) {
    throw new TypeError('cooldownMs debe estar entre 0 y windowMs');
  }
  if (typeof now !== 'function') throw new TypeError('now debe ser una función');

  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  let state;
  try {
    state = parseState(await readFile(filePath, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    state = { version: 1, users: {}, groups: {} };
  }

  async function save(nextState) {
    const tempPath = `${filePath}.${randomUUID()}.tmp`;
    try {
      await writeFile(tempPath, JSON.stringify(nextState), { mode: 0o600, flag: 'wx' });
      await rename(tempPath, filePath);
    } finally {
      await rm(tempPath, { force: true });
    }
  }

  // La cadena serializa la lectura, la decisión y la escritura de cada reserva.
  let pending = Promise.resolve();
  function consume({ userId, groupId }) {
    const task = pending.then(async () => {
      if (typeof userId !== 'string' || !userId || typeof groupId !== 'string' || !groupId) {
        throw new TypeError('userId y groupId son obligatorios');
      }
      const current = now();
      if (!Number.isSafeInteger(current) || current < 0) throw new Error('Hora inválida');
      const next = {
        version: 1,
        users: prune(state.users, current - windowMs),
        groups: prune(state.groups, current - groupWindowMs)
      };
      const userKey = hashId(userId);
      const groupKey = hashId(groupId);
      const userTimes = next.users[userKey] || [];
      const groupTimes = next.groups[groupKey] || [];

      if (userTimes.length >= userDailyLimit) {
        return { allowed: false, reason: 'user_daily', retryAfterMs: Math.max(1, userTimes[userTimes.length - userDailyLimit] + windowMs - current) };
      }
      if (groupTimes.length >= groupLimit) {
        return { allowed: false, reason: 'group_daily', retryAfterMs: Math.max(1, groupTimes[groupTimes.length - groupLimit] + groupWindowMs - current) };
      }
      const lastTime = userTimes.at(-1);
      if (lastTime !== undefined && current - lastTime < cooldownMs) {
        return { allowed: false, reason: 'cooldown', retryAfterMs: Math.max(1, lastTime + cooldownMs - current) };
      }

      next.users[userKey] = [...userTimes, current];
      next.groups[groupKey] = [...groupTimes, current];
      await save(next);
      state = next;
      return { allowed: true };
    });
    pending = task.catch(() => {});
    return task;
  }
  return { consume };
}

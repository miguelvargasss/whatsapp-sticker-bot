import test from 'node:test';
import assert from 'node:assert/strict';
import { createPairingManager, hasIncompletePairing, parsePairingPhone, resetIncompletePairing } from '../src/pairing.js';

test('restablece y guarda una vinculación incompleta antes de reconectar', async () => {
  const creds = { pairingCode: 'TEMP1234', me: { id: '123@s.whatsapp.net' }, registered: false, noiseKey: { private: 'keep' } };
  let release;
  let saved = false;
  const pending = resetIncompletePairing(creds, () => new Promise((resolve) => { release = () => { saved = true; resolve(); }; }));
  assert.equal(hasIncompletePairing(creds), false);
  assert.equal(creds.me, undefined);
  assert.equal(creds.pairingCode, undefined);
  assert.deepEqual(creds.noiseKey, { private: 'keep' });
  assert.equal(saved, false);
  release();
  assert.equal(await pending, true);
  assert.equal(saved, true);
});

test('nunca borra credenciales de una sesión registrada o con cuenta vinculada', async () => {
  for (const creds of [
    { pairingCode: 'OLD', me: { id: '123@s.whatsapp.net' }, registered: true },
    { pairingCode: 'OLD', me: { id: '123@s.whatsapp.net' }, registered: false, account: { id: 'linked' } },
    { me: { id: '123@s.whatsapp.net' }, registered: false },
    { pairingCode: 'OLD', registered: false },
    { pairingCode: 'OLD', me: { id: '123@s.whatsapp.net' } }
  ]) {
    const before = structuredClone(creds);
    assert.equal(hasIncompletePairing(creds), false);
    assert.equal(await resetIncompletePairing(creds, () => assert.fail('No debe guardar')), false);
    assert.deepEqual(creds, before);
  }
});

test('no continúa la recuperación si no se pueden guardar las credenciales', async () => {
  const creds = { pairingCode: 'TEMP', me: { id: '123@s.whatsapp.net' }, registered: false };
  await assert.rejects(resetIncompletePairing(creds, async () => { throw new Error('disco no disponible'); }), /disco no disponible/);
});

test('valida el número internacional sin símbolos', () => {
  assert.equal(parsePairingPhone(undefined), null);
  assert.equal(parsePairingPhone(''), null);
  assert.equal(parsePairingPhone('51987654321'), '51987654321');
  for (const invalid of ['+51987654321', '51987 654321', '051987654321', '123', '1234567890123456']) {
    assert.throws(() => parsePairingPhone(invalid), /PAIRING_PHONE/);
  }
});

test('sin número conserva el QR local y no solicita un código', async () => {
  const rendered = [];
  const manager = createPairingManager({ phone: null, isRegistered: () => false, renderQr: (qr) => rendered.push(qr) });
  const sock = { requestPairingCode: () => { throw new Error('No debe solicitar código'); } };
  await manager.handleQr(sock, 'qr1');
  await manager.handleQr(sock, 'qr2');
  assert.deepEqual(rendered, ['qr1', 'qr2']);
});

test('el modo QR de Railway tiene prioridad sobre el número configurado', async () => {
  const rendered = [];
  const sock = { requestPairingCode: () => assert.fail('No debe solicitar código') };
  const manager = createPairingManager({ phone: '51987654321', qrAsText: true, isRegistered: () => false, renderQr: (qr) => rendered.push(qr) });
  await manager.handleQr(sock, 'qr1');
  await manager.handleQr(sock, 'qr2');
  assert.deepEqual(rendered, ['qr1', 'qr2']);
});

test('solicita un solo código por conexión aunque lleguen varios QR', async () => {
  let resolveRequest;
  const logs = [];
  const numbers = [];
  const sock = { requestPairingCode: (phone) => { numbers.push(phone); return new Promise((resolve) => { resolveRequest = resolve; }); } };
  const manager = createPairingManager({ phone: '51987654321', isRegistered: () => false, renderQr: () => assert.fail('No debe mostrar QR'), log: (line) => logs.push(line), now: () => 100_000 });
  const first = manager.handleQr(sock, 'qr');
  await manager.handleQr(sock, 'another-qr');
  assert.deepEqual(numbers, ['51987654321']);
  resolveRequest('ABCD1234');
  await first;
  await manager.handleQr(sock, 'third-qr');
  assert.deepEqual(numbers, ['51987654321']);
  assert.equal(logs[0], 'Código de vinculación: ABCD1234');
  assert.equal(logs.join(' ').includes('51987654321'), false);
});

test('no solicita código si ya hay sesión y limita solicitudes tras reconectar', async () => {
  let registered = true;
  let time = 100_000;
  const codes = [];
  const first = { requestPairingCode: async () => { codes.push(1); return 'CODE0001'; } };
  const second = { requestPairingCode: async () => { codes.push(2); return 'CODE0002'; } };
  const manager = createPairingManager({ phone: '51987654321', isRegistered: () => registered, renderQr: () => assert.fail(), log: () => {}, now: () => time });
  await manager.handleQr(first, 'qr');
  assert.equal(codes.length, 0);
  registered = false;
  await manager.handleQr(first, 'qr');
  manager.close(first);
  await manager.handleQr(second, 'qr');
  assert.deepEqual(codes, [1]);
  time += 90_000;
  await manager.handleQr(second, 'qr');
  assert.deepEqual(codes, [1, 2]);
});

test('no muestra código obsoleto si se cierra la conexión ni filtra errores', async () => {
  let resolveRequest;
  const logs = [];
  const errors = [];
  const sock = { requestPairingCode: () => new Promise((resolve) => { resolveRequest = resolve; }) };
  const manager = createPairingManager({ phone: '51987654321', isRegistered: () => false, renderQr: () => assert.fail(), log: (line) => logs.push(line), reportError: (line) => errors.push(line) });
  const pending = manager.handleQr(sock, 'qr');
  manager.close(sock);
  resolveRequest('EXPIRED');
  await pending;
  assert.deepEqual(logs, []);
  assert.deepEqual(errors, []);
});

test('informa fallo sin mostrar el número ni detalles internos', async () => {
  const errors = [];
  const sock = { requestPairingCode: async () => { throw new Error('secret 51987654321'); } };
  const manager = createPairingManager({ phone: '51987654321', isRegistered: () => false, renderQr: () => assert.fail(), reportError: (line) => errors.push(line) });
  await manager.handleQr(sock, 'qr');
  assert.match(errors[0], /No se pudo obtener/);
  assert.equal(errors[0].includes('51987654321'), false);
});

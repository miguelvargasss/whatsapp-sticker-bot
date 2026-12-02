import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createMessageHandler } from '../src/messageHandler.js';

const group = '123@g.us';
const user = '1234@s.whatsapp.net';
const direct = (overrides = {}) => ({
  key: { remoteJid: group, participant: user, id: 'message', ...overrides },
  message: { videoMessage: { caption: '!sticker', fileLength: 3 } }
});
const event = (msg, type = 'notify') => ({ messages: [msg], type });

function harness(overrides = {}) {
  const sent = [];
  const consumed = [];
  const downloaded = [];
  const processed = [];
  const sock = { user: { id: user }, sendMessage: async (...args) => { sent.push(args); return { key: { id: 'status-id', remoteJid: group, fromMe: true } }; }, updateMediaMessage() {} };
  const limiter = { consume: async (request) => { consumed.push(request); return { allowed: true }; } };
  const download = async (...args) => { downloaded.push(args); return Readable.from([Buffer.from('abc')]); };
  const processVideo = async (...args) => { processed.push(args); return { stickerBuffer: Buffer.from('sticker'), audioBuffer: null }; };
  const stickerRequests = [];
  const sendSticker = async (socket, jid, options) => {
    stickerRequests.push({ socket, jid, ...options });
    await socket.sendMessage(jid, { sticker: options.stickerBuffer }, { quoted: options.quoted });
  };
  const handle = createMessageHandler({ sock, limiter, download, processVideo, sendSticker, logger: {}, groupId: group, maxBytes: 10, maxConcurrent: 1, ...overrides });
  return { handle, sent, consumed, downloaded, processed, stickerRequests };
}

test('ignora privados, otros grupos y eventos de historial', async () => {
  const h = harness();
  await h.handle(event(direct({ remoteJid: '123@s.whatsapp.net' })));
  await h.handle(event(direct({ remoteJid: '456@g.us' })));
  await h.handle(event(direct(), 'append'));
  assert.equal(h.consumed.length, 0);
  assert.equal(h.downloaded.length, 0);
  assert.equal(h.sent.length, 0);
});

test('procesa solicitudes de la cuenta vinculada con su propia identidad', async () => {
  const h = harness();
  await h.handle(event(direct({ fromMe: true, participant: undefined })));
  assert.deepEqual(h.consumed, [{ userId: user, groupId: group }]);
  assert.equal(h.processed.length, 1);
});

test('ignora solicitudes propias cuando no hay identidad de cuenta', async () => {
  const sock = { sendMessage: async () => { throw new Error('No debe responder'); } };
  const h = harness({ sock });
  await h.handle(event(direct({ fromMe: true, participant: undefined })));
  assert.equal(h.consumed.length, 0);
  assert.equal(h.processed.length, 0);
});

test('explica cómo usar comandos sin video sin consumir cuota y limita avisos repetidos', async () => {
  const h = harness();
  const msg = { key: { remoteJid: group, participant: user }, message: { conversation: '/sticker' } };
  await h.handle(event(msg));
  await h.handle(event(msg));
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0][1].text, /Envía un video/);
  assert.equal(h.consumed.length, 0);
  assert.equal(h.processed.length, 0);
});

test('procesa video directo y responde al mensaje del grupo', async () => {
  const h = harness();
  const msg = direct();
  await h.handle(event(msg));
  assert.deepEqual(h.consumed, [{ userId: user, groupId: group }]);
  assert.equal(h.downloaded[0][0], msg);
  assert.equal(h.downloaded[0][1], 'stream');
  assert.deepEqual(h.processed[0], [Buffer.from('abc'), 8]);
  assert.deepEqual(h.sent, [
    [group, { text: 'Generando....' }, { quoted: msg }],
    [group, { sticker: Buffer.from('sticker') }, { quoted: msg }],
    [group, { text: 'Sticker creado correctamente', edit: { id: 'status-id', remoteJid: group, fromMe: true } }]
  ]);
});

test('envía el sticker y el audio juntos, sin nota de voz separada', async () => {
  const sound = Buffer.from('audio');
  const h = harness({ processVideo: async () => ({ stickerBuffer: Buffer.from('sticker'), audioBuffer: sound }) });
  const msg = direct();
  await h.handle(event(msg));
  assert.equal(h.stickerRequests.length, 1);
  assert.equal(h.stickerRequests[0].audioBuffer, sound);
  assert.equal(h.stickerRequests[0].quoted, msg);
  assert.equal(h.sent.length, 3);
  assert.equal(h.sent.some(([, content]) => content.audio), false);
});

test('extrae el video citado por el comando', async () => {
  const h = harness();
  const video = { fileLength: 3 };
  const msg = {
    key: { remoteJid: group, participant: user, id: 'reply' },
    message: { extendedTextMessage: { text: '!sticker', contextInfo: {
      stanzaId: 'original', participant: '222@s.whatsapp.net', quotedMessage: { videoMessage: video }
    } } }
  };
  await h.handle(event(msg));
  assert.deepEqual(h.downloaded[0][0], {
    key: { remoteJid: group, id: 'original', participant: '222@s.whatsapp.net' },
    message: { videoMessage: video }
  });
  assert.deepEqual(h.sent[0][2], { quoted: msg });
});

test('acepta /sticker como pie de video o en respuesta a un video', async () => {
  const directHarness = harness();
  const msg = direct();
  msg.message.videoMessage.caption = ' /StIcKeR ';
  await directHarness.handle(event(msg));
  assert.equal(directHarness.processed.length, 1);

  const quotedHarness = harness();
  const quoted = {
    key: { remoteJid: group, participant: user, id: 'reply' },
    message: { extendedTextMessage: { text: '/sticker', contextInfo: {
      stanzaId: 'original', participant: user, quotedMessage: { videoMessage: { fileLength: 3 } }
    } } }
  };
  await quotedHarness.handle(event(quoted));
  assert.equal(quotedHarness.processed.length, 1);
});

test('bloquea cuando se agotó la cuota y limita avisos repetidos', async () => {
  let count = 0;
  const h = harness({ limiter: { consume: async () => { count++; return { allowed: false, reason: 'user_daily', retryAfterMs: 61_000 }; } } });
  const msg = direct();
  await h.handle(event(msg));
  await h.handle(event(msg));
  assert.equal(count, 2);
  assert.equal(h.downloaded.length, 0);
  assert.equal(h.processed.length, 0);
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0][1].text, /2 min/);
  assert.match(h.sent[0][1].text, /tu límite/);
});

test('distingue la espera entre solicitudes del límite de grupo', async () => {
  const waiting = harness({ limiter: { consume: async () => ({ allowed: false, reason: 'cooldown', retryAfterMs: 10_000 }) } });
  await waiting.handle(event(direct()));
  assert.match(waiting.sent[0][1].text, /Espera aproximadamente 1 min/);
  assert.doesNotMatch(waiting.sent[0][1].text, /límite/);
  const full = harness({ limiter: { consume: async () => ({ allowed: false, reason: 'group_daily', retryAfterMs: 3_660_000 }) } });
  await full.handle(event(direct()));
  assert.match(full.sent[0][1].text, /grupo alcanzó su límite.*1 h 1 min/);
});

test('detiene el procesamiento si los bytes reales superan el límite', async () => {
  const h = harness({ maxBytes: 4, download: async () => Readable.from([Buffer.from('abc'), Buffer.from('de')]) });
  await h.handle(event(direct()));
  assert.equal(h.processed.length, 0);
  assert.equal(h.sent.length, 2);
  assert.match(h.sent[1][1].text, /supera el límite/);
  assert.equal(h.sent[1][1].edit.id, 'status-id');
});

test('mantiene el límite de conversiones simultáneas entre eventos', async () => {
  let resume;
  let notifyStarted;
  const started = new Promise((resolve) => { notifyStarted = resolve; });
  const gate = new Promise((resolve) => { resume = resolve; });
  const h = harness({ processVideo: async () => {
    notifyStarted();
    await gate;
    return { stickerBuffer: Buffer.from('sticker'), audioBuffer: null };
  } });
  const first = h.handle(event(direct()));
  await started;
  await h.handle(event(direct({ participant: '5678@s.whatsapp.net' })));
  assert.equal(h.consumed.length, 1);
  assert.equal(h.sent.length, 2);
  assert.match(h.sent[1][1].text, /ocupado/);
  resume();
  await first;
  assert.deepEqual(h.sent[2][1], { sticker: Buffer.from('sticker') });
});

test('si falla la conversión actualiza el estado sin anunciar éxito', async () => {
  const h = harness({ processVideo: async () => { throw new Error('conversión fallida'); } });
  await h.handle(event(direct()));
  assert.equal(h.sent.length, 2);
  assert.equal(h.sent[0][1].text, 'Generando....');
  assert.match(h.sent[1][1].text, /No pude generar/);
  assert.equal(h.sent[1][1].edit.id, 'status-id');
  assert.equal(h.stickerRequests.length, 0);
});

test('si falla el aviso inicial sigue procesando y envía la confirmación', async () => {
  const calls = [];
  const sock = {
    user: { id: user },
    sendMessage: async (...args) => {
      calls.push(args);
      if (args[1].text === 'Generando....') throw new Error('no disponible');
      return { key: { id: 'm' } };
    }
  };
  const h = harness({ sock });
  await h.handle(event(direct()));
  assert.equal(h.stickerRequests.length, 1);
  assert.deepEqual(calls.map(([, content]) => content.text ?? 'sticker'), [
    'Generando....', 'sticker', 'Sticker creado correctamente'
  ]);
});

test('si falla la edición de éxito no reenvía el sticker ni informa un fallo falso', async () => {
  const calls = [];
  const sock = {
    user: { id: user },
    sendMessage: async (...args) => {
      calls.push(args);
      if (args[1].edit) throw new Error('falló edición');
      return { key: { id: 'status-id', remoteJid: group, fromMe: true } };
    }
  };
  const h = harness({ sock });
  await h.handle(event(direct()));
  assert.equal(h.stickerRequests.length, 1);
  assert.equal(calls.length, 3);
  assert.equal(calls.filter(([, content]) => content.sticker).length, 1);
  assert.equal(calls.filter(([, content]) => /No pude/.test(content.text ?? '')).length, 0);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash, createHmac } from 'node:crypto';
import protobuf from 'protobufjs/minimal.js';
import pino from 'pino';
import { getMediaKeys, proto } from '@whiskeysockets/baileys';
import { installSoundStickerEncoder, sendSoundSticker } from '../src/soundSticker.js';

function fields(bytes) {
  const reader = protobuf.Reader.create(bytes);
  const result = [];
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    const number = tag >>> 3;
    const wire = tag & 7;
    if (wire === 2) result.push({ number, value: reader.bytes() });
    else if (wire === 0) result.push({ number, value: reader.uint32() });
    else reader.skipType(wire);
  }
  return result;
}
function field(bytes, number) { return fields(bytes).find((item) => item.number === number)?.value; }
function decodeSound(bytes) {
  const top = fields(bytes);
  assert.equal(top.filter((item) => item.number === 26).length, 0);
  const sticker = field(field(field(bytes, 134), 1), 26);
  assert.ok(sticker);
  assert.equal(field(sticker, 24), 0);
  return {
    sticker: proto.Message.StickerMessage.decode(sticker),
    audio: proto.Message.AudioMessage.decode(field(sticker, 26))
  };
}

const logger = pino({ level: 'silent' });
const ordinary = { conversation: 'hola', messageContextInfo: { messageSecret: Buffer.alloc(32, 1) } };
const ordinaryBeforePatch = proto.Message.encode(ordinary).finish();

test('envía un solo mensaje con audio cifrado en 134/1/26/26 y conserva la cita', async () => {
  const uploads = [];
  let relayed;
  const socket = {
    user: { id: '123@s.whatsapp.net' },
    waUploadToServer: async (filePath, options) => {
      const encrypted = await readFile(filePath);
      uploads.push({ encrypted, mediaType: options.mediaType });
      return { mediaUrl: 'https://example.invalid/media', directPath: '/media' };
    },
    relayMessage: async (jid, message, options) => { relayed = { jid, message, options }; }
  };
  const quoted = {
    key: { id: 'quoted-id', remoteJid: '321@g.us', fromMe: false, participant: '456@s.whatsapp.net' },
    message: { conversation: 'prueba' }
  };
  // Más de 64 KiB verifica ambos bloques del sidecar sobre el cifrado real de Baileys.
  const audio = Buffer.alloc(70_000, 97);
  const result = await sendSoundSticker(socket, '321@g.us', {
    stickerBuffer: Buffer.from('fake-webp'), audioBuffer: audio, quoted, logger
  });
  assert.equal(uploads.length, 2);
  assert.deepEqual(uploads.map((item) => item.mediaType), ['audio', 'sticker']);
  assert.equal(relayed.jid, '321@g.us');
  assert.equal(relayed.options.messageId, result.key.id);
  assert.ok(relayed.message.stickerMessage); // Baileys identifica media como sticker.

  const encoded = proto.Message.encode(relayed.message).finish();
  const decoded = decodeSound(encoded);
  assert.equal(decoded.sticker.contextInfo.stanzaId, 'quoted-id');
  assert.equal(decoded.audio.mimetype, 'audio/ogg; codecs=opus');
  assert.equal(decoded.audio.ptt, false);
  assert.deepEqual(Buffer.from(decoded.audio.fileSha256), createHash('sha256').update(audio).digest());
  assert.deepEqual(Buffer.from(decoded.audio.fileEncSha256), createHash('sha256').update(uploads[0].encrypted).digest());
  assert.equal(decoded.audio.streamingSidecar.length, 20);
  const { iv, macKey } = await getMediaKeys(decoded.audio.mediaKey, 'audio');
  const ciphertext = uploads[0].encrypted.subarray(0, -10);
  const expected = Buffer.concat([0, 65536].map((offset) => createHmac('sha256', macKey)
    .update(offset ? ciphertext.subarray(offset - 16, offset) : iv)
    .update(ciphertext.subarray(offset, offset + 65536)).digest().subarray(0, 10)));
  assert.deepEqual(Buffer.from(decoded.audio.streamingSidecar), expected);

  // Baileys hace copias con spread para grupos y codifica la misma Message dentro de deviceSentMessage.
  assert.deepEqual(decodeSound(proto.Message.encode({ ...relayed.message }).finish()).audio.mimetype, decoded.audio.mimetype);
  const withDistribution = proto.Message.encode({ ...relayed.message, senderKeyDistributionMessage: {
    groupId: '321@g.us', axolotlSenderKeyDistributionMessage: Buffer.from('key')
  } }).finish();
  assert.ok(field(withDistribution, 2));
  assert.equal(decodeSound(withDistribution).audio.mimetype, decoded.audio.mimetype);
  const device = proto.Message.encode({ deviceSentMessage: { destinationJid: '321@g.us', message: relayed.message } }).finish();
  assert.equal(decodeSound(field(field(device, 31), 2)).audio.mimetype, decoded.audio.mimetype);
});

test('un video sin pista de audio se envía como sticker normal', async () => {
  const calls = [];
  const socket = { sendMessage: async (...args) => calls.push(args) };
  const quoted = { key: { id: 'm' } };
  await sendSoundSticker(socket, '321@g.us', { stickerBuffer: Buffer.from('webp'), audioBuffer: null, quoted, logger });
  assert.deepEqual(calls, [['321@g.us', { sticker: Buffer.from('webp') }, { quoted }]]);
});

test('el encoder no altera mensajes comunes ni se instala dos veces', () => {
  installSoundStickerEncoder();
  const first = proto.Message.encode;
  installSoundStickerEncoder();
  assert.equal(proto.Message.encode, first);
  assert.deepEqual(proto.Message.encode(ordinary).finish(), ordinaryBeforePatch);
});

test('no envía archivos con sonido que exceden el límite', async () => {
  await assert.rejects(sendSoundSticker({}, '321@g.us', {
    stickerBuffer: Buffer.alloc(950 * 1024 + 1), audioBuffer: Buffer.from('ogg'), logger
  }), /tamaño permitido/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { addSoundMetadata } from '../src/mediaProcessor.js';

function chunk(name, data) {
  const result = Buffer.alloc(8 + data.length + (data.length & 1));
  result.write(name, 0, 4, 'ascii');
  result.writeUInt32LE(data.length, 4);
  data.copy(result, 8);
  return result;
}

function riff(chunks) {
  const result = Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP'), ...chunks]);
  result.writeUInt32LE(result.length - 8, 4);
  return result;
}

function readChunks(webp) {
  const chunks = [];
  for (let pos = 12; pos < webp.length;) {
    const name = webp.toString('ascii', pos, pos + 4);
    const size = webp.readUInt32LE(pos + 4);
    chunks.push({ name, data: webp.subarray(pos + 8, pos + 8 + size) });
    pos += 8 + size + (size & 1);
  }
  return chunks;
}

test('vincula el WebP y el Ogg mediante EXIF y preserva los cuadros animados', () => {
  const animationHeader = Buffer.alloc(10);
  animationHeader[0] = 0x12;
  const input = riff([chunk('VP8X', animationHeader), chunk('ANIM', Buffer.alloc(6)), chunk('ANMF', Buffer.from([1, 2, 3]))]);
  const audio = Buffer.from('OggS example');
  const output = addSoundMetadata(input, audio);
  assert.equal(output.readUInt32LE(4), output.length - 8);
  const chunks = readChunks(output);
  assert.deepEqual(chunks.map((c) => c.name), ['VP8X', 'ANIM', 'ANMF', 'EXIF']);
  assert.equal(chunks[0].data[0], 0x1a);
  assert.deepEqual(chunks[2].data, Buffer.from([1, 2, 3]));
  const exif = chunks[3].data;
  assert.equal(exif.toString('ascii', 0, 2), 'MM');
  assert.equal(exif.readUInt16BE(10), 0x5741);
  const length = exif.readUInt32BE(14);
  const start = exif.readUInt32BE(18);
  assert.deepEqual(JSON.parse(exif.toString('utf8', start, start + length)), {
    'sticker-pack-id': 'com.stickerbot.whatsapp.sound',
    'sticker-pack-name': 'Stickers Bot',
    'sticker-pack-publisher': 'Stickers Bot',
    emojis: ['🔊'],
    'sound-sha256': createHash('sha256').update(audio).digest('base64')
  });
  assert.equal(input[20], 0x12); // No modifica la entrada.
});

test('agrega VP8X si hace falta y reemplaza metadatos EXIF anteriores', () => {
  const input = riff([chunk('VP8 ', Buffer.from([1, 2, 3]))]);
  const first = addSoundMetadata(input, Buffer.from('first'));
  const second = addSoundMetadata(first, Buffer.from('second'));
  const chunks = readChunks(second);
  assert.deepEqual(chunks.map((c) => c.name), ['VP8X', 'VP8 ', 'EXIF']);
  assert.equal(chunks[0].data.readUIntLE(4, 3) + 1, 512);
  assert.equal(chunks[0].data.readUIntLE(7, 3) + 1, 512);
  const exif = chunks[2].data;
  const length = exif.readUInt32BE(14);
  const start = exif.readUInt32BE(18);
  assert.equal(JSON.parse(exif.toString('utf8', start, start + length))['sound-sha256'], createHash('sha256').update('second').digest('base64'));
});

test('rechaza datos WebP inválidos y audio vacío', () => {
  assert.throws(() => addSoundMetadata(Buffer.from('invalid'), Buffer.from('audio')), /WebP/);
  assert.throws(() => addSoundMetadata(riff([chunk('VP8 ', Buffer.from([1]))]), Buffer.alloc(0)), /audio/i);
  const malformed = riff([chunk('VP8 ', Buffer.from([1]))]);
  malformed.writeUInt32LE(999, 16);
  assert.throws(() => addSoundMetadata(malformed, Buffer.from('audio')), /truncado/);
});

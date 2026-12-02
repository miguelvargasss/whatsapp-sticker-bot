import { createCipheriv, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { generateWAMessage, getMediaKeys, prepareWAMessageMedia, proto } from '@whiskeysockets/baileys';

// Compatibilidad temporal con el formato documentado en:
// https://github.com/WhiskeySockets/Baileys/issues/2932
// La marca es enumerable para sobrevivir a las copias que Baileys hace al enviar a grupos.
const SOUND_AUDIO = Symbol('soundStickerAudio');
const ENCODER_INSTALLED = Symbol.for('stickerBot.soundStickerEncoder');
const MAX_MEDIA_BYTES = 950 * 1024;

// Derivación del sidecar descrita en coelhobugado/whatsapp-figurinhas-com-som (MIT):
// https://github.com/coelhobugado/whatsapp-figurinhas-com-som/blob/main/src/sound-sticker.ts
export async function createAudioSidecar(audio, mediaKey, expectedHash) {
  if (!mediaKey || !expectedHash) throw new Error('Faltan datos de cifrado del audio');
  const { iv, cipherKey, macKey } = await getMediaKeys(Buffer.from(mediaKey), 'audio');
  const cipher = createCipheriv('aes-256-cbc', cipherKey, iv);
  const encrypted = Buffer.concat([cipher.update(audio), cipher.final()]);
  const tag = createHmac('sha256', macKey).update(iv).update(encrypted).digest().subarray(0, 10);
  const hash = createHash('sha256').update(encrypted).update(tag).digest();
  if (hash.length !== expectedHash.length || !timingSafeEqual(hash, Buffer.from(expectedHash))) {
    throw new Error('El audio cifrado no coincide con el archivo subido');
  }
  const tags = [];
  for (let offset = 0; offset < encrypted.length; offset += 64 * 1024) {
    const previous = offset ? encrypted.subarray(offset - 16, offset) : iv;
    tags.push(createHmac('sha256', macKey).update(previous)
      .update(encrypted.subarray(offset, offset + 64 * 1024)).digest().subarray(0, 10));
  }
  return Buffer.concat(tags);
}

/** Extiende únicamente la codificación de mensajes marcados, sin modificar node_modules. */
export function installSoundStickerEncoder() {
  if (proto.Message[ENCODER_INSTALLED]) return;
  const original = proto.Message.encode;
  proto.Message.encode = function encodeWithSound(message, writer) {
    const audio = message?.[SOUND_AUDIO];
    if (!audio) return original.call(this, message, writer);
    if (!message.stickerMessage) throw new Error('Falta el sticker del mensaje con audio');

    // Message.134 -> FutureProofMessage.1 -> Message.26 -> StickerMessage.26 (audio).
    // El sticker visible en el objeto permite que Baileys lo identifique como media de tipo sticker.
    const { stickerMessage, ...otherFields } = message;
    const stickerWriter = proto.Message.StickerMessage.encode(stickerMessage);
    stickerWriter.uint32(24 * 8).uint32(0);
    stickerWriter.uint32(26 * 8 + 2).bytes(proto.Message.AudioMessage.encode(audio).finish());
    const output = original.call(this, otherFields, writer);
    output.uint32(134 * 8 + 2).fork();
    output.uint32(1 * 8 + 2).fork();
    output.uint32(26 * 8 + 2).bytes(stickerWriter.finish());
    output.ldelim().ldelim();
    return output;
  };
  Object.defineProperty(proto.Message, ENCODER_INSTALLED, { value: true });
}

/** Envía un solo sticker; si el video tiene audio, lo enlaza dentro del mismo mensaje. */
export async function sendSoundSticker(sock, jid, { stickerBuffer, audioBuffer, quoted, logger }) {
  if (!Buffer.isBuffer(stickerBuffer) || !stickerBuffer.length) throw new Error('Sticker vacío');
  if (!audioBuffer) return sock.sendMessage(jid, { sticker: stickerBuffer }, { quoted });
  if (!Buffer.isBuffer(audioBuffer) || !audioBuffer.length) throw new Error('Audio vacío');
  if (stickerBuffer.length > MAX_MEDIA_BYTES || audioBuffer.length > MAX_MEDIA_BYTES) {
    throw new Error('El sticker o su audio supera el tamaño permitido');
  }
  if (typeof sock.waUploadToServer !== 'function' || typeof sock.relayMessage !== 'function') {
    throw new Error('El socket no permite enviar stickers con audio');
  }
  const userJid = sock.user?.id;
  if (!userJid) throw new Error('Falta la identidad de la cuenta conectada');
  installSoundStickerEncoder();

  const audio = await prepareWAMessageMedia({
    audio: audioBuffer,
    mimetype: 'audio/ogg; codecs=opus',
    ptt: false
  }, { upload: sock.waUploadToServer, logger, jid });
  if (!audio.audioMessage) throw new Error('No se pudo preparar el audio del sticker');
  audio.audioMessage.streamingSidecar = await createAudioSidecar(
    audioBuffer, audio.audioMessage.mediaKey, audio.audioMessage.fileEncSha256
  );
  const message = await generateWAMessage(jid, {
    sticker: stickerBuffer, mimetype: 'image/webp', width: 512, height: 512, isAnimated: true
  }, { userJid, upload: sock.waUploadToServer, logger, quoted });
  if (!message.message?.stickerMessage || !message.key?.id) throw new Error('No se pudo preparar el sticker');
  message.message[SOUND_AUDIO] = audio.audioMessage;
  await sock.relayMessage(jid, message.message, { messageId: message.key.id });
  return message;
}

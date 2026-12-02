import { extractMessageContent, jidNormalizedUser } from '@whiskeysockets/baileys';
import { sendSoundSticker } from './soundSticker.js';

const COMMANDS = new Set(['!sticker', '/sticker']);
const isCommand = (text) => typeof text === 'string' && COMMANDS.has(text.trim().toLowerCase());
const formatWait = (ms) => {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
};

export function extractVideoTarget(msg) {
  const content = extractMessageContent(msg.message);
  const video = content?.videoMessage;
  if (isCommand(video?.caption)) {
    return { targetMessage: msg, video };
  }
  const extended = content?.extendedTextMessage;
  const context = extended?.contextInfo;
  const quotedVideo = extractMessageContent(context?.quotedMessage)?.videoMessage;
  if (isCommand(extended?.text) && quotedVideo) {
    return {
      targetMessage: {
        key: { remoteJid: msg.key.remoteJid, id: context.stanzaId, participant: context.participant },
        message: { videoMessage: quotedVideo }
      },
      video: quotedVideo
    };
  }
  return null;
}

// Limitar también los avisos evita que repetir el comando genere mensajes ilimitados.
export function createMessageHandler({ sock, limiter, download, processVideo, sendSticker = sendSoundSticker, logger, groupId, maxBytes, maxConcurrent, jobs = { active: 0 } }) {
  const lastNotices = new Map();

  async function notify(jid, userId, msg, category, text) {
    const key = `${jid}:${userId}:${category}`;
    const now = Date.now();
    if (now - (lastNotices.get(key) || 0) < 5 * 60_000) return;
    if (lastNotices.size >= 1000) lastNotices.clear();
    lastNotices.set(key, now);
    try {
      await sock.sendMessage(jid, { text }, { quoted: msg });
    } catch (error) {
      console.error('No se pudo enviar un aviso:', error.message);
    }
  }

  // Si falla un aviso no detenemos la conversión ni interpretamos que falló el sticker.
  async function beginStatus(jid, msg) {
    try {
      const sent = await sock.sendMessage(jid, { text: 'Generando....' }, { quoted: msg });
      return sent?.key?.id ? sent.key : null;
    } catch (error) {
      console.error('No se pudo mostrar el progreso:', error.message);
      return null;
    }
  }

  async function finishStatus(jid, msg, statusKey, text) {
    try {
      if (statusKey) {
        // Si la edición falla no la reenviamos: podría haberse aplicado en el servidor.
        await sock.sendMessage(jid, { text, edit: statusKey });
      } else {
        await sock.sendMessage(jid, { text }, { quoted: msg });
      }
    } catch (error) {
      console.error('No se pudo actualizar el progreso:', error.message);
    }
  }

  async function handleMessage(msg) {
    const jid = msg.key?.remoteJid;
    if (!jid?.endsWith('@g.us') || (groupId && groupId !== jid)) return;
    const extracted = extractVideoTarget(msg);
    const content = extractMessageContent(msg.message);
    if (!extracted && !isCommand(content?.conversation ?? content?.extendedTextMessage?.text)) return;
    // Preferir LID si llega en cualquiera de los campos, para mantener una identidad consistente.
    const ids = (msg.key.fromMe
      ? [sock.user?.lid, sock.user?.id]
      : [msg.key.participant, msg.key.participantAlt]).filter(Boolean);
    const userId = jidNormalizedUser(ids.find((id) => id.endsWith('@lid')) || ids[0]);
    if (!userId) return;
    if (!extracted) {
      await notify(jid, userId, msg, 'help', 'Envía un video con !sticker o /sticker como pie, o responde a un video con uno de esos comandos.');
      return;
    }
    console.log(`Comando recibido en grupo ${jid}`);
    if (jobs.active >= maxConcurrent) {
      await notify(jid, userId, msg, 'busy', 'El bot está ocupado. Inténtalo de nuevo en unos momentos.');
      return;
    }
    jobs.active += 1;
    let statusKey;
    let phase = 'preparación';
    let started = false;
    try {
      const decision = await limiter.consume({ userId, groupId: jid });
      if (!decision.allowed) {
        const wait = formatWait(decision.retryAfterMs);
        const message = decision.reason === 'group_daily'
          ? `El grupo alcanzó su límite de stickers. Podrán crear otro en aproximadamente ${wait}.`
          : decision.reason === 'user_daily'
            ? `Alcanzaste tu límite de stickers. Podrás crear otro en aproximadamente ${wait}.`
            : `Espera aproximadamente ${wait} antes de crear otro sticker.`;
        await notify(jid, userId, msg, 'limit', message);
        return;
      }
      const declaredSize = Number(extracted.video.fileLength);
      if (Number.isFinite(declaredSize) && declaredSize > maxBytes) {
        await notify(jid, userId, msg, 'size', `El video supera el límite de ${Math.floor(maxBytes / 1024 / 1024)} MB.`);
        return;
      }
      statusKey = await beginStatus(jid, msg);
      started = true;
      phase = 'descarga';
      // El límite se comprueba sobre los bytes reales, incluso si los metadatos son incorrectos.
      let stream;
      let timedOut = false;
      let timer;
      const readVideo = async () => {
        stream = await download(extracted.targetMessage, 'stream', {}, {
          logger, reuploadRequest: sock.updateMediaMessage
        });
        if (timedOut) {
          stream.destroy?.();
          throw new Error('La descarga tardó demasiado');
        }
        let size = 0;
        const chunks = [];
        for await (const chunk of stream) {
          size += chunk.length;
          if (size > maxBytes) throw new Error('El video supera el límite de tamaño');
          chunks.push(chunk);
        }
        return Buffer.concat(chunks);
      };
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          stream?.destroy?.();
          reject(new Error('La descarga tardó demasiado'));
        }, 60_000);
      });
      let videoBuffer;
      try {
        videoBuffer = await Promise.race([readVideo(), timeout]);
      } finally {
        clearTimeout(timer);
        stream?.destroy?.();
      }
      phase = 'conversión';
      const { stickerBuffer, audioBuffer } = await processVideo(videoBuffer, 8);
      phase = 'envío';
      await sendSticker(sock, jid, { stickerBuffer, audioBuffer, quoted: msg, logger });
      await finishStatus(jid, msg, statusKey, 'Sticker creado correctamente');
    } catch (error) {
      console.error('Error procesando la solicitud:', error.message);
      const text = error.message === 'El video supera el límite de tamaño'
        ? `El video supera el límite de ${Math.floor(maxBytes / 1024 / 1024)} MB. Prueba con uno más pequeño.`
        : phase === 'descarga'
          ? 'No pude descargar el video. Prueba a enviarlo de nuevo.'
          : phase === 'envío'
            ? 'No pude enviar el sticker. Inténtalo de nuevo más tarde.'
            : 'No pude generar el sticker. Prueba con otro video o inténtalo de nuevo más tarde.';
      if (started) await finishStatus(jid, msg, statusKey, text);
      else await notify(jid, userId, msg, 'error', text);
    } finally {
      jobs.active -= 1;
    }
  }

  return async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      if (msg.message) await handleMessage(msg);
    }
  };
}

import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  Browsers
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { processVideoToStickerAndAudio } from './mediaProcessor.js';

const logger = pino({ level: 'silent' });
const COMMAND = '!sticker';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function extractVideoTarget(msg) {
  // Desenvuelve mensajes si el chat tiene mensajes temporales activados
  const content = msg.message?.ephemeralMessage?.message || msg.message;
  if (!content) return null;

  // Caso 1: Video enviado directamente con el texto "!sticker" en el pie de foto
  const directVideo = content.videoMessage;
  if (directVideo?.caption?.trim().toLowerCase() === COMMAND) {
    return { targetMessage: msg };
  }

  // Caso 2: Texto "!sticker" respondiendo (citando) a un video previo
  const extended = content.extendedTextMessage;
  const text = extended?.text?.trim().toLowerCase();
  const contextInfo = extended?.contextInfo;
  const quotedVideo = contextInfo?.quotedMessage?.videoMessage;

  if (text === COMMAND && quotedVideo) {
    return {
      targetMessage: {
        key: {
          remoteJid: msg.key.remoteJid,
          id: contextInfo.stanzaId,
          participant: contextInfo.participant
        },
        message: { videoMessage: quotedVideo }
      }
    };
  }

  return null;
}

async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState('./auth_info');

  const sock = makeWASocket({
    auth: state,
    logger,
    browser: Browsers.macOS('Desktop'),
    syncFullHistory: false
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.log('\nEscanea este QR en WhatsApp > Dispositivos vinculados:\n');
      qrcode.generate(qr, { small: true });
    }

    if (connection === 'close') {
      const statusCode =
        lastDisconnect?.error instanceof Boom
          ? lastDisconnect.error.output?.statusCode
          : lastDisconnect?.error?.output?.statusCode;

      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
      console.log(`Conexión cerrada (código ${statusCode}). Reconectando: ${shouldReconnect}`);

      if (shouldReconnect) {
        startBot();
      } else {
        console.log('Sesión cerrada. Borra la carpeta auth_info y vuelve a ejecutar.');
      }
    } else if (connection === 'open') {
      console.log('Bot conectado correctamente a WhatsApp.');
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      if (!msg.message) continue;

      const extracted = extractVideoTarget(msg);
      if (!extracted) continue;

      const jid = msg.key.remoteJid;
      if (!jid) continue;

      try {
        console.log(`Procesando video para ${jid}...`);

        const videoBuffer = await downloadMediaMessage(
          extracted.targetMessage,
          'buffer',
          {},
          {
            logger,
            reuploadRequest: sock.updateMediaMessage
          }
        );

        const { stickerBuffer, audioBuffer } = await processVideoToStickerAndAudio(videoBuffer, 8);

        // 1. Enviar el sticker animado
        await sock.sendMessage(jid, { sticker: stickerBuffer }, { quoted: msg });

        // 2. Pausa breve y envío del audio como nota de voz
        if (audioBuffer) {
          await delay(1200);
          await sock.sendMessage(
            jid,
            {
              audio: audioBuffer,
              mimetype: 'audio/ogg; codecs=opus',
              ptt: true
            },
            { quoted: msg }
          );
        }
      } catch (err) {
        console.error('Error procesando el video:', err);
        await sock.sendMessage(
          jid,
          { text: 'No pude procesar ese video. Prueba con uno más corto o menos pesado.' },
          { quoted: msg }
        );
      }
    }
  });
}

startBot();
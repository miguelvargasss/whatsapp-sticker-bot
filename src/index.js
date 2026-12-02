import makeWASocket, { useMultiFileAuthState, DisconnectReason, downloadMediaMessage, Browsers } from '@whiskeysockets/baileys';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { processVideoToStickerAndAudio, verifyFFmpeg } from './mediaProcessor.js';
import { createUsageLimiter } from './usageLimiter.js';
import { createMessageHandler } from './messageHandler.js';
import { createPairingManager, hasIncompletePairing, parsePairingPhone, resetIncompletePairing } from './pairing.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const logger = pino({ level: 'silent' });

function positiveInt(name, fallback, max) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} debe ser un entero entre 1 y ${max}`);
  }
  return value;
}

async function main() {
  // La configuración local es opcional; las variables explícitas tienen prioridad.
  try {
    const local = JSON.parse(await readFile(join(root, 'config.local.json'), 'utf8'));
    for (const name of ['FFMPEG_PATH', 'FFPROBE_PATH']) {
      if (local[name] !== undefined && (typeof local[name] !== 'string' || !local[name])) {
        throw new Error(`${name} debe ser una ruta no vacía`);
      }
      if (local[name] && process.env[name] === undefined) process.env[name] = local[name];
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`Configuración local inválida: ${error.message}`, { cause: error });
  }
  const pairingPhone = parsePairingPhone(process.env.PAIRING_PHONE);
  const groupId = process.env.BOT_GROUP_ID || undefined;
  if (groupId && !/^\d+(?:-\d+)?@g\.us$/.test(groupId)) throw new Error('BOT_GROUP_ID debe ser un ID de grupo terminado en @g.us');
  if (process.env.MAX_GROUP_DAILY !== undefined) throw new Error('MAX_GROUP_DAILY fue reemplazada por MAX_GROUP_REQUESTS, que se aplica cada 6 horas');
  const userDailyLimit = positiveInt('MAX_USER_DAILY', 10, 1000);
  const groupLimit = positiveInt('MAX_GROUP_REQUESTS', 80, 10000);
  const cooldownMs = positiveInt('USER_COOLDOWN_SECONDS', 60, 86400) * 1000;
  const maxBytes = positiveInt('MAX_VIDEO_MB', 20, 100) * 1024 * 1024;
  const maxConcurrent = positiveInt('MAX_CONCURRENT_JOBS', 1, 10);
  await verifyFFmpeg();
  const limiter = await createUsageLimiter({
    filePath: join(root, 'data', 'usage.json'), userDailyLimit, groupLimit, cooldownMs
  });
  const { state, saveCreds } = await useMultiFileAuthState(join(root, 'auth_info'));
  const pairing = createPairingManager({
    phone: pairingPhone,
    qrAsText: process.env.PAIRING_QR_TEXT === '1',
    isRegistered: () => Boolean(state.creds.registered),
    renderQr: (qr) => {
      if (process.env.PAIRING_QR_TEXT === '1') {
        console.log(`QR_VINCULACION=${qr}`);
        console.log('Copia esta línea de forma privada y dibuja el QR en tu laptop con npm run qr:local.');
      } else {
        console.log('\nEscanea este QR en WhatsApp > Dispositivos vinculados:\n');
        qrcode.generate(qr, { small: true });
      }
    }
  });
  let retries = 0;
  const jobs = { active: 0 };

  async function connect() {
    if (await resetIncompletePairing(state.creds, saveCreds)) {
      console.log('El intento de vinculación anterior no terminó. Solicitaremos un código nuevo.');
    }
    const sock = makeWASocket({ auth: state, logger, browser: Browsers.macOS('Desktop'), syncFullHistory: false });
    sock.ev.on('creds.update', () => {
      saveCreds().catch((error) => console.error('No se pudo guardar la sesión:', error.message));
    });
    sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
      if (qr) void pairing.handleQr(sock, qr);
      if (connection === 'open') {
        retries = 0;
        console.log('Bot conectado correctamente a WhatsApp.');
        console.log('En un grupo, envía un video con !sticker o /sticker, o responde a un video con el comando.');
      } else if (connection === 'close') {
        pairing.close(sock);
        const status = lastDisconnect?.error?.output?.statusCode;
        if (status === DisconnectReason.loggedOut && !hasIncompletePairing(state.creds)) {
          console.error('Sesión cerrada. Borra auth_info y vuelve a ejecutar para vincular la cuenta.');
          process.exitCode = 1;
          return;
        }
        const wait = Math.min(60_000, 1000 * 2 ** Math.min(retries++, 6));
        console.log(`Conexión cerrada (código ${status}); reintentando en ${wait / 1000} segundos.`);
        setTimeout(() => connect().catch((error) => {
          console.error('Error al reconectar:', error.message);
          process.exitCode = 1;
        }), wait);
      }
    });
    const handle = createMessageHandler({ sock, limiter, download: downloadMediaMessage, processVideo: processVideoToStickerAndAudio, logger, groupId, maxBytes, maxConcurrent, jobs });
    sock.ev.on('messages.upsert', (event) => {
      handle(event).catch((error) => console.error('Error atendiendo mensajes:', error.message));
    });
  }
  await connect();
}

main().catch((error) => {
  console.error('No se pudo iniciar el bot:', error.message);
  process.exitCode = 1;
});

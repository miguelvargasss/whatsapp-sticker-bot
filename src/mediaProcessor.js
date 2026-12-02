import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const execFileAsync = promisify(execFile);
const PROBE_TIMEOUT_MS = 10_000;
const MAX_MEDIA_BYTES = 950 * 1024;

// WhatsApp enlaza el WebP al audio mediante un hash del Ogg sin cifrar.
// El formato de metadatos procede de la documentación de wa-sound-sticker:
// https://github.com/alkhrzmy/wa-sound-sticker#how-whatsapp-sound-stickers-work-on-the-wire
export function addSoundMetadata(webp, audio) {
  if (!Buffer.isBuffer(webp) || webp.length < 12 || webp.toString('ascii', 0, 4) !== 'RIFF' ||
      webp.toString('ascii', 8, 12) !== 'WEBP' || webp.readUInt32LE(4) !== webp.length - 8) {
    throw new Error('El sticker WebP no es válido.');
  }
  if (!Buffer.isBuffer(audio) || !audio.length) throw new Error('El audio está vacío o no es válido.');

  const chunks = [];
  let offset = 12;
  let extended = false;
  let alpha = false;
  while (offset < webp.length) {
    if (offset + 8 > webp.length) throw new Error('El sticker WebP está truncado.');
    const kind = webp.toString('ascii', offset, offset + 4);
    const size = webp.readUInt32LE(offset + 4);
    const end = offset + 8 + size + (size & 1);
    if (end > webp.length) throw new Error('El sticker WebP está truncado.');
    if (kind === 'VP8X') {
      if (size !== 10 || extended) throw new Error('La cabecera WebP no es válida.');
      const chunk = Buffer.from(webp.subarray(offset, end));
      chunk[8] |= 0x08; // Flag EXIF en VP8X.
      chunks.push(chunk);
      extended = true;
    } else if (kind !== 'EXIF') {
      if (kind === 'ALPH' || kind === 'VP8L') alpha = true;
      chunks.push(Buffer.from(webp.subarray(offset, end)));
    }
    offset = end;
  }
  if (!extended) {
    // El procesador siempre entrega 512x512; VP8X permite incorporar EXIF.
    const header = Buffer.alloc(18);
    header.write('VP8X');
    header.writeUInt32LE(10, 4);
    header[8] = 0x08 | (alpha ? 0x10 : 0);
    header.writeUIntLE(511, 12, 3);
    header.writeUIntLE(511, 15, 3);
    chunks.unshift(header);
  }

  const json = Buffer.from(JSON.stringify({
    'sticker-pack-id': 'com.stickerbot.whatsapp.sound',
    'sticker-pack-name': 'Stickers Bot',
    'sticker-pack-publisher': 'Stickers Bot',
    emojis: ['🔊'],
    'sound-sha256': createHash('sha256').update(audio).digest('base64')
  }));
  // TIFF big-endian: IFD de una entrada UNDEFINED, etiqueta privada «WA».
  const tiff = Buffer.alloc(26);
  tiff.write('MM', 0);
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4);
  tiff.writeUInt16BE(1, 8);
  tiff.writeUInt16BE(0x5741, 10);
  tiff.writeUInt16BE(7, 12);
  tiff.writeUInt32BE(json.length, 14);
  tiff.writeUInt32BE(26, 18);
  const data = Buffer.concat([tiff, json]);
  const exif = Buffer.alloc(8 + data.length + (data.length & 1));
  exif.write('EXIF');
  exif.writeUInt32LE(data.length, 4);
  data.copy(exif, 8);
  chunks.push(exif);
  const output = Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP'), ...chunks]);
  output.writeUInt32LE(output.length - 8, 4);
  return output;
}
function conversionTimeoutMs() {
  const value = process.env.FFMPEG_TIMEOUT_SECONDS || '60';
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 600) {
    throw new Error('FFMPEG_TIMEOUT_SECONDS debe ser un número entero entre 1 y 600.');
  }
  return Number(value) * 1000;
}

function ffmpegPath() {
  return process.env.FFMPEG_PATH || 'ffmpeg';
}

function ffprobePath() {
  return process.env.FFPROBE_PATH || 'ffprobe';
}

function run(command, args, timeout) {
  return execFileAsync(command, args, {
    timeout,
    killSignal: 'SIGKILL',
    maxBuffer: 1024 * 1024
  });
}

/** Comprueba las herramientas antes de conectar el bot a WhatsApp. */
export async function verifyFFmpeg() {
  conversionTimeoutMs();
  let encoders;
  try {
    const [ffmpeg] = await Promise.all([
      run(ffmpegPath(), ['-hide_banner', '-encoders'], PROBE_TIMEOUT_MS),
      run(ffprobePath(), ['-version'], PROBE_TIMEOUT_MS)
    ]);
    encoders = ffmpeg.stdout;
  } catch (error) {
    throw new Error('No se pudo ejecutar ffmpeg o ffprobe. Comprueba PATH, FFMPEG_PATH y FFPROBE_PATH.', { cause: error });
  }

  const missing = ['libwebp', 'libopus'].filter((name) =>
    !new RegExp(`^\\s*[A-Z.]{6}\\s+${name}\\s`, 'm').test(encoders)
  );
  if (missing.length) {
    throw new Error(`La instalación de FFmpeg no incluye: ${missing.join(', ')}. Instala una versión con esos codificadores.`);
  }
}

/** Convierte hasta maxSeconds del video en un sticker WebP y audio OGG/Opus. */
export async function processVideoToStickerAndAudio(videoBuffer, maxSeconds = 8) {
  const timeout = conversionTimeoutMs();
  if (!Buffer.isBuffer(videoBuffer) || videoBuffer.length === 0) {
    throw new Error('El video está vacío o no es válido.');
  }
  if (!Number.isFinite(maxSeconds) || maxSeconds <= 0) {
    throw new Error('La duración máxima debe ser un número positivo.');
  }

  // Cada solicitud tiene su propio directorio privado; se elimina también si falla FFmpeg.
  const tempDir = await mkdtemp(join(tmpdir(), 'whatsapp-sticker-'));
  const inputPath = join(tempDir, 'input');
  const webpPath = join(tempDir, 'sticker.webp');
  const oggPath = join(tempDir, 'audio.ogg');

  try {
    await writeFile(inputPath, videoBuffer);

    // Solo se omite el audio cuando ffprobe confirma que no hay pista de audio.
    const { stdout } = await run(ffprobePath(), [
      '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=index',
      '-of', 'json', inputPath
    ], PROBE_TIMEOUT_MS);
    const hasAudio = JSON.parse(stdout).streams?.length > 0;

    let audioBuffer = null;
    if (hasAudio) {
      await run(ffmpegPath(), [
        '-hide_banner', '-loglevel', 'error', '-i', inputPath,
        '-t', String(maxSeconds), '-vn', '-map', '0:a:0', '-c:a', 'libopus', '-b:a', '64k',
        '-ac', '1', '-ar', '48000', '-avoid_negative_ts', 'make_zero', '-y', oggPath
      ], timeout);
      audioBuffer = await readFile(oggPath);
      if (audioBuffer.length > MAX_MEDIA_BYTES) throw new Error('El audio es demasiado grande para un sticker.');
    }

    // Intentar calidades menores para respetar el límite del formato sin recortar el video.
    let stickerBuffer;
    for (const [fps, quality] of [[15, 50], [15, 30], [10, 20], [8, 10]]) {
      await run(ffmpegPath(), [
        '-hide_banner', '-loglevel', 'error', '-i', inputPath,
        '-t', String(maxSeconds),
        '-vf', `fps=${fps},scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000`,
        '-vcodec', 'libwebp', '-lossless', '0', '-compression_level', '6',
        '-q:v', String(quality), '-loop', '0', '-preset', 'default', '-an', '-y', webpPath
      ], timeout);
      const raw = await readFile(webpPath);
      stickerBuffer = audioBuffer ? addSoundMetadata(raw, audioBuffer) : raw;
      if (stickerBuffer.length <= MAX_MEDIA_BYTES) break;
    }
    if (stickerBuffer.length > MAX_MEDIA_BYTES) throw new Error('El sticker es demasiado grande. Prueba con un video más corto.');
    return { stickerBuffer, audioBuffer };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

import qrcode from 'qrcode-terminal';

// El valor del QR permite vincular la cuenta: se lee desde stdin, sin pasarlo
// por argumentos ni guardarlo en archivos o en el historial del shell.
async function readLine() {
  const tty = process.stdin.isTTY;
  const previousRaw = process.stdin.isRaw;
  if (tty) process.stdin.setRawMode(true);
  process.stdin.setEncoding('utf8');
  let line = '';
  try {
    for await (const chunk of process.stdin) {
      if (chunk.includes('\u0003')) throw new Error('Cancelado.');
      const end = chunk.search(/[\r\n]/);
      line += end < 0 ? chunk : chunk.slice(0, end);
      if (line.length > 4096) throw new Error('La línea es demasiado larga.');
      if (end >= 0) break;
    }
  } finally {
    if (tty) process.stdin.setRawMode(Boolean(previousRaw));
  }
  return line;
}

function getQr(line) {
  const marker = 'QR_VINCULACION=';
  const position = line.indexOf(marker);
  const value = (position === -1 ? line : line.slice(position + marker.length)).trim();
  // El enlace de vinculación que emite la versión instalada de Baileys incluye
  // una referencia, tres claves y el identificador del cliente, separados por comas.
  const prefix = 'https://wa.me/settings/linked_devices#';
  const parts = value.startsWith(prefix) ? value.slice(prefix.length).split(',') : [];
  if (parts.length !== 5 || parts.some((part) => !part || /[\s\x00-\x1f\x7f-\x9f]/.test(part))) {
    throw new Error('La línea no parece contener un QR de vinculación válido. Copia el valor completo del último QR_VINCULACION.');
  }
  return value;
}

try {
  process.stdout.write('Pega la línea QR_VINCULACION de Railway y pulsa Enter. El texto no se mostrará al escribirlo:\n');
  const qr = getQr(await readLine());
  // Los caracteres de bloque de qrcode-terminal necesitan texto claro sobre
  // fondo oscuro, independientemente del tema configurado en la terminal.
  qrcode.generate(qr, { small: true }, (output) => process.stdout.write(`\n\x1b[37m\x1b[40m${output}\x1b[0m\n`));
  process.stdout.write('Escanea este QR inmediatamente desde WhatsApp → Dispositivos vinculados.\n');
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}

/** Comprueba que el número esté en formato internacional sin símbolos. */
export function parsePairingPhone(value) {
  if (value === undefined || value === '') return null;
  if (typeof value !== 'string' || !/^[1-9]\d{7,14}$/.test(value)) {
    throw new Error('PAIRING_PHONE debe contener el código de país y el número, solo dígitos (8 a 15), sin + ni espacios.');
  }
  return value;
}

/** Detecta la credencial provisional que Baileys guarda al solicitar un código. */
export function hasIncompletePairing(creds) {
  return Boolean(creds?.pairingCode && creds?.me && creds.registered === false && !creds.account);
}

/** Restablece solo el intento incompleto antes de abrir una nueva conexión. */
export async function resetIncompletePairing(creds, saveCreds) {
  if (!hasIncompletePairing(creds)) return false;
  delete creds.me;
  delete creds.pairingCode;
  await saveCreds();
  return true;
}

/**
 * Solicita como máximo un código por conexión y limita los intentos tras
 * reconexiones. Los eventos QR pueden repetirse antes de que termine la solicitud.
 */
export function createPairingManager({ phone, qrAsText = false, isRegistered, renderQr, log = console.log, reportError = console.error, now = Date.now, retryMs = 90_000 }) {
  const attempted = new WeakSet();
  const closed = new WeakSet();
  let inFlight = false;
  let lastAttempt;

  async function handleQr(sock, qr) {
    if (!phone || qrAsText) {
      renderQr(qr);
      return;
    }
    if (isRegistered() || closed.has(sock) || attempted.has(sock) || inFlight) return;
    const time = now();
    if (lastAttempt !== undefined && time - lastAttempt < retryMs) return;
    attempted.add(sock);
    lastAttempt = time;
    inFlight = true;
    try {
      // El primer QR indica que la conexión está lista para solicitar el código.
      const code = await sock.requestPairingCode(phone);
      if (closed.has(sock) || isRegistered()) return;
      if (typeof code !== 'string' || !code) throw new Error('Código vacío');
      log(`Código de vinculación: ${code}`);
      log('Introduce el código en WhatsApp desde la notificación o Dispositivos vinculados.');
    } catch {
      if (!closed.has(sock)) reportError('No se pudo obtener el código de vinculación. Comprueba PAIRING_PHONE y vuelve a intentar tras reconectar.');
    } finally {
      inFlight = false;
    }
  }

  return { handleQr, close(sock) { closed.add(sock); } };
}

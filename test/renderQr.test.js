import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Browsers, buildPairingQRData } from '@whiskeysockets/baileys';

const script = fileURLToPath(new URL('../scripts/render-qr.js', import.meta.url));

function render(input) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

test('renderiza localmente una línea de Railway sin imprimir el valor privado', async () => {
  const value = 'https://wa.me/settings/linked_devices#2@ref,AQID,BAUG,BwgJ,1';
  const result = await render(`2026-01-01 QR_VINCULACION=${value}\n`);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /[\u2580\u2584\u2588]/);
  assert.match(result.stdout, /\x1b\[37m\x1b\[40m[\s\S]*\x1b\[0m/);
  assert.doesNotMatch(result.stdout + result.stderr, /https:\/\/wa\.me/);
});

test('rechaza datos inválidos sin imprimirlos', async () => {
  const result = await render('secret-not-a-qr\n');
  assert.equal(result.code, 1);
  assert.match(result.stderr, /no parece contener un QR/);
  assert.doesNotMatch(result.stdout + result.stderr, /secret-not-a-qr/);
});

test('admite el enlace sin prefijo ni salto final', async () => {
  const result = await render('https://wa.me/settings/linked_devices#ref,AQID,BAUG,BwgJ,1');
  assert.equal(result.code, 0);
});

test('acepta el formato generado por la versión instalada de Baileys', async () => {
  const key = Buffer.alloc(32, 42).toString('base64');
  const value = buildPairingQRData('2@ref:ejemplo', key, key, key, Browsers.macOS('Desktop'));
  const result = await render(`QR_VINCULACION=${value}\n`);
  assert.equal(result.code, 0);
  assert.doesNotMatch(result.stdout + result.stderr, /https:\/\/wa\.me/);
});

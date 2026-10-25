/**
 * Capturas de tela da ferramenta (dev, opcional).
 *
 * Sobe um Chrome headless via CDP, abre o dashboard, clica no Codificador AV1,
 * escaneia uma pasta de vídeos e acompanha um job. Serve para inspeção visual
 * e para provar que a ferramenta carrega dentro do hub.
 *
 * Uso:
 *   node tests/shots.mjs <pasta-com-videos> [url-do-dashboard]
 *   AV1_SHOTS_INPUT=... node tests/shots.mjs
 *
 * Requer Chrome em "C:\Program Files\Google\Chrome\Application\chrome.exe"
 * (ou CHROME_PATH) e o runner do dashboard rodando.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const INPUT = process.argv[2] || process.env.AV1_SHOTS_INPUT || '';
const URL_TARGET = process.argv[3] || process.env.AV1_DASHBOARD || 'http://127.0.0.1:8899/';
const PORT = Number(process.env.AV1_CDP_PORT || 9336);
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const OUT = resolve(import.meta.dirname, 'shots');

if (!existsSync(CHROME)) {
  console.error(`Chrome não encontrado em ${CHROME}`);
  process.exit(1);
}
if (!INPUT || !existsSync(INPUT)) {
  console.error('Informe uma pasta com vídeos: node tests/shots.mjs <pasta>');
  process.exit(1);
}

mkdirSync(OUT, { recursive: true });
const userDataDir = mkdtempSync(join(tmpdir(), 'av1-shots-'));
const chrome = spawn(CHROME, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--hide-scrollbars',
  '--force-color-profile=srgb', '--disable-lcd-text',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${userDataDir}`, 'about:blank',
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function wsUrl() {
  for (let i = 0; i < 80; i++) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/json/version`);
      const data = await response.json();
      if (data.webSocketDebuggerUrl) return data.webSocketDebuggerUrl;
    } catch { /* subindo */ }
    await sleep(250);
  }
  throw new Error('DevTools não subiu');
}

async function main() {
  const ws = new WebSocket(await wsUrl());
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

  let id = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id).resolve(msg);
      pending.delete(msg.id);
    }
  };
  const raw = (method, params, sessionId) => new Promise((res) => {
    const msgId = ++id;
    pending.set(msgId, { resolve: res });
    ws.send(JSON.stringify({ id: msgId, method, params, ...(sessionId ? { sessionId } : {}) }));
  });

  const target = await raw('Target.createTarget', { url: 'about:blank' });
  const attach = await raw('Target.attachToTarget', { targetId: target.result.targetId, flatten: true });
  const sessionId = attach.result.sessionId;
  const send = (method, params = {}) => raw(method, params, sessionId);

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 980, deviceScaleFactor: 2, mobile: false });

  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (result.result?.exceptionDetails) throw new Error(result.result.exceptionDetails.text);
    return result.result?.result?.value;
  };
  const shot = async (name) => {
    const result = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    writeFileSync(join(OUT, name), Buffer.from(result.result.data, 'base64'));
    console.log('  salvo', name);
  };
  const waitFor = async (expression, timeoutMs = 20000) => {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if (await evaluate(expression)) return true;
      await sleep(250);
    }
    throw new Error(`timeout: ${expression}`);
  };

  await send('Page.navigate', { url: URL_TARGET });
  await waitFor('!!document.querySelector(".tool-link")');
  await sleep(600);
  await shot('01-dashboard.png');

  const clicked = await evaluate(`
    (() => {
      const link = Array.from(document.querySelectorAll('.tool-link'))
        .find((node) => node.textContent.includes('Codificador AV1'));
      if (!link) return false;
      link.click();
      return true;
    })()
  `);
  if (!clicked) throw new Error('ferramenta não apareceu no menu');

  await waitFor('document.querySelector(".av1-runner-card")');
  await waitFor('document.querySelector(".av1-runner-card").dataset.state === "online"');
  await sleep(500);
  await shot('02-ferramenta.png');

  // Preenche pastas e escaneia
  await evaluate(`
    (() => {
      const inputs = document.querySelectorAll('.av1-path-row input');
      inputs[0].value = ${JSON.stringify(INPUT)};
      inputs[1].value = ${JSON.stringify(join(INPUT, 'saida'))};
      inputs[0].dispatchEvent(new Event('input', { bubbles: true }));
      const button = Array.from(document.querySelectorAll('button'))
        .find((node) => node.textContent.trim() === 'Escanear pasta');
      button.click();
      return true;
    })()
  `);
  await waitFor('document.querySelectorAll(".av1-table tbody tr").length > 0');
  await sleep(1200);
  await shot('03-fila.png');

  // Ajusta para um teste rápido e inicia
  await evaluate(`
    (() => {
      const preset = document.querySelector('.field-range');
      preset.value = '13';
      preset.dispatchEvent(new Event('input', { bubbles: true }));
      const numbers = document.querySelectorAll('input[type=number]');
      numbers[0].value = '90';
      numbers[1].value = '250';
      const start = Array.from(document.querySelectorAll('button'))
        .find((node) => node.textContent.trim().startsWith('Iniciar'));
      start.click();
      return true;
    })()
  `);
  await waitFor('document.querySelector(".av1-progress-panel") && !document.querySelector(".av1-progress-panel").hidden');
  await sleep(2500);
  await shot('04-andamento.png');

  await waitFor(`
    (() => {
      const button = Array.from(document.querySelectorAll('button'))
        .find((node) => node.textContent.trim() === 'Em execução…');
      return !button;
    })()
  `, 300000);
  await sleep(1200);
  await evaluate('document.querySelector(".av1-section:nth-of-type(4)") && 0');
  await shot('05-resultado.png');

  // Log aberto, para conferir legibilidade
  await evaluate(`
    (() => {
      const details = document.querySelector('.av1-log-panel');
      if (details) { details.open = true; details.scrollIntoView({ block: 'center' }); }
      return true;
    })()
  `);
  await sleep(600);
  await shot('06-registro.png');

  ws.close();
}

main()
  .catch((error) => { console.error('falha:', error.message); process.exitCode = 1; })
  .finally(async () => {
    await sleep(200);
    chrome.kill();
    await sleep(300);
    try { rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ok */ }
  });

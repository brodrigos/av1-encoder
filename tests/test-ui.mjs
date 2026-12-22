/**
 * Testes da interface em jsdom (opcional).
 *
 * Monta a ferramenta num DOM real com um "serviço local" de mentira e clica de
 * verdade: verifica o aviso de runner offline, o escaneamento, a seleção e o
 * POST que inicia o job, a mensagem quando o serviço está fora e o cartão de
 * atualização. Sem jsdom instalado, sai com 0 e um aviso.
 *
 * Uso: cd tests && npm install && node test-ui.mjs
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const require = createRequire(import.meta.url);
const ROOT = resolve(import.meta.dirname, '..');

let JSDOM;
try {
  ({ JSDOM } = require('jsdom'));
} catch {
  console.log('jsdom não instalado — teste de interface ignorado.');
  console.log('Para rodar: cd tests && npm install && node test-ui.mjs');
  process.exit(0);
}

const coreSource = readFileSync(resolve(ROOT, 'lib', 'av1-core.js'), 'utf8');
const toolSource = readFileSync(resolve(ROOT, 'tool.js'), 'utf8');

let passed = 0;
const failures = [];

function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`✓ ${name}`); })
    .catch((err) => {
      failures.push({ name, err });
      console.error(`✗ ${name}\n    ${err.message}`);
    });
}

function eq(actual, expected, message = '') {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${message} esperado ${b}, recebido ${a}`);
}

function ok(value, message = 'valor falsy') {
  if (!value) throw new Error(message);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Cria um "navegador" com o shell falso e fetch controlável. */
function createHarness({ fetchImpl }) {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>
    <div id="toast-host"></div>
    <div id="tool-body"></div>
    <div id="footer"></div>
  </body></html>`, {
    url: 'http://127.0.0.1:8899/',
    pretendToBeVisual: true,
    runScripts: 'outside-only',
  });
  const { window } = dom;
  const registered = [];
  const closeHandlers = [];

  function el(tag, props = {}, children = []) {
    const node = window.document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === null || value === undefined) continue;
      if (key === 'class') node.className = value;
      else if (key === 'html') node.innerHTML = value;
      else if (key === 'text') node.textContent = value;
      else if (key === 'dataset') Object.assign(node.dataset, value);
      else if (key.startsWith('on') && typeof value === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
      else if (value === true) node.setAttribute(key, '');
      else if (value !== false) node.setAttribute(key, value);
    }
    for (const child of [].concat(children)) {
      if (child === null || child === undefined || child === false) continue;
      node.append(child.nodeType ? child : window.document.createTextNode(String(child)));
    }
    return node;
  }

  window.Av1Shell = {
    register: (def) => { registered.push(def); },
    el,
    toast: (message, type) => { window.__toasts = window.__toasts || []; window.__toasts.push({ message, type }); },
  };
  window.fetch = (url, init) => fetchImpl(String(url), init || {});

  window.eval(coreSource);
  window.eval(toolSource);

  const def = registered.find((entry) => entry.id === 'av1-encoder');
  if (!def) throw new Error('tool.js não registrou a ferramenta');

  const body = window.document.getElementById('tool-body');
  const footer = window.document.getElementById('footer');
  const ctx = {
    el,
    toast: window.Av1Shell.toast,
    setFooter: (node) => { footer.textContent = ''; if (node) footer.append(node); },
    onClose: (handler) => { if (typeof handler === 'function') closeHandlers.push(handler); },
  };

  def.init(body, ctx);

  return {
    window,
    dom,
    body,
    footer,
    ctx,
    cleanup: () => {
      for (const handler of closeHandlers) handler();
      window.close();
    },
    buttonByText: (text) => Array.from(window.document.querySelectorAll('button'))
      .find((button) => button.textContent.trim().includes(text)),
  };
}

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

/* ==================================================================== */

await test('runner offline: mostra instruções e esconde o formulário', async () => {
  const harness = createHarness({ fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); } });
  await sleep(50);
  const card = harness.body.querySelector('.av1-runner-card');
  eq(card.dataset.state, 'offline');
  ok(card.textContent.includes('Serviço local offline'));
  ok(card.textContent.includes('node runner/server.mjs'));
  ok(harness.body.querySelector('.av1-main').hidden);
  ok(!harness.buttonByText('Iniciar'), 'rodapé não deveria oferecer Iniciar offline');
  harness.cleanup();
});

await test('runner online: escaneia, lista e inicia o job', async () => {
  const state = {
    posted: null,
    job: null,
  };
  const files = [
    { path: 'D:\\videos\\A.mkv', name: 'A.mkv', rel: 'A.mkv', size: 1000, duration: 60, width: 1920, height: 1080 },
    { path: 'D:\\videos\\B.mkv', name: 'B.mkv', rel: 'B.mkv', size: 2000, duration: 120, width: 1280, height: 720 },
  ];

  const fetchImpl = async (url, init) => {
    if (url.endsWith('/api/status')) {
      return jsonResponse({
        name: 'Codificador AV1',
        version: '1.0.0',
        encoder: { ok: true, version: '0.11.5', path: 'ab-av1.exe' },
        ffmpeg: { ok: true, version: '7.1' },
        platform: 'win32',
        cpuCount: 8,
        fake: false,
      });
    }
    if (url.includes('/api/jobs') && init.method === 'POST') {
      state.posted = JSON.parse(init.body);
      const created = {
        id: 'av1-teste-1',
        status: 'running',
        mode: 'encode',
        outputDir: 'D:\\saida',
        options: state.posted.options,
        rows: state.posted.files.map((file) => ({
          ...file,
          status: 'analyzing',
          progress: 10,
          crf: null,
          vmaf: null,
          predictedPercent: null,
          attempts: [],
        })),
        stats: { files: 2, done: 0, failed: 0, skipped: 0, pending: 2, inputBytes: 3000, outputBytes: 0, savedPercent: null, avgVmaf: null, avgCrf: null, elapsedSeconds: 0 },
        progress: 12,
        eta: { remainingSeconds: 60, totalSeconds: 60, source: 'previsão do ab-av1' },
        log: [{ seq: 1, ts: Date.now(), level: 'INFO', type: 'job-created', text: 'Job criado.' }],
        logLastSeq: 1,
      };
      state.job = created;
      return jsonResponse({ job: created }, 201);
    }
    if (url.includes('/api/jobs?')) {
      return jsonResponse({ jobs: [] });
    }
    if (url.endsWith('/api/jobs')) {
      return jsonResponse({ jobs: [] });
    }
    if (url.includes('/api/jobs/av1-teste-1')) {
      return jsonResponse({ job: state.job });
    }
    if (url.endsWith('/api/scan')) {
      return jsonResponse({ folder: 'D:\\videos', recursive: true, files });
    }
    if (url.endsWith('/api/probe')) {
      return jsonResponse({ results: files.map((file) => ({ path: file.path, ok: true, duration: file.duration })) });
    }
    if (url.endsWith('/api/plan')) {
      return jsonResponse({ counts: { encode: 2, skip: 0, analyze: 0, invalid: 0 }, options: {}, warnings: [], rows: [], samples: [] });
    }
    return jsonResponse({ error: 'rota não mapeada' }, 404);
  };

  const harness = createHarness({ fetchImpl });
  await sleep(80);

  const card = harness.body.querySelector('.av1-runner-card');
  eq(card.dataset.state, 'online');
  ok(card.textContent.includes('ab-av1 0.11.5'));
  ok(!harness.body.querySelector('.av1-main').hidden);

  // preenche pastas
  const inputs = harness.body.querySelectorAll('.av1-path-row input');
  inputs[0].value = 'D:\\videos';
  inputs[1].value = 'D:\\saida';

  // escaneia (botão do formulário e do rodapé chamam a mesma função)
  harness.buttonByText('Escanear pasta').dispatchEvent(new harness.window.Event('click'));
  await sleep(80);

  const rows = harness.body.querySelectorAll('.av1-table tbody tr');
  eq(rows.length, 2, 'linhas da fila');
  ok(harness.body.querySelector('.av1-queue-head .av1-inline-status').textContent.includes('2 de 2'));

  // inicia
  const start = harness.buttonByText('Iniciar');
  ok(start, 'botão iniciar não encontrado');
  start.dispatchEvent(new harness.window.Event('click'));
  await sleep(100);

  ok(state.posted, 'nada foi enviado ao serviço');
  eq(state.posted.files.length, 2);
  eq(state.posted.outputDir, 'D:\\saida');
  eq(state.posted.options.mode, 'encode');
  eq(state.posted.options.preset, 8);
  eq(state.posted.options.container, 'mkv');

  ok(harness.body.textContent.includes('Analisando'), 'status do job não apareceu');
  ok(harness.body.querySelector('.av1-progress-fill').style.width !== '');
  harness.cleanup();
});

await test('layout: opções avançadas e comando de exemplo visíveis', async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith('/api/status')) {
      return jsonResponse({
        encoder: { ok: true, version: '0.11.5' }, ffmpeg: { ok: true, version: '7' },
        platform: 'win32', cpuCount: 4, fake: false,
      });
    }
    if (url.endsWith('/api/jobs')) return jsonResponse({ jobs: [] });
    return jsonResponse({});
  };
  const harness = createHarness({ fetchImpl });
  await sleep(60);
  ok(harness.body.querySelector('details.av1-details'), 'faltou o bloco avançado');
  const command = harness.body.querySelector('.av1-command');
  ok(command && command.textContent.includes('ab-av1'), 'comando de exemplo vazio');
  harness.cleanup();
});

await test('diálogo de pasta: serviço fora mostra mensagem clara, não "Failed to fetch"', async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith('/api/status')) {
      return jsonResponse({
        encoder: { ok: true, version: '0.11.5' }, ffmpeg: { ok: true, version: '7' },
        platform: 'linux', cpuCount: 4, fake: false,
      });
    }
    if (url.endsWith('/api/jobs')) return jsonResponse({ jobs: [] });
    if (url.includes('/api/browse')) throw new TypeError('Failed to fetch');
    return jsonResponse({});
  };
  const harness = createHarness({ fetchImpl });
  try {
    await sleep(60);
    harness.buttonByText('Procurar…').dispatchEvent(new harness.window.Event('click'));
    await sleep(80);
    const dialog = harness.window.document.querySelector('dialog.av1-dialog');
    ok(dialog, 'diálogo de pasta não abriu');
    const label = dialog.querySelector('.av1-browser-path').textContent;
    ok(label.includes('Serviço local fora do ar'), `mensagem inesperada: ${label}`);
    ok(label.includes('node runner/server.mjs'), `mensagem deveria dizer como iniciar: ${label}`);
    ok(!/Failed to fetch/i.test(dialog.textContent), 'não pode mostrar "Failed to fetch"');
  } finally {
    harness.cleanup();
  }
});

await test('cartão do serviço mostra o andamento e o estado da atualização automática', async () => {
  const cases = [
    [{ enabled: true, status: 'downloading', latest: '1.2.0', progress: 42 }, ['Atualização 1.2.0 baixando… 42%']],
    [{ enabled: true, status: 'ready', latest: '1.2.0', progress: 100 }, ['Atualização 1.2.0 pronta', 'Feche e abra o serviço']],
    [{ enabled: true, status: 'error', available: true, latest: '1.2.0', error: 'HTTP 500' }, ['Atualização 1.2.0 disponível', 'HTTP 500']],
    [{ enabled: true, status: 'up-to-date', current: '1.1.0', latest: null, available: false }, ['Você está na última versão (1.1.0)']],
    [{ enabled: true, status: 'error', available: false, error: 'HTTP 500' }, ['Não foi possível verificar atualização', 'HTTP 500']],
    [{ enabled: false, status: 'disabled' }, []],
  ];
  for (const [update, expected] of cases) {
    const fetchImpl = async (url) => {
      if (url.endsWith('/api/status')) {
        return jsonResponse({
          encoder: { ok: true, version: '0.11.5' }, ffmpeg: { ok: true, version: '7' },
          platform: 'linux', cpuCount: 4, fake: false, update,
        });
      }
      if (url.endsWith('/api/jobs')) return jsonResponse({ jobs: [] });
      return jsonResponse({});
    };
    const harness = createHarness({ fetchImpl });
    try {
      await sleep(60);
      const node = harness.body.querySelector('.av1-runner-update');
      if (!expected.length) {
        ok(!node, `não deveria mostrar linha de atualização no estado ${update.status}`);
      } else {
        ok(node, `faltou a linha de atualização no estado ${update.status}`);
        for (const piece of expected) ok(node.textContent.includes(piece), `"${node.textContent}" deveria conter "${piece}"`);
      }
    } finally {
      harness.cleanup();
    }
  }
});

await test('botão "Verificar atualização" força a checagem e mostra o resultado na hora', async () => {
  const scenarios = [
    [{ enabled: true, status: 'up-to-date', current: '1.1.0', latest: null, available: false, progress: 0, error: null }, ['Você está na última versão (1.1.0)']],
    [{ enabled: true, status: 'downloading', current: '1.1.0', latest: '1.2.0', available: true, progress: 0, error: null }, ['Atualização 1.2.0 baixando… 0%']],
    [{ enabled: true, status: 'error', current: '1.1.0', latest: null, available: false, progress: 0, error: 'GitHub respondeu HTTP 500' }, ['Não foi possível verificar atualização', 'HTTP 500']],
    [{ enabled: false, status: 'disabled', current: '1.1.0', latest: null, available: false, progress: 0, error: null }, ['disponível só no AppImage']],
  ];
  for (const [update, expected] of scenarios) {
    let posted = 0;
    const fetchImpl = async (url, init) => {
      if (url.endsWith('/api/status')) {
        return jsonResponse({
          encoder: { ok: true, version: '0.11.5' }, ffmpeg: { ok: true, version: '7' },
          platform: 'linux', cpuCount: 4, fake: false,
          update: { enabled: update.enabled, status: 'idle', current: '1.1.0' },
        });
      }
      if (url.endsWith('/api/jobs')) return jsonResponse({ jobs: [] });
      if (url.endsWith('/api/update/check')) {
        ok(init.method === 'POST', 'a checagem forçada precisa ser POST');
        posted++;
        return jsonResponse({ update });
      }
      return jsonResponse({});
    };
    const harness = createHarness({ fetchImpl });
    try {
      await sleep(60);
      const button = harness.buttonByText('Verificar atualização');
      ok(button, 'botão "Verificar atualização" não encontrado');
      button.dispatchEvent(new harness.window.Event('click'));
      await sleep(80);
      eq(posted, 1, 'o botão precisa chamar /api/update/check');
      const line = harness.body.querySelector('.av1-runner-update');
      ok(line, `faltou a linha de atualização para ${update.status}`);
      for (const piece of expected) ok(line.textContent.includes(piece), `"${line.textContent}" deveria conter "${piece}"`);
    } finally {
      harness.cleanup();
    }
  }
});

await test('botão "Encerrar serviço" chama POST /api/shutdown e mostra o serviço encerrado', async () => {
  let posted = 0;
  let asked = 0;
  let active = false;
  let allowConfirm = true;
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/api/status')) {
      return jsonResponse({
        encoder: { ok: true, version: '0.11.5' }, ffmpeg: { ok: true, version: '7' },
        platform: 'linux', cpuCount: 4, fake: false, active,
        update: { enabled: true, status: 'up-to-date', current: '1.3.0', latest: null, available: false, progress: 0, error: null },
      });
    }
    if (url.endsWith('/api/jobs')) return jsonResponse({ jobs: [] });
    if (url.endsWith('/api/shutdown')) {
      ok(init.method === 'POST', 'encerrar precisa ser POST');
      posted++;
      return jsonResponse({ ok: true });
    }
    return jsonResponse({});
  };

  // Sem encode em andamento: encerra direto, sem perguntar.
  const harness = createHarness({ fetchImpl });
  try {
    harness.window.confirm = () => { asked++; return allowConfirm; };
    await sleep(60);
    const button = harness.buttonByText('Encerrar serviço');
    ok(button, 'botão "Encerrar serviço" não encontrado');
    button.dispatchEvent(new harness.window.Event('click'));
    await sleep(80);
    eq(posted, 1, 'o botão precisa chamar /api/shutdown');
    eq(asked, 0, 'sem encode ativo não deve perguntar nada');
    const card = harness.body.querySelector('.av1-runner-card');
    eq(card.dataset.state, 'offline');
    ok(card.textContent.includes('Serviço encerrado'), `cartão deveria dizer que encerrou: ${card.textContent}`);
    ok(card.textContent.includes('node runner/server.mjs'), 'deve mostrar como iniciar de novo');
    ok(harness.body.querySelector('.av1-main').hidden, 'o formulário deve ficar escondido com o serviço encerrado');
  } finally {
    harness.cleanup();
  }

  // Com encode em andamento: pergunta antes; "não" mantém o serviço ligado.
  posted = 0; asked = 0; active = true; allowConfirm = false;
  const busy = createHarness({ fetchImpl });
  try {
    busy.window.confirm = () => { asked++; return allowConfirm; };
    await sleep(60);
    busy.buttonByText('Encerrar serviço').dispatchEvent(new busy.window.Event('click'));
    await sleep(80);
    eq(asked, 1, 'com encode ativo precisa perguntar antes de encerrar');
    eq(posted, 0, 'recusar a confirmação não pode chamar /api/shutdown');
    eq(busy.body.querySelector('.av1-runner-card').dataset.state, 'online');
  } finally {
    busy.cleanup();
  }
});

/* ==================================================================== */

console.log(`\n${passed} teste(s) de interface passaram, ${failures.length} falharam.`);
if (failures.length) {
  process.exitCode = 1;
  for (const failure of failures) console.error(`\n--- ${failure.name}\n${failure.err.stack}`);
}

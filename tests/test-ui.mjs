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
const immichSource = readFileSync(resolve(ROOT, 'immich-panel.js'), 'utf8');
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
  window.eval(immichSource);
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
  ok(!/Iniciar/.test(harness.footer.textContent), 'rodapé não deveria oferecer Iniciar offline');
  ok(!harness.body.querySelector('.av1-tab-panel[data-panel="immich"] .av1-phase button.btn-primary:not([disabled])'), 'nenhuma fase do Immich deveria estar acionável offline');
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
  const start = Array.from(harness.footer.querySelectorAll('button')).find((button) => button.textContent.trim().startsWith('Iniciar'));
  ok(start, 'botão iniciar não encontrado');
  start.dispatchEvent(new harness.window.Event('click'));
  await sleep(100);

  ok(state.posted, 'nada foi enviado ao serviço');
  eq(state.posted.files.length, 2);
  eq(state.posted.outputDir, 'D:\\saida');
  eq(state.posted.options.mode, 'encode');
  eq(state.posted.options.preset, 8);
  eq(state.posted.options.container, 'mkv');
  eq(state.posted.options.lowPriority, true, 'Conversor deveria enviar lowPriority=true');
  ok(Array.from(harness.body.querySelectorAll('.av1-switch, .switch, label')).some((n) => n.textContent.includes('Baixa prioridade (segundo plano)')),
    'switch de baixa prioridade deveria existir no Conversor');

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
        update: { enabled: true, status: 'up-to-date', current: '1.4.0', latest: null, available: false, progress: 0, error: null },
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

await test('aba Immich: conexão, pastas, opções, listagem, fases, relatório e rodapé próprio', async () => {
  const state = {
    scanned: false,
    noGain: false,
    runState: 'idle',
    activePhase: null,
    pauseRequested: false,
    calls: [],
    config: {
      serverUrl: 'http://192.168.1.130:2283', apiKey: '', apiKeySet: true,
      workDir: 'D:\\av1\\work', backupDir: '',
      options: { encoder: 'libsvtav1', preset: 8, minVmaf: 97, maxEncodedPercent: 100, samples: null, sampleDuration: null, pixFormat: null, keyint: null, svt: [], enc: [], vfilter: '', container: 'auto', concurrency: 1, minSavingsPercent: 5, replaceStrategy: 'auto', lowPriority: true, maxThreads: 0 },
    },
  };
  const emptyCounts = { pending: 0, analyzing: 0, analyzed: 0, converting: 0, verified: 0, replacing: 0, replaced: 0, 'no-gain': 0, skipped: 0, failed: 0 };
  const emptySummary = {
    total: 0, totalBytes: 0, counts: emptyCounts, analyzedCount: 0, convertedCount: 0, replacedCount: 0,
    predictedInputBytes: 0, predictedOutputBytes: 0, predictedSavedBytes: 0, predictedSavedPercent: null,
    confirmedInputBytes: 0, confirmedOutputBytes: 0, confirmedSavedBytes: 0, confirmedSavedPercent: null,
    replacedSavedBytes: 0, avgVmaf: null, avgCrf: null,
  };
  const asset = {
    id: 'a1', name: 'Ferias.mp4', size: 1000, durationMs: 3000, status: 'pending', failedPhase: null,
    crf: null, vmaf: null, estimatedBytes: null, predictedPercent: null, source: null, encoded: null,
    backup: null, replace: null, reason: null, error: null, missing: false, progress: null,
    fileCreatedAt: '2021-07-14T08:09:10.000Z',
  };
  const scannedSummary = {
    ...emptySummary,
    total: 1,
    totalBytes: 1000,
    counts: { ...emptyCounts, pending: 1 },
  };
  const noGainSummary = {
    ...emptySummary,
    total: 1,
    totalBytes: 1000,
    counts: { ...emptyCounts, 'no-gain': 1 },
  };
  const makeSession = () => ({
    runState: state.runState,
    activePhase: state.activePhase,
    pauseRequested: state.pauseRequested,
    active: state.runState === 'running' ? [{ id: 'a1', phase: state.activePhase }] : [],
    summary: state.scanned ? (state.noGain ? noGainSummary : scannedSummary) : emptySummary,
    server: {
      serverVersion: { major: 4, minor: 0, patch: 1 }, user: { email: 'eu@exemplo.com' },
      detected: 'copy', chosen: 'copy', replaceSupported: false,
      warning: 'A lixeira do Immich ocupa espaço até ser esvaziada.', checkedAt: 123,
    },
    config: state.config,
    paths: { workDir: state.config.workDir, backupDir: state.config.backupDir, backupConfigured: Boolean(state.config.backupDir), backupError: null },
    options: state.config.options,
    eligibility: { analyze: state.scanned && !state.noGain && state.runState === 'idle' ? 1 : 0, convert: 0, replace: 0 },
    failedByPhase: { analyze: 0, convert: 0, replace: 0 },
    progress: state.activePhase
      ? { phase: state.activePhase, percent: 42, done: 0, total: 1, active: 1, finished: false }
      : null,
    log: [{ seq: 1, at: Date.now(), level: 'info', text: 'Listagem do Immich: 1 vídeo(s); 1 novo(s).' }],
    logSeq: 1,
  });

  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    if (url.endsWith('/api/status')) {
      return jsonResponse({
        encoder: { ok: true, version: '0.11.5' }, ffmpeg: { ok: true, version: '7' },
        platform: 'linux', cpuCount: 4, fake: false,
      });
    }
    if (url.includes('/api/immich/session')) return jsonResponse(makeSession());
    if (url.includes('/api/immich/assets')) {
      const current = state.noGain ? { ...asset, status: 'no-gain', reason: 'sem ganho' } : asset;
      return jsonResponse({
        total: state.scanned ? 1 : 0,
        filtered: state.scanned ? 1 : 0,
        offset: 0,
        limit: 50,
        assets: state.scanned ? [current] : [],
        summary: state.scanned ? (state.noGain ? noGainSummary : scannedSummary) : emptySummary,
      });
    }
    if (url.endsWith('/api/immich/config') && method === 'POST') {
      const body = JSON.parse(init.body);
      state.calls.push({ path: '/api/immich/config', body });
      state.config = {
        ...state.config,
        serverUrl: body.serverUrl ?? state.config.serverUrl,
        workDir: body.workDir ?? state.config.workDir,
        backupDir: body.backupDir ?? state.config.backupDir,
        apiKey: '',
        apiKeySet: state.config.apiKeySet || Boolean(body.apiKey),
        options: { ...state.config.options, ...(body.options || {}) },
      };
      return jsonResponse({ config: state.config });
    }
    if (url.endsWith('/api/immich/scan') && method === 'POST') {
      state.calls.push({ path: '/api/immich/scan' });
      state.scanned = true;
      return jsonResponse({ ...makeSession(), added: 1, total: 1 });
    }
    if (url.endsWith('/api/immich/start') && method === 'POST') {
      const body = JSON.parse(init.body);
      state.calls.push({ path: '/api/immich/start', body });
      state.runState = 'running';
      state.activePhase = body.phase;
      return jsonResponse(makeSession());
    }
    if (url.endsWith('/api/immich/pause') && method === 'POST') {
      state.calls.push({ path: '/api/immich/pause' });
      state.pauseRequested = true;
      return jsonResponse(makeSession());
    }
    if (url.endsWith('/api/immich/resume') && method === 'POST') {
      state.calls.push({ path: '/api/immich/resume' });
      state.runState = 'running';
      state.pauseRequested = false;
      return jsonResponse(makeSession());
    }
    if (url.endsWith('/api/immich/cancel') && method === 'POST') {
      state.calls.push({ path: '/api/immich/cancel' });
      state.runState = 'idle';
      state.activePhase = null;
      state.pauseRequested = false;
      return jsonResponse(makeSession());
    }
    if (url.includes('/api/jobs')) return jsonResponse({ jobs: [] });
    return jsonResponse({ error: 'rota não mapeada' }, 404);
  };

  const harness = createHarness({ fetchImpl });
  try {
    harness.window.confirm = () => true;
    await sleep(80);
    const tab = harness.buttonByText('Immich');
    ok(tab, 'aba Immich não encontrada');
    tab.dispatchEvent(new harness.window.Event('click'));
    await sleep(80);

    const panel = harness.body.querySelector('.av1-tab-panel[data-panel="immich"]');
    ok(panel && !panel.hidden, 'painel do Immich deveria estar visível');
    const conversor = harness.body.querySelector('.av1-tab-panel[data-panel="conversor"]');
    ok(conversor.hidden, 'conversor deveria ficar escondido');
    ok(/pronto/i.test(harness.footer.textContent), `rodapé do Immich ausente: ${harness.footer.textContent}`);

    // cartão do servidor e aviso da estratégia cópia
    const cards = panel.querySelectorAll('.av1-runner-card');
    const serverCard = cards[cards.length - 1];
    eq(serverCard.dataset.state, 'online');
    ok(serverCard.textContent.includes('Immich 4.0.1'), serverCard.textContent);
    ok(serverCard.textContent.includes('eu@exemplo.com'), serverCard.textContent);

    // três fases e aviso de backup obrigatório na substituição
    eq(panel.querySelectorAll('.av1-phase').length, 3);
    const replaceCard = panel.querySelector('.av1-phase[data-phase="replace"]');
    ok(replaceCard.textContent.includes('Backup obrigatório'), 'deveria exigir a pasta de backup');
    ok(replaceCard.querySelector('button.btn-primary').disabled, 'substituir deve começar desabilitado sem backup e sem verificados');
    ok(serverCard.textContent.includes('lixeira'), 'aviso da estratégia cópia no cartão do servidor');

    // campos preenchidos com a configuração salva
    const values = Array.from(panel.querySelectorAll('input')).map((input) => input.value);
    ok(values.includes('http://192.168.1.130:2283'), 'URL do Immich não preenchida');
    ok(values.includes('97'), 'VMAF alvo 97 não preenchido');
    ok(values.includes('D:\\av1\\work'), 'pasta de trabalho não preenchida');
    ok(panel.textContent.includes('VMAF alvo'), 'rótulo do VMAF ausente');
    ok(panel.textContent.includes('Pasta de backup'), 'rótulo do backup ausente');
    ok(panel.textContent.includes('Limite de threads com o PC em uso'), 'rótulo do limite de threads ausente');
    ok(values.includes('0'), 'limite de threads padrão 0 não preenchido');
    const prioritySwitch = panel.querySelector('.av1-im-priority input[type="checkbox"]');
    ok(prioritySwitch && prioritySwitch.checked, 'opção de baixa prioridade deveria vir ligada');
    ok(panel.textContent.includes('Baixa prioridade'), 'rótulo da baixa prioridade ausente');

    // donut de progresso começa escondido (nenhuma fase rodou)
    const donutBox = panel.querySelector('.av1-im-progress');
    ok(donutBox && donutBox.hidden, 'donut de progresso deveria começar escondido');
    ok(panel.querySelector('.av1-im-intro .av1-lede'), 'texto de apresentação deveria ficar ao lado do donut');

    // listar vídeos: salva config e chama /api/immich/scan
    harness.buttonByText('Listar vídeos do Immich').dispatchEvent(new harness.window.Event('click'));
    await sleep(150);
    const configCall = state.calls.find((c) => c.path === '/api/immich/config');
    ok(configCall && configCall.body.options.lowPriority === true, 'salvar deveria enviar lowPriority=true');
    ok(state.calls.some((c) => c.path === '/api/immich/config'), 'listar deveria salvar a configuração antes');
    ok(state.calls.some((c) => c.path === '/api/immich/scan'), 'listar deveria chamar /api/immich/scan');
    const rows = panel.querySelectorAll('.av1-im-table tbody tr');
    eq(rows.length, 1);
    ok(rows[0].textContent.includes('Ferias.mp4'), rows[0].textContent);
    ok(panel.querySelector('.av1-im-table').textContent.includes('Pendente'));
    const videoLink = rows[0].querySelector('a.av1-im-link');
    ok(videoLink, 'nome do vídeo deveria ser um link para o Immich');
    eq(videoLink.getAttribute('href'), 'http://192.168.1.130:2283/photos/a1');
    eq(videoLink.getAttribute('target'), '_blank');
    const tilesText = panel.querySelector('.av1-tiles').textContent;
    ok(tilesText.includes('Vídeos') && tilesText.includes('Economia prevista'), 'tiles do relatório');
    ok(panel.querySelector('.av1-im-log').textContent.includes('Listagem do Immich'), 'log da sessão');
    ok(panel.querySelector('[data-section="immich-table"]').textContent.includes('1–1 de 1'), 'paginação');
    const csvLink = Array.from(panel.querySelectorAll('a')).find((a) => a.getAttribute('href') === '/api/immich/report.csv');
    ok(csvLink, 'link do CSV ausente');

    // iniciar análise
    const analyzeCard = panel.querySelector('.av1-phase[data-phase="analyze"]');
    const analyzeBtn = analyzeCard.querySelector('button.btn-primary');
    ok(!analyzeBtn.disabled, 'iniciar análise deveria estar habilitado com 1 pendente');
    analyzeBtn.dispatchEvent(new harness.window.Event('click'));
    await sleep(150);
    const startCall = state.calls.find((c) => c.path === '/api/immich/start');
    ok(startCall, 'não chamou /api/immich/start');
    eq(startCall.body, { phase: 'analyze', reanalyze: false });
    ok(/Análise em execução/.test(harness.footer.textContent), harness.footer.textContent);
    ok(!donutBox.hidden, 'donut de progresso deveria aparecer com a etapa em execução');
    eq(donutBox.dataset.phase, 'analyze');
    eq(donutBox.querySelector('.av1-im-donut-pct').textContent, '42%');
    ok(Number(donutBox.querySelector('.av1-im-donut-fill').getAttribute('stroke-dasharray').split(' ')[0]) > 40,
      'arco do donut deveria acompanhar o percentual');
    ok(donutBox.textContent.includes('Análise') && donutBox.textContent.includes('em execução'), donutBox.textContent);
    const pauseBtn = Array.from(harness.footer.querySelectorAll('button')).find((b) => b.textContent.trim() === 'Pausar');
    ok(pauseBtn && !pauseBtn.disabled, 'botão Pausar deveria estar ativo');
    pauseBtn.dispatchEvent(new harness.window.Event('click'));
    await sleep(100);
    ok(state.calls.some((c) => c.path === '/api/immich/pause'), 'não chamou /api/immich/pause');

    // pausado → Retomar no rodapé
    state.runState = 'paused';
    state.pauseRequested = false;
    state.scanned = true;
    await sleep(1400);
    ok(!donutBox.hidden && donutBox.textContent.includes('pausada'), `donut deveria aparecer pausado: ${donutBox.textContent}`);
    const resumeBtn = Array.from(harness.footer.querySelectorAll('button')).find((b) => b.textContent.trim() === 'Retomar');
    ok(resumeBtn && !resumeBtn.hidden, 'botão Retomar deveria aparecer pausado');
    resumeBtn.dispatchEvent(new harness.window.Event('click'));
    await sleep(100);
    ok(state.calls.some((c) => c.path === '/api/immich/resume'), 'não chamou /api/immich/resume');

    // cancelar
    const cancelBtn = Array.from(harness.footer.querySelectorAll('button')).find((b) => b.textContent.trim() === 'Cancelar');
    ok(cancelBtn && !cancelBtn.hidden, 'botão Cancelar deveria estar disponível');
    cancelBtn.dispatchEvent(new harness.window.Event('click'));
    await sleep(100);
    ok(state.calls.some((c) => c.path === '/api/immich/cancel'), 'não chamou /api/immich/cancel');
    ok(donutBox.hidden, 'donut deveria esconder depois de cancelar');

    // "Sem ganho": reanalisar só esses vídeos com um VMAF menor
    state.runState = 'idle';
    state.activePhase = null;
    state.pauseRequested = false;
    state.noGain = true;
    await sleep(1400);
    const reanalyzeRow = analyzeCard.querySelector('.av1-im-reanalyze');
    ok(reanalyzeRow && !reanalyzeRow.hidden, 'controle de reanálise sem ganho deveria aparecer');
    const reanalyzeInput = reanalyzeRow.querySelector('.av1-im-reanalyze-input');
    eq(reanalyzeInput.value, '95', 'VMAF menor sugerido (97 - 2)');
    const reanalyzeBtn = reanalyzeRow.querySelector('.av1-im-reanalyze-btn');
    ok(reanalyzeBtn && !reanalyzeBtn.disabled, 'botão de reanálise sem ganho deveria estar ativo');
    reanalyzeBtn.dispatchEvent(new harness.window.Event('click'));
    await sleep(150);
    const reanalyzeCall = state.calls.filter((c) => c.path === '/api/immich/start').pop();
    eq(reanalyzeCall.body, { phase: 'analyze', reanalyze: false, reanalyzeNoGain: true, vmafTarget: 95 });

    // voltar para o conversor devolve o rodapé do conversor
    harness.buttonByText('Conversor').dispatchEvent(new harness.window.Event('click'));
    await sleep(60);
    ok(!conversor.hidden && panel.hidden, 'conversor deveria reaparecer');
    ok(harness.footer.textContent.includes('Iniciar') || harness.footer.textContent.includes('Serviço'), harness.footer.textContent);
  } finally {
    harness.cleanup();
  }
});

/* ==================================================================== */

console.log(`\n${passed} teste(s) de interface passaram, ${failures.length} falharam.`);
if (failures.length) {
  process.exitCode = 1;
  for (const failure of failures) console.error(`\n--- ${failure.name}\n${failure.err.stack}`);
}

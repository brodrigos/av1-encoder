/**
 * Codificador AV1 — painel
 *
 * Interface para o serviço local (runner). Ela não executa nada sozinha: o
 * navegador não consegue rodar ab-av1. O runner escuta em 127.0.0.1:8901,
 * varre pastas, prepara a fila e transmite o progresso; aqui só decidimos o
 * que fazer e mostramos o que está acontecendo.
 *
 * A página que carrega este arquivo (standalone.html) é servida pelo próprio
 * runner, então as chamadas de API usam a mesma origem.
 */
(function (global) {
  'use strict';

  const C = global.Av1Core;
  const Shell = global.Av1Shell;
  const el = Shell.el;

  const STORAGE = {
    folders: 'av1.folders',
    options: 'av1.options',
  };
  const TERMINAL = ['done', 'failed', 'cancelled', 'interrupted'];

  const state = {
    ctx: null,
    online: false,
    scanning: false,
    scan: null,          // { folder, files: [...] }
    selected: new Set(),
    probing: false,
    job: null,           // detalhe do job em exibição
    jobTimer: null,
    logEntries: [],
    logFilter: 'todos',
    logAutoScroll: true,
    lastLogSeq: 0,
    history: [],
    ui: {},
  };

  /* ==================================================================== */
  /* Helpers                                                              */
  /* ==================================================================== */

  const fmt = {
    bytes: (n) => C.formatBytes(n),
    duration: (s) => C.formatDuration(s),
    eta: (s) => C.formatEta(s),
    percent: (v, d = 1) => C.formatPercent(v, d),
    number: (v, d = 0) => C.formatNumber(v, d),
  };

  // O navegador só rejeita fetch quando não houve resposta nenhuma (serviço
  // fora do ar). "Failed to fetch" não diz nada ao usuário; trocamos por algo
  // que ele possa fazer.
  const SERVICE_DOWN = 'Serviço local fora do ar. Inicie o Codificador AV1 (o AppImage ou "node runner/server.mjs") e tente de novo.';

  async function api(path, init = {}) {
    let response;
    try {
      response = await fetch(path, {
        headers: init.body ? { 'Content-Type': 'application/json' } : undefined,
        ...init,
      });
    } catch (cause) {
      const err = new Error(SERVICE_DOWN);
      err.network = true;
      err.cause = cause;
      throw err;
    }
    let payload = null;
    try { payload = await response.json(); } catch { /* sem JSON */ }
    if (!response.ok) {
      const message = payload?.error || `HTTP ${response.status}`;
      const err = new Error(message);
      err.status = response.status;
      err.payload = payload;
      throw err;
    }
    return payload;
  }

  function store(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* modo privado */ }
  }

  function loadStore(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function basename(path) {
    return C.basename(path);
  }

  function selectedFiles() {
    if (!state.scan) return [];
    return state.scan.files.filter((file) => state.selected.has(file.path));
  }

  function statusLabel(status) {
    return C.STATUS[status] || status;
  }

  /* ==================================================================== */
  /* Montagem                                                             */
  /* ==================================================================== */

  function init(body, ctx) {
    state.ctx = ctx;
    state.online = false;
    state.scan = null;
    state.selected = new Set();
    state.job = null;
    state.logEntries = [];
    state.lastLogSeq = 0;
    state.updateExplicit = false;
    state.active = false;

    clearInterval(state.jobTimer);
    state.jobTimer = null;
    clearTimeout(state.statusTimer);
    state.statusTimer = null;

    const intro = el('p', {
      class: 'av1-lede',
      text: 'CRF escolhido por VMAF, encode em lote pelo ab-av1. O trabalho roda no serviço local; '
        + 'esta tela só controla a fila.',
    });
    const statusCard = el('div', { class: 'av1-runner-card', 'data-state': 'checking' });
    const main = el('div', { class: 'av1-main', hidden: true });

    const folders = buildFolders();
    const options = buildOptions();
    const queue = buildQueue();
    const progress = buildProgress();
    const results = buildResults();
    const history = buildHistory();
    const log = buildLog();

    main.append(folders.node, options.node, queue.node, progress.node, results.node, history.node, log.node);

    // Ações principais ficam no rodapé fixo (fora da rolagem da página).
    const startBtn = el('button', {
      class: 'btn btn-primary',
      type: 'button',
      disabled: true,
      onclick: startJob,
    }, [el('span', { text: 'Iniciar codificação' })]);

    const footerStatus = el('span', { class: 'action-status' });
    const footer = el('div', { class: 'av1-footer' }, [startBtn, footerStatus]);

    state.ui = {
      ...folders.ui,
      ...options.ui,
      ...queue.ui,
      ...progress.ui,
      ...results.ui,
      ...history.ui,
      ...log.ui,
      statusCard,
      main,
      footer,
      startBtn,
      footerStatus,
    };

    body.append(intro, statusCard, main);
    ctx.setFooter(footer);
    ctx.onClose?.(() => {
      clearInterval(state.jobTimer);
      state.jobTimer = null;
      clearTimeout(state.statusTimer);
      state.statusTimer = null;
    });

    folders.sync();
    options.sync();
    checkRunner();
  }

  /* -------------------------------------------------------------- runner */

  const STATUS_REFRESH_MS = 20000;

  async function checkRunner({ quiet = false } = {}) {
    const card = state.ui.statusCard;
    if (!quiet) {
      card.dataset.state = 'checking';
      card.textContent = '';
      card.append(el('span', { class: 'av1-dot' }), el('span', { text: 'Verificando o serviço local…' }));
    }

    try {
      const env = await api('/api/status');
      state.online = true;
      renderRunnerOnline(env);
      state.ui.main.hidden = false;
      // Sem serviço não há o que iniciar: o rodapé só aparece quando dá para usar.
      state.ctx.setFooter(state.ui.footer);
      if (!quiet) {
        await refreshJobs();
        const active = state.history.find((job) => !TERMINAL.includes(job.status));
        if (active && !state.job) await openJob(active.id, { quiet: true });
      }
      updateFooter();
      scheduleStatusRefresh();
    } catch (err) {
      clearTimeout(state.statusTimer);
      state.statusTimer = null;
      console.warn('[AV1] serviço local indisponível:', err.message);
      state.online = false;
      state.active = false;
      state.ui.main.hidden = true;
      state.ctx.setFooter(null);
      renderRunnerOffline(err);
      updateFooter();
    }
  }

  /** A atualização baixa em segundo plano; o cartão do serviço mostra o andamento. */
  function scheduleStatusRefresh() {
    clearTimeout(state.statusTimer);
    state.statusTimer = setTimeout(() => { checkRunner({ quiet: true }); }, STATUS_REFRESH_MS);
  }

  function renderRunnerOnline(env) {
    const card = state.ui.statusCard;
    card.dataset.state = 'online';
    card.textContent = '';
    state.active = Boolean(env.active);

    const encode = env.encoder || {};
    const ffmpeg = env.ffmpeg || {};
    const abOk = encode.ok;
    const facts = [
      abOk ? `ab-av1 ${encode.version || '?'}` : 'ab-av1 sem resposta',
      `ffmpeg ${ffmpeg.version || (ffmpeg.ok ? 'ok' : 'ausente')}`,
      `${env.cpuCount} núcleos`,
      env.platform,
      env.fake ? 'modo teste' : null,
    ].filter(Boolean);

    card.append(
      el('span', { class: 'av1-dot' }),
      el('div', { class: 'av1-runner-text' }, [
        el('strong', { text: abOk ? 'Serviço local ativo' : 'Serviço ativo, mas o ab-av1 não respondeu' }),
        el('span', { text: facts.join(' · ') }),
      ]),
      el('button', {
        class: 'btn btn-ghost btn-sm',
        type: 'button',
        onclick: () => checkRunner(),
      }, [el('span', { text: 'Verificar' })]),
      el('button', {
        class: 'btn btn-ghost btn-sm',
        type: 'button',
        onclick: (event) => checkUpdateNow(event.currentTarget),
      }, [el('span', { text: 'Verificar atualização' })]),
      el('button', {
        class: 'btn btn-ghost btn-sm',
        type: 'button',
        onclick: (event) => shutdownService(event.currentTarget),
      }, [el('span', { text: 'Encerrar serviço' })]),
    );

    if (!abOk) {
      card.append(el('div', { class: 'av1-runner-warn' }, [
        el('strong', { text: 'ab-av1 não encontrado.' }),
        el('p', { text: encode.error || 'Instale o ab-av1 (cargo install ab-av1) ou defina AB_AV1_PATH antes de iniciar o serviço.' }),
        el('code', { text: 'set AB_AV1_PATH=D:\\caminho\\ab-av1.exe' }),
      ]));
    }

    renderUpdateLine(card, env.update, { explicit: state.updateExplicit });
  }

  /** Texto do cartão para o estado do atualizador (vazio = nada a dizer). */
  function describeUpdate(update, { explicit = false } = {}) {
    if (!update) return '';
    if (!update.enabled) {
      return explicit ? 'Atualização automática disponível só no AppImage (rodando do código não há arquivo para trocar).' : '';
    }
    if (update.status === 'checking') return 'Procurando versão nova…';
    if (update.status === 'downloading') return `Atualização ${update.latest} baixando… ${Math.round(update.progress || 0)}%`;
    if (update.status === 'ready') return `Atualização ${update.latest} pronta. Feche e abra o serviço de novo para usá-la.`;
    if (update.status === 'up-to-date') return `Você está na última versão (${update.current || '?'}).`;
    if (update.status === 'error') {
      return update.available
        ? `Atualização ${update.latest} disponível, mas não deu para baixar: ${update.error}`
        : `Não foi possível verificar atualização: ${update.error}`;
    }
    return '';
  }

  /** Redesenha só a linha de atualização do cartão do serviço. */
  function renderUpdateLine(card, update, options = {}) {
    const old = card.querySelector('.av1-runner-update');
    if (old) old.remove();
    const text = describeUpdate(update, options);
    if (!text) return;
    card.append(el('p', { class: 'av1-runner-update', 'data-status': update.status, text }));
  }

  /** Botão "Verificar atualização": força a consulta e mostra o resultado na hora. */
  async function checkUpdateNow(button) {
    state.updateExplicit = true;
    if (button) button.disabled = true;
    const card = state.ui.statusCard;
    renderUpdateLine(card, { enabled: true, status: 'checking' }, { explicit: true });
    try {
      const { update } = await api('/api/update/check', { method: 'POST', body: '{}' });
      renderUpdateLine(card, update, { explicit: true });
    } catch (err) {
      renderUpdateLine(card, { enabled: true, status: 'error', available: false, error: err.message }, { explicit: true });
    } finally {
      if (button) button.disabled = false;
    }
  }

  /** Botão "Encerrar serviço": pede ao runner que desligue (sem terminal não há Ctrl+C). */
  async function shutdownService(button) {
    if (state.active) {
      const proceed = window.confirm(
        'Há um encode em andamento. Encerrar o serviço interrompe o arquivo atual; '
        + 'ao abrir de novo, use Retomar para continuar. Encerrar mesmo assim?',
      );
      if (!proceed) return;
    }
    if (button) button.disabled = true;
    try {
      await api('/api/shutdown', { method: 'POST', body: '{}' });
    } catch (err) {
      if (button) button.disabled = false;
      state.ctx.toast(`Falha ao encerrar: ${err.message}`, 'error');
      return;
    }
    clearTimeout(state.statusTimer);
    state.statusTimer = null;
    state.online = false;
    state.active = false;
    state.ui.main.hidden = true;
    state.ctx.setFooter(null);
    renderRunnerOffline(null, { stopped: true });
    updateFooter();
  }

  function renderRunnerOffline(error, { stopped = false } = {}) {
    const card = state.ui.statusCard;
    card.dataset.state = 'offline';
    card.textContent = '';

    const command = 'node runner/server.mjs';

    card.append(
      el('span', { class: 'av1-dot' }),
      el('div', { class: 'av1-runner-text' }, [
        el('strong', { text: stopped ? 'Serviço encerrado' : 'Serviço local offline' }),
        el('span', {
          text: stopped ? 'Encerrado por você. Para usar o painel de novo, inicie o serviço.' : 'O serviço não respondeu.',
          title: error?.message || '',
        }),
      ]),
      el('div', { class: 'av1-offline-row' }, [
        el('code', { text: command }),
        el('button', {
          class: 'btn btn-secondary btn-sm', type: 'button',
          onclick: async () => {
            try {
              await navigator.clipboard.writeText(command);
              state.ctx.toast('Comando copiado.', 'success');
            } catch {
              state.ctx.toast('Não foi possível copiar.', 'warning');
            }
          },
        }, [el('span', { text: 'Copiar' })]),
        el('span', { class: 'av1-offline-note', text: 'ou dê duplo clique em iniciar-av1-encoder.cmd.' }),
      ]),
    );
  }

  /* -------------------------------------------------------------- pastas */

  function buildFolders() {
    const saved = loadStore(STORAGE.folders, {});
    const input = el('input', {
      class: 'field-input',
      type: 'text',
      placeholder: 'Ex.: D:\\Videos\\Entrada',
      spellcheck: 'false',
      value: saved.input || '',
    });
    const output = el('input', {
      class: 'field-input',
      type: 'text',
      placeholder: 'Vazio = ao lado de cada original',
      spellcheck: 'false',
      value: saved.output || '',
    });

    const recursive = makeSwitch({
      title: 'Incluir subpastas',
      help: 'Varre a pasta escolhida até 6 níveis.',
      checked: saved.recursive !== false,
      onchange: () => {},
    });

    const scanBtn = el('button', {
      class: 'btn btn-secondary',
      type: 'button',
      onclick: () => scanFolder(),
    }, [el('span', { text: 'Escanear pasta' })]);

    const scanStatus = el('span', { class: 'av1-inline-status', text: 'Nenhuma pasta escaneada ainda.' });

    // Cada pasta é uma linha só: rótulo, caminho e as ações daquele caminho.
    const inputRow = el('div', { class: 'av1-path-row' }, [
      el('label', { class: 'av1-path-label', text: 'Entrada' }),
      input,
      el('button', {
        class: 'btn btn-ghost btn-sm', type: 'button',
        onclick: () => openFolderDialog({ target: input, title: 'Pasta de entrada' }),
      }, [el('span', { text: 'Procurar…' })]),
    ]);

    const outputRow = el('div', { class: 'av1-path-row' }, [
      el('label', { class: 'av1-path-label', text: 'Saída' }),
      output,
      el('button', {
        class: 'btn btn-ghost btn-sm', type: 'button',
        onclick: () => openFolderDialog({ target: output, title: 'Pasta de saída' }),
      }, [el('span', { text: 'Procurar…' })]),
      el('button', {
        class: 'btn btn-ghost btn-sm', type: 'button',
        title: 'Abrir a pasta de saída no explorador',
        onclick: () => output.value && revealPath(output.value),
      }, [el('span', { text: 'Abrir' })]),
    ]);

    const node = el('section', { class: 'av1-section' }, [
      el('h3', { class: 'section-title', text: 'Pastas' }),
      el('div', { class: 'av1-paths' }, [inputRow, outputRow]),
      el('div', { class: 'av1-scan-row' }, [recursive.node, scanBtn, scanStatus]),
    ]);

    return {
      node,
      ui: { inputFolder: input, outputFolder: output, scanStatus, scanBtn, recursiveInput: recursive.input },
      sync: () => {},
    };
  }

  async function scanFolder() {
    if (state.scanning) return;
    const folder = state.ui.inputFolder.value.trim();
    if (!folder) {
      state.ctx.toast('Escolha a pasta de entrada.', 'warning');
      return;
    }
    state.scanning = true;
    state.ui.scanStatus.textContent = 'Escaneando…';
    state.ui.scanBtn.disabled = true;
    try {
      const result = await api('/api/scan', {
        method: 'POST',
        body: JSON.stringify({
          path: folder,
          recursive: state.ui.recursiveInput.checked,
        }),
      });
      state.scan = result;
      state.selected = new Set(result.files.map((file) => file.path));
      // Uma varredura nova volta para o modo de seleção; o job antigo fica no
      // histórico, não eternamente na frente da fila.
      if (state.job && TERMINAL.includes(state.job.status)) state.job = null;
      state.scanning = false;
      state.ui.scanBtn.disabled = false;
      state.ui.scanStatus.textContent = result.files.length
        ? `${result.files.length} vídeo(s) · ${fmt.bytes(result.files.reduce((sum, f) => sum + (f.size || 0), 0))}${result.truncated ? ' · limite atingido' : ''}`
        : 'Nenhum vídeo encontrado nesta pasta.';
      state.ui.scanStatus.dataset.kind = result.files.length ? 'ok' : 'warning';
      saveFolders();
      renderQueue();
      updateFooter();
      if (result.files.length) probeFiles(result.files);
      else state.ctx.toast('Nenhum vídeo encontrado.', 'warning');
    } catch (err) {
      state.scanning = false;
      state.ui.scanBtn.disabled = false;
      state.ui.scanStatus.textContent = err.message;
      state.ui.scanStatus.dataset.kind = 'error';
      state.ctx.toast(`Falha ao escanear: ${err.message}`, 'error');
    }
  }

  /** Lê duração/resolução em lotes para dar contexto antes de gastar CPU. */
  async function probeFiles(files) {
    if (state.probing) return;
    state.probing = true;
    const batchSize = 60;
    const limit = Math.min(files.length, 600);
    try {
      for (let i = 0; i < limit; i += batchSize) {
        const batch = files.slice(i, i + batchSize);
        state.ui.scanStatus.textContent = `Lendo metadados ${Math.min(i + batch.length, limit)}/${limit}…`;
        const { results } = await api('/api/probe', {
          method: 'POST',
          body: JSON.stringify({ paths: batch.map((file) => file.path) }),
        });
        const byPath = new Map(results.map((info) => [info.path, info]));
        for (const file of state.scan?.files || []) {
          const info = byPath.get(file.path);
          if (!info || !info.ok) continue;
          file.duration = info.duration;
          file.width = info.width;
          file.height = info.height;
          file.codec = info.codec;
          file.fps = info.fps;
          file.audio = info.audio;
        }
        renderQueue();
      }
      if (state.scan) {
        const total = state.scan.files.reduce((sum, f) => sum + (f.duration || 0), 0);
        state.ui.scanStatus.textContent = `${state.scan.files.length} vídeo(s) · ${fmt.bytes(state.scan.files.reduce((sum, f) => sum + (f.size || 0), 0))}`
          + (total ? ` · ${fmt.duration(total)} de conteúdo` : '');
        state.ui.scanStatus.dataset.kind = 'ok';
      }
    } catch {
      state.ui.scanStatus.textContent = 'Metadados indisponíveis (o encode funciona sem eles).';
    } finally {
      state.probing = false;
    }
  }

  function saveFolders() {
    store(STORAGE.folders, {
      input: state.ui.inputFolder.value.trim(),
      output: state.ui.outputFolder.value.trim(),
      recursive: state.ui.recursiveInput.checked,
    });
  }

  /* ------------------------------------------------------------- opções */

  function buildOptions() {
    const saved = { ...C.DEFAULTS, ...loadStore(STORAGE.options, {}) };

    const mode = selectField({
      label: 'Modo',
      options: C.MODES.map((m) => ({ value: m.id, label: m.label })),
      value: saved.mode,
      hint: C.MODES.find((m) => m.id === saved.mode)?.note,
    });

    const encoder = selectField({
      label: 'Encoder',
      options: C.ENCODERS.map((e) => ({ value: e.id, label: e.label })),
      value: saved.encoder,
      hint: C.ENCODERS.find((e) => e.id === saved.encoder)?.note,
    });

    const presetRange = el('input', {
      class: 'field-range',
      type: 'range',
      min: '0',
      max: '13',
      step: '1',
      value: String(saved.preset ?? 8),
    });
    const presetValue = el('span', { class: 'range-value', text: String(saved.preset ?? 8) });
    const presetHint = el('span', { class: 'field-hint' });
    const syncPreset = () => {
      presetValue.textContent = presetRange.value;
      presetHint.textContent = C.presetLabel(presetRange.value);
    };
    presetRange.addEventListener('input', syncPreset);
    syncPreset();

    const minVmaf = numberField({ label: 'VMAF mínimo', value: saved.minVmaf, min: 50, max: 100, step: 0.5, hint: '95 é o padrão do ab-av1; 93–94 economiza mais.' });
    const maxEncoded = numberField({ label: 'Tamanho máximo', value: saved.maxEncodedPercent, min: 1, max: 400, step: 1, hint: '% do original. É o limite que mais faz o crf-search falhar.' });
    const suffix = textField({ label: 'Sufixo do arquivo', value: saved.outputSuffix, placeholder: '_av1', hint: 'Entra antes da extensão.' });
    const container = selectField({
      label: 'Contêiner',
      options: C.CONTAINERS.map((c) => ({ value: c.id, label: c.label })),
      value: saved.container,
    });
    const audio = selectField({
      label: 'Áudio',
      options: C.AUDIO_CODECS.map((a) => ({ value: a.id, label: a.label })),
      value: saved.audio,
    });

    const skipExisting = makeSwitch({
      title: 'Pular saídas existentes',
      help: 'Só conta arquivo com mais de 0 byte; resto interrompido volta para a fila.',
      checked: saved.skipExisting !== false,
    });
    const preserveMetadata = makeSwitch({
      title: 'Preservar metadados',
      help: 'Copia do original a data de criação, tags (GPS, iPhone…), capítulos e datas do arquivo.',
      checked: saved.preserveMetadata !== false,
    });
    const overwrite = makeSwitch({
      title: 'Sobrescrever saída',
      help: 'Apaga o arquivo de saída antes de começar (dentro do nome gerado, nunca o original).',
      checked: Boolean(saved.overwrite),
    });
    const organize = makeSwitch({
      title: 'Organizar por CRF',
      help: 'Ao terminar, move para CRF_xx/. No modo analisar, move o ORIGINAL.',
      checked: Boolean(saved.organizeByCrf),
    });
    const downmix = makeSwitch({ title: 'Downmix para estéreo', help: 'Só para áudio com mais de 3 canais.', checked: Boolean(saved.downmix) });
    const videoOnly = makeSwitch({ title: 'Somente vídeo', help: 'Descarta todas as outras faixas.', checked: Boolean(saved.videoOnly) });
    const thorough = makeSwitch({ title: 'Busca minuciosa (--thorough)', help: 'Mais amostras de CRF; mais lento e mais preciso.', checked: Boolean(saved.thorough) });
    const cache = makeSwitch({ title: 'Cache de amostras', help: 'Reaproveita amostras entre execuções. Desligue só para medir do zero.', checked: saved.cache !== false });
    const lowPriority = makeSwitch({
      title: 'Baixa prioridade (segundo plano)',
      help: 'No Linux, codifica com prioridade mínima de CPU (nice 19) e de disco (ionice idle): o jogo e o uso normal do PC passam na frente. Com o PC parado, usa a máquina inteira.',
      checked: saved.lowPriority !== false,
    });

    const samples = textField({ label: 'Amostras', value: saved.samples ?? '', placeholder: 'auto', hint: 'Nº de trechos analisados. Mais = mais preciso.' });
    const sampleDuration = textField({ label: 'Duração da amostra', value: saved.sampleDuration ?? '', placeholder: '20s', hint: 'Ex.: 20s ou 0:20.' });
    const pixFormat = selectField({
      label: 'Formato de pixel',
      options: [
        { value: '', label: 'Automático' },
        { value: 'yuv420p', label: 'yuv420p (8 bits)' },
        { value: 'yuv420p10le', label: 'yuv420p10le (10 bits)' },
        { value: 'yuv422p10le', label: 'yuv422p10le' },
        { value: 'yuv444p10le', label: 'yuv444p10le' },
      ],
      value: saved.pixFormat || '',
    });
    const keyint = textField({ label: 'Keyframe (keyint)', value: saved.keyint ?? '', placeholder: 'auto', hint: 'Nº de quadros ou "10s".' });
    const minCrf = textField({ label: 'CRF mínimo', value: saved.minCrf ?? '', placeholder: 'auto' });
    const maxCrf = textField({ label: 'CRF máximo', value: saved.maxCrf ?? '', placeholder: 'auto' });
    const svtArgs = textField({ label: 'Args do SVT', value: Array.isArray(saved.svt) ? saved.svt.join(' ') : (saved.svt || ''), placeholder: 'film-grain=8 mbr=2000', hint: 'Cada parâmetro vira um --svt.' });
    const encArgs = textField({ label: 'Args do encoder', value: Array.isArray(saved.enc) ? saved.enc.join(' ') : (saved.enc || ''), placeholder: 'x265-params=lossless=1' });
    const vfilter = textField({ label: 'Filtro de vídeo', value: saved.vfilter || '', placeholder: 'scale=1280:-1,fps=24', hint: 'Também usado como referência do VMAF.' });

    const preview = el('code', { class: 'av1-command' });
    const previewBox = el('details', { class: 'av1-details' }, [
      el('summary', { text: 'Ver comando do ab-av1' }),
      preview,
    ]);

    const advanced = el('details', { class: 'av1-details' }, [
      el('summary', { text: 'Opções avançadas (amostragem, VMAF, SVT, filtros)' }),
      el('div', { class: 'field-grid' }, [samples.node, sampleDuration.node, pixFormat.node, keyint.node, minCrf.node, maxCrf.node, svtArgs.node, encArgs.node]),
      el('div', { class: 'field' }, [el('label', { class: 'field-label', text: vfilter.label }), vfilter.node, vfilter.hintNode]),
      el('div', { class: 'switch-grid' }, [thorough.node, cache.node]),
    ]);

    const node = el('section', { class: 'av1-section' }, [
      el('h3', { class: 'section-title', text: 'Codificação' }),
      el('div', { class: 'field-grid' }, [mode.node, encoder.node, container.node, audio.node, minVmaf.node, maxEncoded.node, suffix.node]),
      el('div', { class: 'field av1-preset' }, [
        el('label', { class: 'field-label', text: 'Preset' }),
        presetRange,
        presetValue,
        presetHint,
      ]),
      el('div', { class: 'switch-grid' }, [preserveMetadata.node, skipExisting.node, overwrite.node, organize.node, downmix.node, videoOnly.node, lowPriority.node]),
      advanced,
      previewBox,
    ]);

    const ui = {
      mode: mode.select,
      encoder: encoder.select,
      container: container.select,
      audio: audio.select,
      presetInput: presetRange,
      minVmaf: minVmaf.input,
      maxEncoded: maxEncoded.input,
      suffix: suffix.input,
      preserveMetadataInput: preserveMetadata.input,
      skipExistingInput: skipExisting.input,
      overwriteInput: overwrite.input,
      organizeInput: organize.input,
      downmixInput: downmix.input,
      videoOnlyInput: videoOnly.input,
      lowPriorityInput: lowPriority.input,
      thoroughInput: thorough.input,
      cacheInput: cache.input,
      samplesInput: samples.input,
      sampleDurationInput: sampleDuration.input,
      pixFormatInput: pixFormat.select,
      keyintInput: keyint.input,
      minCrfInput: minCrf.input,
      maxCrfInput: maxCrf.input,
      svtInput: svtArgs.input,
      encInput: encArgs.input,
      vfilterInput: vfilter.input,
      commandPreview: preview,
    };

    // O comando de exemplo acompanha as opções, para não haver surpresa.
    const refreshPreview = () => {
      try {
        const { options } = readOptions();
        const sample = selectedFiles()[0]?.path || 'D:\\Videos\\filme.mkv';
        const out = state.ui.outputFolder?.value?.trim() || C.dirname(sample);
        preview.textContent = C.displayCommand(C.buildArgs({
          mode: options.mode,
          input: sample,
          output: options.mode === 'analyze' ? null : C.outputPathFor(sample, out, options),
          options,
        }));
      } catch {
        /* prévia é cosmética */
      }
    };
    node.addEventListener('input', refreshPreview);
    node.addEventListener('change', refreshPreview);

    return {
      node,
      ui,
      sync: refreshPreview,
      refreshPreview,
    };
  }

  function readOptions() {
    const ui = state.ui;
    return C.sanitizeOptions({
      mode: ui.mode.value,
      encoder: ui.encoder.value,
      preset: ui.presetInput.value,
      minVmaf: ui.minVmaf.value,
      maxEncodedPercent: ui.maxEncoded.value,
      minCrf: ui.minCrfInput.value,
      maxCrf: ui.maxCrfInput.value,
      samples: ui.samplesInput.value,
      sampleDuration: ui.sampleDurationInput.value,
      pixFormat: ui.pixFormatInput.value || null,
      keyint: ui.keyintInput.value,
      thorough: ui.thoroughInput.checked,
      cache: ui.cacheInput.checked,
      svt: ui.svtInput.value,
      enc: ui.encInput.value,
      vfilter: ui.vfilterInput.value,
      outputSuffix: ui.suffix.value,
      container: ui.container.value,
      organizeByCrf: ui.organizeInput.checked,
      audio: ui.audio.value,
      downmix: ui.downmixInput.checked,
      videoOnly: ui.videoOnlyInput.checked,
      overwrite: ui.overwriteInput.checked,
      preserveMetadata: ui.preserveMetadataInput.checked,
      skipExisting: ui.skipExistingInput.checked,
      lowPriority: ui.lowPriorityInput.checked,
      recursive: ui.recursiveInput?.checked !== false,
    });
  }

  function saveOptions(options) {
    store(STORAGE.options, options);
  }

  /* --------------------------------------------------------------- fila */

  function buildQueue() {
    const head = el('div', { class: 'av1-queue-head' }, [
      el('h3', { class: 'section-title', text: 'Fila' }),
      el('span', { class: 'av1-inline-status' }),
    ]);
    const status = head.lastChild;

    const selectAll = el('button', { class: 'av1-linkbtn', type: 'button', onclick: () => setSelection('all') }, [el('span', { text: 'Tudo' })]);
    const selectNone = el('button', { class: 'av1-linkbtn', type: 'button', onclick: () => setSelection('none') }, [el('span', { text: 'Nada' })]);
    const selectInvert = el('button', { class: 'av1-linkbtn', type: 'button', onclick: () => setSelection('invert') }, [el('span', { text: 'Inverter' })]);

    const tbody = el('tbody');
    const checkHead = el('th', { class: 'av1-col-check' });
    const progressHead = el('th', { text: 'Progresso' });
    const table = el('table', { class: 'av1-table' }, [
      el('thead', {}, [
        el('tr', {}, [
          checkHead,
          el('th', { text: 'Arquivo' }),
          el('th', { text: 'Mídia' }),
          el('th', { text: 'Status' }),
          el('th', { text: 'Qualidade' }),
          progressHead,
        ]),
      ]),
      tbody,
    ]);
    const wrap = el('div', { class: 'av1-table-wrap' }, [table]);
    const empty = el('p', { class: 'av1-empty', text: 'Escaneie uma pasta para montar a fila. Nada roda até você clicar em Iniciar.' });

    const node = el('section', { class: 'av1-section' }, [
      head,
      el('div', { class: 'av1-toolbar' }, [selectAll, selectNone, selectInvert, el('span', { class: 'av1-toolbar-hint', text: 'A seleção vale para o próximo job.' })]),
      wrap,
      empty,
    ]);

    return {
      node,
      ui: { queueBody: tbody, queueWrap: wrap, queueEmpty: empty, queueStatus: status, queueCheckHead: checkHead, queueProgressHead: progressHead },
      sync: () => {},
    };
  }

  function setSelection(mode) {
    const files = state.scan?.files || [];
    if (mode === 'all') state.selected = new Set(files.map((f) => f.path));
    else if (mode === 'none') state.selected = new Set();
    else state.selected = new Set(files.filter((f) => !state.selected.has(f.path)).map((f) => f.path));
    renderQueue();
    updateFooter();
  }

  function renderQueue() {
    const ui = state.ui;
    if (!ui.queueBody) return;
    const job = state.job;
    const rows = job ? job.rows : (state.scan?.files || []);
    ui.queueBody.textContent = '';

    const showJob = Boolean(job);
    // Com um job em tela não há o que marcar: a seleção vale para o próximo.
    ui.queueCheckHead.hidden = showJob;
    // A coluna de progresso só existe quando há barra para mostrar.
    const hideProgress = !showJob || TERMINAL.includes(job.status);
    ui.queueProgressHead.hidden = hideProgress;
    ui.queueWrap.hidden = rows.length === 0;
    ui.queueEmpty.hidden = rows.length > 0;
    ui.queueStatus.textContent = job
      ? `${rows.length} arquivo(s) · ${statusLabel(job.status)} · ${fmt.percent(job.progress || 0, 0)}`
      : rows.length
        ? `${state.selected.size} de ${rows.length} selecionado(s) · ${fmt.bytes(rows.reduce((sum, r) => sum + (r.size || 0), 0))}`
        : '';

    for (const row of rows) {
      const path = row.path;
      const check = showJob ? null : el('input', {
        type: 'checkbox',
        class: 'av1-check',
        checked: state.selected.has(path),
        onchange: (event) => {
          if (event.target.checked) state.selected.add(path);
          else state.selected.delete(path);
          updateFooter();
        },
      });

      const statusCell = showJob
        ? el('span', { class: `av1-status av1-status-${row.status}`, text: statusLabel(row.status) })
        : el('span');

      // Sem barra para job terminado: 100% já está no cabeçalho da fila e nos
      // arquivos pulados a barra vazia só poluía.
      const progressCell = hideProgress
        ? null
        : el('div', { class: 'av1-mini-progress' }, [
          el('div', { class: 'av1-mini-track' }, [
            el('div', { class: 'av1-mini-fill', style: { width: `${Math.round(row.progress || 0)}%` } }),
          ]),
          el('span', { text: `${Math.round(row.progress || 0)}%` }),
        ]);

      // Uma coluna por assunto: mídia (tamanho, duração, resolução) e
      // qualidade (CRF, VMAF, tamanho previsto) em vez de seis colunas de "—".
      const media = [
        row.size ? fmt.bytes(row.size) : null,
        row.duration ? fmt.duration(row.duration) : null,
        row.width && row.height ? `${row.width}×${row.height}` : null,
      ].filter(Boolean);
      const quality = [
        row.crf === null || row.crf === undefined ? null : `CRF ${fmt.number(row.crf, 2)}`,
        row.vmaf === null || row.vmaf === undefined ? null : `VMAF ${fmt.number(row.vmaf, 2)}`,
        row.predictedPercent === null || row.predictedPercent === undefined ? null : fmt.percent(row.predictedPercent),
      ].filter(Boolean);

      const tr = el('tr', { title: row.error || path }, [
        showJob ? el('td', { hidden: true }) : el('td', { class: 'av1-col-check' }, [check]),
        el('td', { class: 'av1-col-name' }, [
          el('span', { class: 'av1-file-name', text: row.rel || basename(path) }),
          row.error ? el('span', { class: 'av1-file-error', text: row.error }) : null,
        ]),
        el('td', media.length ? { text: media.join(' · ') } : { class: 'av1-dim', text: '—' }),
        el('td', {}, [statusCell]),
        el('td', quality.length ? { text: quality.join(' · ') } : { class: 'av1-dim', text: '—' }),
        hideProgress ? el('td', { hidden: true }) : el('td', {}, [progressCell]),
      ]);
      ui.queueBody.append(tr);
    }
  }

  /* ---------------------------------------------------------- progresso */

  function buildProgress() {
    const title = el('h3', { class: 'section-title', text: 'Andamento' });
    const bar = el('div', { class: 'av1-progress-fill' });
    const barWrap = el('div', { class: 'av1-progress' }, [bar]);
    const percent = el('span', { class: 'av1-progress-percent', text: '0%' });
    const phase = el('span', { class: 'av1-progress-phase', text: 'Parado' });
    const counters = el('div', { class: 'av1-counters' });
    const attempts = el('div', { class: 'av1-attempts' });

    const pauseBtn = el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: togglePause, disabled: true }, [el('span', { text: 'Pausar' })]);
    const stopFileBtn = el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: stopCurrent, disabled: true }, [el('span', { text: 'Parar arquivo atual' })]);
    const cancelBtn = el('button', { class: 'btn btn-danger btn-sm', type: 'button', onclick: cancelJob, disabled: true }, [el('span', { text: 'Cancelar' })]);
    const retryBtn = el('button', { class: 'btn btn-secondary btn-sm', type: 'button', onclick: retryFailed, disabled: true }, [el('span', { text: 'Reprocessar falhas' })]);

    const actions = el('div', { class: 'actions-row' }, [pauseBtn, stopFileBtn, cancelBtn, retryBtn]);

    const node = el('section', { class: 'av1-section av1-progress-panel', hidden: true }, [
      title,
      el('div', { class: 'av1-progress-head' }, [phase, counters, percent]),
      barWrap,
      attempts,
      actions,
    ]);

    return {
      node,
      ui: {
        progressPanel: node,
        progressActions: actions,
        progressBar: bar,
        progressPercent: percent,
        progressPhase: phase,
        progressCounters: counters,
        attemptsBox: attempts,
        pauseBtn,
        stopFileBtn,
        cancelBtn,
        retryBtn,
      },
      sync: () => {},
    };
  }

  function renderProgress() {
    const ui = state.ui;
    const job = state.job;
    if (!job) {
      ui.progressPanel.hidden = true;
      return;
    }
    ui.progressPanel.hidden = false;

    const pct = Math.max(0, Math.min(100, job.progress || 0));
    ui.progressBar.style.width = `${pct}%`;
    ui.progressPercent.textContent = fmt.percent(pct, 0);

    const running = job.status === 'running';
    const paused = job.status === 'paused' || job.status === 'interrupted';

    // Terminado, o painel sai de cena: o resultado é que responde. Antes só
    // sobravam três botões desabilitados e as tentativas de CRF na tela.
    if (job.status === 'done') {
      ui.progressPanel.hidden = true;
      return;
    }
    ui.progressActions.hidden = TERMINAL.includes(job.status);
    const current = job.rows?.[job.currentIndex] || job.rows?.find((r) => r.status === 'encoding' || r.status === 'analyzing');
    const stats = job.stats || C.aggregate(job.rows || []);
    const eta = job.eta || {};

    if (running && current) {
      const phaseText = current.status === 'encoding' ? 'Codificando' : 'Analisando';
      ui.progressPhase.textContent = `${phaseText}: ${current.name}`;
    } else if (paused) {
      ui.progressPhase.textContent = 'Pausado — retome para continuar de onde parou.';
    } else if (job.status === 'done') {
      ui.progressPhase.textContent = stats.failed
        ? `Terminou com ${stats.failed} falha(s).`
        : 'Concluído.';
    } else if (job.status === 'cancelled') {
      ui.progressPhase.textContent = 'Cancelado.';
    } else {
      ui.progressPhase.textContent = statusLabel(job.status);
    }

    const parts = [
      `${stats.done}/${stats.files}`,
      stats.failed ? `${stats.failed} falha(s)` : null,
      stats.skipped ? `${stats.skipped} pulado(s)` : null,
      running || paused ? `restante ${fmt.eta(eta.remainingSeconds)}` : null,
      stats.savedPercent !== null ? `economia ${fmt.percent(stats.savedPercent)}` : null,
    ].filter(Boolean);
    ui.progressCounters.textContent = parts.join(' · ');
    ui.progressCounters.title = eta.source ? `Estimativa: ${eta.source}` : '';

    // Tentativas de CRF do arquivo atual: mostra a busca acontecendo.
    ui.attemptsBox.textContent = '';
    if (current?.attempts?.length && running) {
      ui.attemptsBox.append(el('span', { class: 'av1-attempts-label', text: 'Tentativas de CRF:' }));
      for (const attempt of current.attempts) {
        const ok = attempt.vmaf !== null && job.options && attempt.vmaf >= job.options.minVmaf;
        ui.attemptsBox.append(el('span', {
          class: `av1-attempt ${ok ? 'is-ok' : ''}`,
          title: attempt.cached ? 'amostra veio do cache' : '',
        }, [
          el('span', { text: `CRF ${C.formatNumber(attempt.crf, 2)}` }),
          attempt.vmaf !== null ? el('span', { text: `VMAF ${C.formatNumber(attempt.vmaf, 2)}` }) : null,
          attempt.percent !== null ? el('span', { class: 'av1-attempt-pct', text: `${C.formatPercent(attempt.percent, 0)}` }) : null,
        ]));
      }
    }

    ui.pauseBtn.disabled = !running;
    ui.pauseBtn.firstChild.textContent = paused ? 'Retomar' : 'Pausar';
    ui.stopFileBtn.disabled = !running;
    ui.cancelBtn.disabled = !(running || paused || job.status === 'queued');
    ui.retryBtn.hidden = !(stats.failed > 0);
    ui.retryBtn.disabled = !(stats.failed > 0 && !running);
    ui.retryBtn.textContent = '';
    ui.retryBtn.append(el('span', { text: `Reprocessar ${stats.failed} falha(s)` }));
  }

  async function togglePause() {
    if (!state.job) return;
    const job = state.job;
    try {
      if (job.status === 'paused' || job.status === 'interrupted') {
        await api(`/api/jobs/${job.id}/resume`, { method: 'POST' });
        state.ctx.toast('Retomando.', 'success');
      } else {
        await api(`/api/jobs/${job.id}/pause`, { method: 'POST' });
        state.ctx.toast('Pausa solicitada: termina o arquivo atual e para.', 'info');
      }
      await refreshJob();
    } catch (err) {
      state.ctx.toast(`Falha: ${err.message}`, 'error');
    }
  }

  async function stopCurrent() {
    if (!state.job) return;
    try {
      const result = await api(`/api/jobs/${state.job.id}/stop-current`, { method: 'POST' });
      state.ctx.toast(result.stopped ? 'Arquivo atual interrompido.' : 'Nada em execução.', 'warning');
    } catch (err) {
      state.ctx.toast(`Falha: ${err.message}`, 'error');
    }
  }

  async function cancelJob() {
    if (!state.job) return;
    try {
      await api(`/api/jobs/${state.job.id}/cancel`, { method: 'POST' });
      state.ctx.toast('Cancelamento solicitado.', 'warning');
      await refreshJob();
    } catch (err) {
      state.ctx.toast(`Falha: ${err.message}`, 'error');
    }
  }

  async function retryFailed() {
    if (!state.job) return;
    try {
      const result = await api(`/api/jobs/${state.job.id}/retry-failed`, { method: 'POST' });
      state.ctx.toast(result.retried ? `${result.retried} arquivo(s) de volta na fila.` : 'Nada para reprocessar.', 'success');
      startPolling();
      await refreshJob();
    } catch (err) {
      state.ctx.toast(`Falha: ${err.message}`, 'error');
    }
  }

  /* ------------------------------------------------------------ resultado */

  function buildResults() {
    const tiles = el('div', { class: 'av1-stats' });
    const note = el('p', { class: 'av1-stats-note' });
    const failedList = el('div', { class: 'av1-failures' });

    const csvBtn = el('button', { class: 'btn btn-secondary', type: 'button', onclick: () => downloadReport('csv') }, [el('span', { text: 'Baixar CSV' })]);
    const jsonBtn = el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => downloadReport('json') }, [el('span', { text: 'Baixar JSON' })]);
    const openBtn = el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => revealPath(state.job?.outputDir || state.ui.outputFolder.value.trim()) }, [el('span', { text: 'Abrir pasta de saída' })]);
    const newRunBtn = el('button', {
      class: 'btn btn-ghost',
      type: 'button',
      onclick: newRound,
    }, [el('span', { text: 'Nova rodada' })]);
    const relaxBtn = el('button', {
      class: 'btn btn-secondary',
      type: 'button',
      hidden: true,
      onclick: applyRelaxed,
    }, [el('span', { text: 'Repetir com critérios mais folgados' })]);

    const node = el('section', { class: 'av1-section', hidden: true }, [
      el('h3', { class: 'section-title', text: 'Resultado' }),
      tiles,
      note,
      failedList,
      el('div', { class: 'actions-row' }, [newRunBtn, csvBtn, jsonBtn, openBtn, relaxBtn]),
    ]);

    return { node, ui: { resultsPanel: node, resultTiles: tiles, resultNote: note, failuresBox: failedList, relaxBtn }, sync: () => {} };
  }

  function renderResults() {
    const ui = state.ui;
    const job = state.job;
    if (!job) {
      ui.resultsPanel.hidden = true;
      return;
    }
    const stats = job.stats || C.aggregate(job.rows || []);
    if (!['done', 'cancelled', 'failed', 'interrupted'].includes(job.status) && stats.done === 0) {
      ui.resultsPanel.hidden = true;
      return;
    }
    ui.resultsPanel.hidden = false;

    // Quatro números, uma linha. O que era "hint" de cada cartão virou uma
    // única nota abaixo da faixa — o mesmo dado, sem quatro parágrafos.
    const tiles = [
      { value: `${stats.done}/${stats.files}`, label: 'arquivos' },
      { value: stats.savedPercent === null ? '—' : fmt.percent(stats.savedPercent), label: 'economia' },
      { value: stats.avgVmaf === null ? '—' : fmt.number(stats.avgVmaf, 2), label: 'VMAF médio' },
      { value: stats.avgCrf === null ? '—' : fmt.number(stats.avgCrf, 2), label: 'CRF médio' },
      { value: fmt.duration(stats.elapsedSeconds), label: 'tempo' },
    ];

    ui.resultTiles.textContent = '';
    for (const tile of tiles) {
      ui.resultTiles.append(el('div', { class: 'av1-stat' }, [
        el('span', { class: 'av1-stat-value', text: tile.value }),
        el('span', { class: 'av1-stat-label', text: tile.label }),
      ]));
    }

    const note = [
      stats.failed ? `${stats.failed} falha(s)` : null,
      stats.skipped ? `${stats.skipped} pulado(s)` : null,
      stats.inputBytes ? `${fmt.bytes(stats.inputBytes)} → ${fmt.bytes(stats.outputBytes)}` : 'sem dados de tamanho',
    ].filter(Boolean);
    ui.resultNote.textContent = note.join(' · ');

    ui.failuresBox.textContent = '';
    const failed = (job.rows || []).filter((row) => row.status === 'failed');
    if (failed.length) {
      ui.failuresBox.append(el('h4', { class: 'av1-failures-title', text: 'O que falhou' }));
      for (const row of failed.slice(0, 12)) {
        ui.failuresBox.append(el('div', { class: 'av1-failure' }, [
          el('strong', { text: row.name }),
          el('span', { text: row.error || 'erro desconhecido' }),
          row.suggestion ? el('em', { text: row.suggestion }) : null,
        ]));
      }
    }
    ui.relaxBtn.hidden = failed.length === 0 || !job.options;
  }

  function applyRelaxed() {
    if (!state.job?.options) return;
    const relaxed = C.suggestionForOptions(state.job.options).relaxed;
    state.ui.maxEncoded.value = String(relaxed.maxEncodedPercent);
    state.ui.minVmaf.value = String(relaxed.minVmaf);
    saveOptions(relaxed);
    refreshPreviewSafe();
    state.ctx.toast('Critérios afrouxados: VMAF -2 e tamanho máximo +50%. Clique em Iniciar de novo.', 'info');
  }

  /**
   * Fecha o resultado atual e volta à fila escaneada, para a próxima rodada
   * sem precisar reescanear (a seleção continua valendo).
   */
  function newRound() {
    state.job = null;
    clearInterval(state.jobTimer);
    state.jobTimer = null;
    state.logEntries = [];
    state.lastLogSeq = 0;
    renderJob();
    renderQueue();
    updateFooter();
    focusPanel(state.ui.queueWrap);
  }

  async function downloadReport(kind) {
    if (!state.job) return;
    const suffix = kind === 'csv' ? 'report.csv' : 'report.json';
    try {
      const response = await fetch(`/api/jobs/${state.job.id}/${suffix}`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = el('a', { href: url, download: `relatorio-av1-${state.job.id}.${kind}` });
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch (err) {
      state.ctx.toast(`Falha ao baixar relatório: ${err.message}`, 'error');
    }
  }

  async function revealPath(path) {
    if (!path) {
      state.ctx.toast('Nada para abrir ainda.', 'warning');
      return;
    }
    try {
      await api('/api/reveal', { method: 'POST', body: JSON.stringify({ path }) });
    } catch (err) {
      state.ctx.toast(`Falha ao abrir: ${err.message}`, 'error');
    }
  }

  /* ------------------------------------------------------------- histórico */

  function buildHistory() {
    const list = el('div', { class: 'av1-history' });
    const node = el('section', { class: 'av1-section', hidden: true }, [
      el('h3', { class: 'section-title', text: 'Histórico' }),
      list,
    ]);
    return { node, ui: { historyPanel: node, historyList: list }, sync: () => {} };
  }

  async function refreshJobs() {
    if (!state.online) return;
    try {
      const { jobs } = await api('/api/jobs');
      state.history = jobs;
      renderHistory();
    } catch {
      /* histórico é secundário */
    }
  }

  function renderHistory() {
    const ui = state.ui;
    const jobs = state.history.slice(0, 12);
    ui.historyPanel.hidden = jobs.length === 0;
    ui.historyList.textContent = '';
    for (const job of jobs) {
      const stats = job.stats || {};
      const row = el('div', { class: `av1-history-row ${state.job?.id === job.id ? 'is-active' : ''}` }, [
        el('button', {
          class: 'av1-history-open',
          type: 'button',
          onclick: () => openJob(job.id),
        }, [
          el('span', { class: `av1-status av1-status-${job.status}`, text: statusLabel(job.status) }),
          el('span', { class: 'av1-history-mode', text: job.mode === 'analyze' ? 'analisar' : 'codificar' }),
          el('span', { class: 'av1-history-stat', text: `${stats.done || 0}/${stats.files || 0} · ${stats.savedPercent !== null && stats.savedPercent !== undefined ? fmt.percent(stats.savedPercent) : '—'}` }),
          el('span', { class: 'av1-history-date', text: formatDate(job.createdAt) }),
        ]),
        el('button', {
          class: 'av1-linkbtn',
          type: 'button',
          title: 'Remover do histórico',
          onclick: () => removeJob(job.id),
        }, [el('span', { text: '×' })]),
      ]);
      ui.historyList.append(row);
    }
  }

  function formatDate(iso) {
    if (!iso) return '';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  async function openJob(id, { quiet = false } = {}) {
    try {
      const { job } = await api(`/api/jobs/${id}`);
      state.job = job;
      state.lastLogSeq = 0;
      state.logEntries = [];
      renderJob();
      if (!quiet) {
        focusPanel(TERMINAL.includes(job.status) ? state.ui.resultsPanel : state.ui.progressPanel);
        state.ctx.toast(`Job ${job.id} carregado.`, 'info');
      }
      if (!TERMINAL.includes(job.status)) startPolling();
    } catch (err) {
      if (!quiet) state.ctx.toast(`Falha ao abrir job: ${err.message}`, 'error');
    }
  }

  async function removeJob(id) {
    try {
      await api(`/api/jobs/${id}`, { method: 'DELETE' });
      if (state.job?.id === id) {
        state.job = null;
        clearInterval(state.jobTimer);
        state.jobTimer = null;
        renderJob();
      }
      await refreshJobs();
    } catch (err) {
      state.ctx.toast(`Falha ao remover: ${err.message}`, 'error');
    }
  }

  /* ---------------------------------------------------------------- log */

  function buildLog() {
    const list = el('div', { class: 'av1-log' });
    const filter = el('select', { class: 'field-input av1-log-filter' }, [
      el('option', { value: 'todos', text: 'Tudo' }),
      el('option', { value: 'erros', text: 'Erros e avisos' }),
      el('option', { value: 'etapas', text: 'Só etapas' }),
    ]);
    filter.value = 'todos';
    filter.addEventListener('change', () => {
      state.logFilter = filter.value;
      renderLog();
    });

    const autoScroll = el('input', { type: 'checkbox', checked: true, class: 'av1-check' });
    autoScroll.addEventListener('change', () => { state.logAutoScroll = autoScroll.checked; });

    const download = el('button', {
      class: 'btn btn-ghost btn-sm',
      type: 'button',
      onclick: () => downloadLog(),
    }, [el('span', { text: 'Baixar log' })]);

    const clear = el('button', {
      class: 'btn btn-ghost btn-sm',
      type: 'button',
      onclick: () => { state.logEntries = []; renderLog(); },
    }, [el('span', { text: 'Limpar' })]);

    const node = el('details', { class: 'av1-details' }, [
      el('summary', { text: 'Registro do job' }),
      el('div', { class: 'av1-log-toolbar' }, [
        filter,
        el('label', { class: 'av1-log-toggle' }, [autoScroll, el('span', { text: 'Rolagem automática' })]),
        download,
        clear,
      ]),
      list,
    ]);

    return { node, ui: { logList: list }, sync: () => {} };
  }

  function visibleLogEntries() {
    if (state.logFilter === 'erros') return state.logEntries.filter((entry) => entry.level === 'ERROR' || entry.level === 'WARN');
    if (state.logFilter === 'etapas') return state.logEntries.filter((entry) => !['log', 'ffmpeg', 'sample-progress', 'encode-progress'].includes(entry.type));
    return state.logEntries;
  }

  function renderLog() {
    const box = state.ui.logList;
    if (!box) return;
    const entries = visibleLogEntries().slice(-700);
    box.textContent = '';
    for (const entry of entries) {
      box.append(el('div', { class: `av1-log-row ${entry.level === 'ERROR' ? 'is-error' : entry.level === 'WARN' ? 'is-warn' : ''}` }, [
        el('span', { class: 'av1-log-time', text: new Date(entry.ts).toLocaleTimeString('pt-BR') }),
        el('span', { class: 'av1-log-text', text: entry.text }),
      ]));
    }
    if (state.logAutoScroll) box.scrollTop = box.scrollHeight;
  }

  function downloadLog() {
    const text = state.logEntries.map((entry) => `[${new Date(entry.ts).toLocaleString('pt-BR')}] [${entry.level}] ${entry.text}`).join('\n');
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = el('a', { href: url, download: `av1-log-${state.job?.id || 'sessao'}.txt` });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  /* --------------------------------------------------------------- jobs */

  async function startJob() {
    if (!state.online) {
      state.ctx.toast('O serviço local está offline.', 'error');
      return;
    }
    const files = selectedFiles();
    if (!files.length) {
      state.ctx.toast('Selecione ao menos um arquivo na fila.', 'warning');
      return;
    }
    const { options, warnings } = readOptions();
    if (warnings.length) {
      state.ctx.toast(warnings[0], 'warning', { duration: 6000 });
    }
    const outputDir = state.ui.outputFolder.value.trim();
    if (options.mode === 'analyze' && outputDir) {
      // ok: só afeta organizar por CRF
    }
    if (!outputDir) {
      state.ctx.toast('Sem pasta de saída: os arquivos serão gerados ao lado dos originais.', 'info', { duration: 6000 });
    }
    saveFolders();
    saveOptions(options);
    state.ui.startBtn.disabled = true;

    try {
      const { job } = await api('/api/jobs', {
        method: 'POST',
        body: JSON.stringify({
          files,
          options,
          inputDir: state.ui.inputFolder.value.trim(),
          outputDir,
        }),
      });
      state.job = job;
      state.lastLogSeq = 0;
      state.logEntries = [];
      renderJob();
      startPolling();
      focusPanel(job.rows?.some((row) => row.status === 'pending') ? state.ui.progressPanel : state.ui.resultsPanel);
      refreshJobs();
    } catch (err) {
      state.ctx.toast(`Falha ao iniciar: ${err.message}`, 'error');
    } finally {
      updateFooter();
    }
  }

  function startPolling() {
    clearInterval(state.jobTimer);
    state.jobTimer = setInterval(refreshJob, 1200);
  }

  async function refreshJob() {
    if (!state.job) return;
    try {
      const { job } = await api(`/api/jobs/${state.job.id}?logSince=${state.lastLogSeq}`);
      state.job = job;
      if (job.logReset) {
        state.logEntries = [];
        state.lastLogSeq = 0;
      }
      if (job.log?.length) {
        state.logEntries.push(...job.log);
        state.lastLogSeq = job.log[job.log.length - 1].seq;
        if (state.logEntries.length > 3000) state.logEntries.splice(0, state.logEntries.length - 3000);
        renderLog();
      }
      renderProgress();
      renderQueue();
      renderResults();
      updateFooter();
      if (TERMINAL.includes(job.status)) {
        clearInterval(state.jobTimer);
        state.jobTimer = null;
        await refreshJobs();
        if (job.status === 'done') {
          const stats = job.stats || {};
          state.ctx.toast(
            stats.failed
              ? `Terminou: ${stats.done} ok, ${stats.failed} falha(s).`
              : `Concluído: ${stats.done} arquivo(s)${stats.savedPercent !== null ? `, economia de ${fmt.percent(stats.savedPercent)}` : ''}.`,
            stats.failed ? 'warning' : 'success',
            { duration: 7000 },
          );
        }
      }
    } catch (err) {
      clearInterval(state.jobTimer);
      state.jobTimer = null;
      state.ctx.toast(`Perdi contato com o serviço: ${err.message}`, 'error');
    }
  }

  function renderJob() {
    const job = state.job;
    renderProgress();
    renderQueue();
    renderResults();
    renderHistory();
    if (job?.log?.length) {
      state.logEntries = job.log.slice(-700);
      state.lastLogSeq = job.log[job.log.length - 1].seq;
      renderLog();
    }
    updateFooter();
  }

  function updateFooter() {
    const ui = state.ui;
    if (!ui.startBtn) return;
    const job = state.job;
    const count = selectedFiles().length;
    const running = Boolean(job && !TERMINAL.includes(job.status));
    ui.startBtn.disabled = !state.online || count === 0 || Boolean(running);
    ui.startBtn.firstChild.textContent = running ? 'Em execução…' : count ? `Iniciar (${count})` : 'Iniciar codificação';

    if (!state.online) ui.footerStatus.textContent = 'Serviço local offline';
    else if (running) ui.footerStatus.textContent = `${statusLabel(job.status)} · ${fmt.percent(job.progress || 0, 0)}`;
    else ui.footerStatus.textContent = count ? `${count} arquivo(s) selecionado(s)` : 'Escaneie uma pasta';
    ui.footerStatus.dataset.kind = state.online ? (running ? 'ok' : '') : 'error';
  }

  /**
   * O formulário é mais alto que a janela: ao iniciar (ou abrir um job do
   * histórico), rola até o painel que importa. Sem isso o encode roda fora
   * da tela.
   */
  function focusPanel(node) {
    if (!node || typeof node.scrollIntoView !== 'function') return;
    setTimeout(() => {
      try {
        node.scrollIntoView({ block: 'start', behavior: 'smooth' });
      } catch {
        /* navegador sem scroll suave / jsdom */
      }
    }, 80);
  }

  /* ------------------------------------------------------- pasta: diálogo */

  function openFolderDialog({ target = null, title, initial = '', onChoose = null }) {
    const dialog = el('dialog', { class: 'av1-dialog' });
    const current = String(initial || target?.value?.trim() || state.ui.inputFolder?.value?.trim() || '');
    const list = el('div', { class: 'av1-browser-list' });
    const pathLabel = el('code', { class: 'av1-browser-path', text: '…' });
    const drivesBox = el('div', { class: 'av1-drives' });
    let currentPath = current;

    const close = () => {
      if (typeof dialog.close === 'function') dialog.close();
      dialog.remove();
    };

    const choose = () => {
      if (target && currentPath) target.value = currentPath;
      if (typeof onChoose === 'function') onChoose(currentPath);
      if (target) {
        saveFolders();
        refreshPreviewSafe();
      }
      close();
    };

    async function load(path) {
      pathLabel.textContent = 'Carregando…';
      list.textContent = '';
      try {
        const data = await api(`/api/browse?path=${encodeURIComponent(path || '')}`);
        currentPath = data.path;
        pathLabel.textContent = data.path;
        drivesBox.textContent = '';
        for (const drive of data.drives || []) {
          drivesBox.append(el('button', {
            class: 'chip',
            type: 'button',
            onclick: () => load(drive.path),
          }, [el('span', { text: drive.name })]));
        }
        if (data.parent) {
          list.append(el('button', {
            class: 'av1-browser-row',
            type: 'button',
            onclick: () => load(data.parent),
          }, [el('span', { class: 'av1-browser-icon', text: '↰' }), el('span', { text: 'Pasta acima' })]));
        }
        for (const entry of data.entries) {
          if (!entry.isDir) continue;
          list.append(el('button', {
            class: 'av1-browser-row',
            type: 'button',
            ondblclick: () => load(entry.path),
            onclick: () => load(entry.path),
          }, [
            el('span', { class: 'av1-browser-icon', text: '📁' }),
            el('span', { text: entry.name }),
          ]));
        }
        if (!data.entries.some((entry) => entry.isDir)) {
          list.append(el('p', { class: 'av1-empty', text: 'Nenhuma subpasta.' }));
        }
      } catch (err) {
        // Sem resposta do serviço a mensagem é a de "fora do ar", não "Failed to fetch".
        pathLabel.textContent = err.network ? err.message : `Erro: ${err.message}`;
      }
    }

    const manual = el('input', { class: 'field-input', type: 'text', value: current, spellcheck: 'false' });
    manual.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') load(manual.value.trim());
    });

    dialog.append(
      el('div', { class: 'av1-dialog-head' }, [
        el('div', {}, [
          el('h3', { class: 'section-title', text: title || 'Escolher pasta' }),
          el('p', { class: 'muted', text: 'Clique para entrar; escolha a pasta atual no botão abaixo.' }),
        ]),
        el('button', { class: 'modal-close', type: 'button', html: '&times;', onclick: close }),
      ]),
      el('div', { class: 'av1-dialog-bar' }, [manual, el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => load(manual.value.trim()) }, [el('span', { text: 'Ir' })])]),
      drivesBox,
      pathLabel,
      list,
      el('div', { class: 'av1-dialog-foot' }, [
        el('span', { class: 'av1-inline-status', text: 'A escolha vira a pasta de entrada ou de saída.' }),
        el('div', { class: 'av1-dialog-actions' }, [
          el('button', { class: 'btn btn-ghost', type: 'button', onclick: close }, [el('span', { text: 'Cancelar' })]),
          el('button', { class: 'btn btn-primary', type: 'button', onclick: choose }, [el('span', { text: 'Usar esta pasta' })]),
        ]),
      ]),
    );
    dialog.addEventListener('cancel', (event) => { event.preventDefault(); close(); });
    document.body.append(dialog);
    // Navegador antigo (ou jsdom) sem showModal: o atributo open faz o mesmo papel.
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
    load(current);
  }

  function refreshPreviewSafe() {
    try {
      const { options } = readOptions();
      const sample = selectedFiles()[0]?.path || 'D:\\Videos\\filme.mkv';
      const out = state.ui.outputFolder.value.trim();
      state.ui.commandPreview.textContent = C.displayCommand(C.buildArgs({
        mode: options.mode,
        input: sample,
        output: options.mode === 'analyze' ? null : C.outputPathFor(sample, out, options),
        options,
      }));
    } catch {
      /* prévia é cosmética */
    }
  }

  /* -------------------------------------------------- controles auxiliares */

  function makeSwitch({ title, help, checked = false, onchange }) {
    const input = el('input', { class: 'switch-input', type: 'checkbox', checked });
    if (onchange) input.addEventListener('change', onchange);
    const node = el('label', { class: 'switch' }, [
      input,
      el('span', { class: 'switch-track' }, [el('span', { class: 'switch-thumb' })]),
      el('span', { class: 'switch-text' }, [
        el('span', { class: 'switch-title', text: title }),
        help ? el('span', { class: 'switch-help', text: help }) : null,
      ]),
    ]);
    return { node, input };
  }

  function textField({ label, value = '', placeholder = '', hint = '' }) {
    const input = el('input', { class: 'field-input', type: 'text', value, placeholder, spellcheck: 'false' });
    const hintNode = hint ? el('span', { class: 'field-hint', text: hint }) : null;
    const node = el('div', { class: 'field' }, [
      el('label', { class: 'field-label', text: label }),
      input,
      hintNode,
    ]);
    return { node, input, hintNode, label };
  }

  function numberField({ label, value = '', min, max, step = 1, hint = '' }) {
    const input = el('input', { class: 'field-input', type: 'number', value: String(value), min, max, step });
    const hintNode = hint ? el('span', { class: 'field-hint', text: hint }) : null;
    return {
      node: el('div', { class: 'field' }, [
        el('label', { class: 'field-label', text: label }),
        input,
        hintNode,
      ]),
      input,
      hintNode,
    };
  }

  function selectField({ label, options, value, hint }) {
    const select = el('select', { class: 'field-input' },
      options.map((option) => {
        const node = el('option', { value: option.value, text: option.label });
        return node;
      }));
    select.value = value ?? '';
    const hintNode = hint ? el('span', { class: 'field-hint', text: hint }) : null;
    return {
      node: el('div', { class: 'field' }, [
        el('label', { class: 'field-label', text: label }),
        select,
        hintNode,
      ]),
      select,
      hintNode,
    };
  }

  /* --------------------------------------------------------------- abas */

  // O painel tem duas abas: o conversor de pastas (esta tela) e o pipeline do
  // Immich (immich-panel.js). Cada aba monta o próprio conteúdo e controla o
  // rodapé; a troca só alterna qual está visível.
  function initTabs(body, ctx) {
    const tabConversor = el('button', { class: 'av1-tab is-active', type: 'button', role: 'tab', 'aria-selected': 'true', dataset: { tab: 'conversor' } }, [el('span', { text: 'Conversor' })]);
    const tabImmich = el('button', { class: 'av1-tab', type: 'button', role: 'tab', 'aria-selected': 'false', dataset: { tab: 'immich' } }, [el('span', { text: 'Immich' })]);
    const tabBar = el('div', { class: 'av1-tabs', role: 'tablist' }, [tabConversor, tabImmich]);
    const conversorBody = el('div', { class: 'av1-tab-panel', dataset: { panel: 'conversor' } });
    const immichBody = el('div', { class: 'av1-tab-panel', dataset: { panel: 'immich' }, hidden: true });

    let active = 'conversor';
    let conversorFooter = null;
    let immichFooter = null;
    let immichPanel = null;

    const setActive = (name) => {
      active = name;
      tabConversor.classList.toggle('is-active', name === 'conversor');
      tabImmich.classList.toggle('is-active', name === 'immich');
      tabConversor.setAttribute('aria-selected', name === 'conversor' ? 'true' : 'false');
      tabImmich.setAttribute('aria-selected', name === 'immich' ? 'true' : 'false');
      conversorBody.hidden = name !== 'conversor';
      immichBody.hidden = name !== 'immich';
      ctx.setFooter(name === 'conversor' ? conversorFooter : immichFooter);
      if (name === 'immich') immichPanel?.onShow?.();
      else {
        try { refreshPreviewSafe(); } catch { /* prévia é cosmética */ }
      }
    };

    const conversorCtx = {
      ...ctx,
      setFooter: (node) => {
        conversorFooter = node || null;
        if (active === 'conversor') ctx.setFooter(node);
      },
    };
    const immichCtx = {
      ...ctx,
      setFooter: (node) => {
        immichFooter = node || null;
        if (active === 'immich') ctx.setFooter(node);
      },
    };

    body.append(tabBar, conversorBody, immichBody);
    init(conversorBody, conversorCtx);

    const factory = global.Av1ImmichPanel;
    if (factory && typeof factory.create === 'function') {
      immichPanel = factory.create(immichBody, immichCtx, {
        el,
        api,
        fmt,
        makeSwitch,
        textField,
        numberField,
        selectField,
        pickFolder: (options) => openFolderDialog(options),
      });
    } else {
      immichBody.append(el('p', { class: 'muted', text: 'O painel do Immich não foi carregado (immich-panel.js).' }));
    }

    tabConversor.addEventListener('click', () => setActive('conversor'));
    tabImmich.addEventListener('click', () => setActive('immich'));
    setActive('conversor');
    ctx.onClose?.(() => {
      try { immichPanel?.destroy?.(); } catch { /* nada */ }
    });
  }

  /* ------------------------------------------------------------- registro */

  Shell.register({ id: 'av1-encoder', init: initTabs });
})(window);

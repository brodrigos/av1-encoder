/**
 * Codificador AV1 — aba "Immich"
 *
 * Interface do pipeline do Immich: conexão (URL + chave de API), pastas
 * (trabalho e backup obrigatório), opções (VMAF alvo, encoder, preset),
 * listagem dos vídeos, as três fases (análise → conversão → substituição) com
 * iniciar/pausar/retomar/cancelar, relatório de economia e tabela paginada.
 *
 * Quem executa tudo é o serviço local (runner/immich.mjs); esta tela só
 * configura e acompanha. O estado vive no servidor, então fechar e abrir de
 * novo (ou desligar o PC) não perde o andamento.
 */
(function (global) {
  'use strict';

  const C = global.Av1Core;

  const PHASE_INFO = {
    analyze: {
      title: '1 · Análise',
      desc: 'Baixa cada vídeo (SHA-1 conferido), testa CRFs com o ab-av1 e escolhe o menor arquivo que atinge o VMAF alvo. Nada é alterado no Immich.',
      start: 'Iniciar análise',
    },
    convert: {
      title: '2 · Conversão',
      desc: 'Codifica em AV1 sem substituir no Immich. Cada arquivo só é aceito depois de conferido: codec AV1, resolução, duração, faixas idênticas, metadados, datas, decodificação completa e VMAF do arquivo inteiro.',
      start: 'Iniciar conversão',
    },
    replace: {
      title: '3 · Substituição',
      desc: 'Antes de tocar no Immich, salva o original na pasta de backup e confere o SHA-1 do backup. Só então envia o convertido e confere o checksum no servidor.',
      start: 'Iniciar substituição',
    },
  };
  const PHASE_LABEL = { analyze: 'Análise', convert: 'Conversão', replace: 'Substituição' };

  function create(host, ctx, tk) {
    const el = tk.el;
    const api = tk.api;
    const fmt = tk.fmt;

    const state = {
      session: null,
      assets: null,
      page: { offset: 0, limit: 50, status: '', q: '' },
      logSeq: 0,
      lastLogSeq: 0,
      logs: [],
      timer: null,
      destroyed: false,
      fetching: false,
      assetsAt: 0,
      lastAssetsKey: '',
      filled: false,
      searchTimer: null,
    };

    /* ------------------------------------------------------------ seções */

    const intro = el('p', {
      class: 'av1-lede',
      text: 'Converte os vídeos do seu Immich para AV1 sem perda visível de qualidade, em três fases: '
        + 'análise (CRF por VMAF), conversão sem substituir e substituição com backup obrigatório do original. '
        + 'O arquivo convertido recebe os mesmos metadados do original e é conferido antes de ser aceito. '
        + 'Tudo roda no serviço local e pode ser retomado depois de desligar o PC.',
    });

    /* --------------------------------------------- donut de progresso */

    const SVG_NS = 'http://www.w3.org/2000/svg';
    const DONUT_R = 15.9155;
    const DONUT_CIRC = 2 * Math.PI * DONUT_R;
    const svgNode = (tag, attrs) => {
      const node = document.createElementNS(SVG_NS, tag);
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
      return node;
    };
    const donutFill = svgNode('circle', {
      class: 'av1-im-donut-fill', cx: '21', cy: '21', r: String(DONUT_R),
      transform: 'rotate(-90 21 21)', 'stroke-dasharray': `0 ${DONUT_CIRC.toFixed(2)}`,
    });
    const donutSvg = svgNode('svg', { class: 'av1-im-donut-svg', viewBox: '0 0 42 42', 'aria-hidden': 'true' });
    donutSvg.append(
      svgNode('circle', { class: 'av1-im-donut-track', cx: '21', cy: '21', r: String(DONUT_R) }),
      donutFill,
    );
    const donutPct = el('span', { class: 'av1-im-donut-pct', text: '0%' });
    const donutWrap = el('div', { class: 'av1-im-donut', role: 'img', 'aria-label': 'Progresso da etapa' }, [donutSvg, donutPct]);
    const donutPhase = el('strong', { class: 'av1-im-progress-phase', text: '' });
    const donutDetail = el('span', { class: 'av1-im-progress-detail', text: '' });
    const progressBox = el('div', { class: 'av1-im-progress', hidden: true }, [
      donutWrap,
      el('div', { class: 'av1-im-progress-text' }, [donutPhase, donutDetail]),
    ]);
    const introRow = el('div', { class: 'av1-im-intro' }, [intro, progressBox]);

    /* --------------------------------------------------------- conexão */

    const ui = {};
    const serverDot = el('span', { class: 'av1-dot' });
    const serverText = el('div', { class: 'av1-runner-text' }, [
      el('strong', { text: 'Immich não testado' }),
      el('span', { text: 'Informe a URL e a chave de API e clique em Testar conexão.' }),
    ]);
    const testBtn = el('button', { class: 'btn btn-secondary btn-sm', type: 'button', onclick: () => testConnection() }, [
      el('span', { text: 'Testar conexão' }),
    ]);
    const saveBtn = el('button', { class: 'btn btn-primary btn-sm', type: 'button', onclick: () => saveAll() }, [
      el('span', { text: 'Salvar configuração' }),
    ]);
    const serverCard = el('div', { class: 'av1-runner-card', 'data-state': 'checking' }, [serverDot, serverText, testBtn]);

    ui.serverUrl = tk.textField({
      label: 'URL do Immich',
      value: 'http://192.168.1.130:2283',
      placeholder: 'http://192.168.1.130:2283',
      hint: 'Endereço do servidor Immich (com http:// ou https:// e porta, se houver).',
    });
    ui.apiKey = tk.textField({
      label: 'Chave de API do Immich',
      value: '',
      placeholder: 'Account Settings → API Keys',
      hint: 'A chave fica gravada só nesta máquina, na pasta de dados do app. Deixe em branco para manter a chave salva.',
    });
    ui.apiKey.input.type = 'password';
    ui.apiKey.input.autocomplete = 'off';
    ui.workDir = tk.textField({
      label: 'Pasta de trabalho',
      value: '',
      placeholder: 'Padrão: pasta de dados do app/immich/work',
      hint: 'Arquivos temporários e convertidos ficam aqui (são apagados depois de substituídos).',
    });
    ui.backupDir = tk.textField({
      label: 'Pasta de backup dos originais (obrigatória para substituir)',
      value: '',
      placeholder: 'Ex.: D:\\Backup\\Immich-originais',
      hint: 'Escolha uma pasta FORA da pasta de trabalho. Os originais ficam guardados lá antes de qualquer substituição, com um backup.json e o SHA-1 conferido.',
    });
    const browseWork = el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => tk.pickFolder({ target: ui.workDir.input, title: 'Pasta de trabalho', onChoose: () => {} }) }, [el('span', { text: 'Procurar…' })]);
    const browseBackup = el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => tk.pickFolder({ target: ui.backupDir.input, title: 'Pasta de backup dos originais', onChoose: () => {} }) }, [el('span', { text: 'Procurar…' })]);
    const workRow = el('div', { class: 'av1-path-row' }, [ui.workDir.input, browseWork]);
    const backupRow = el('div', { class: 'av1-path-row' }, [ui.backupDir.input, browseBackup]);

    const connectionSection = el('section', { class: 'av1-section', 'data-section': 'immich-connection' }, [
      el('h3', { class: 'section-title', text: 'Conexão e pastas' }),
      serverCard,
      el('div', { class: 'av1-grid av1-grid-2' }, [ui.serverUrl.node, ui.apiKey.node]),
      el('div', { class: 'av1-fields' }, [
        el('label', { class: 'field-label', text: ui.workDir.label }), workRow,
        el('label', { class: 'field-label', text: ui.backupDir.label }), backupRow,
      ]),
      el('div', { class: 'av1-scan-row' }, [saveBtn, el('span', { class: 'av1-inline-status', text: 'A chave nunca é devolvida pela API; para trocar, digite outra.' })]),
    ]);

    /* --------------------------------------------------------- opções */

    const encoderOptions = C.ENCODERS.map((item) => ({ value: item.id, label: item.label }));
    ui.encoder = tk.selectField({ label: 'Encoder', options: encoderOptions, value: 'libsvtav1' });
    ui.preset = tk.numberField({ label: 'Preset', value: 8, min: 0, max: 13, step: 1, hint: 'SVT-AV1: 0–13 (8 é o padrão). aom: 0–8.' });
    ui.minVmaf = tk.numberField({ label: 'VMAF alvo ("sem perda")', value: 97, min: 50, max: 100, step: 0.5, hint: 'Padrão 97 (o app usa 95). Mais alto = mais qualidade e arquivo maior.' });
    ui.container = tk.selectField({
      label: 'Contêiner',
      options: [
        { value: 'auto', label: 'Automático (mantém a família do original)' },
        { value: 'mp4', label: 'MP4' },
        { value: 'mkv', label: 'MKV (aceita todas as faixas)' },
        { value: 'webm', label: 'WebM' },
      ],
      value: 'auto',
      hint: 'Automático: MP4/MOV viram MP4; WebM vira WebM; o resto vira MKV. Legendas/faixas incompatíveis mandam para MKV.',
    });
    ui.concurrency = tk.numberField({ label: 'Paralelismo', value: 1, min: 1, max: 8, step: 1, hint: 'Arquivos processados ao mesmo tempo nesta máquina (1–8).' });
    ui.minSavings = tk.numberField({ label: 'Economia mínima (%)', value: 5, min: 0, max: 95, step: 1, hint: 'Abaixo disso o vídeo é marcado como "Sem ganho".' });
    ui.samples = tk.numberField({ label: 'Amostras (opcional)', value: '', min: 1, max: 100, step: 1, hint: 'Quantas amostras o ab-av1 testa na análise. Vazio = padrão do ab-av1.' });
    ui.sampleDuration = tk.textField({ label: 'Duração da amostra (opcional)', value: '', placeholder: 'Ex.: 5s', hint: 'Vazio = padrão do ab-av1.' });
    ui.samples.node.classList.add('av1-col');
    ui.sampleDuration.input.classList.add('av1-col');

    ui.pixFormat = tk.textField({ label: 'Formato de pixel (opcional)', value: '', placeholder: 'ex.: yuv420p10le' });
    ui.keyint = tk.numberField({ label: 'Keyint (opcional)', value: '', min: 1, max: 10000, step: 1 });
    ui.vfilter = tk.textField({ label: 'Filtro de vídeo (opcional)', value: '', placeholder: 'ex.: scale=1920:-2' });
    ui.svt = tk.textField({ label: 'Args --svt (opcional)', value: '', placeholder: 'separados por vírgula' });
    ui.enc = tk.textField({ label: 'Args --enc (opcional)', value: '', placeholder: 'separados por vírgula' });
    ui.replaceStrategy = tk.selectField({
      label: 'Estratégia de substituição',
      options: [
        { value: 'auto', label: 'Automática (pela versão do Immich)' },
        { value: 'replace', label: 'Trocar o original no mesmo item (Immich ≤ 2.x)' },
        { value: 'copy', label: 'Item novo + antigo na lixeira (Immich ≥ 3.x)' },
      ],
      value: 'auto',
    });

    const advanced = el('details', { class: 'av1-details' }, [
      el('summary', { text: 'Opções avançadas' }),
      el('div', { class: 'av1-grid av1-grid-3' }, [
        ui.pixFormat.node, ui.keyint.node, ui.vfilter.node,
        ui.svt.node, ui.enc.node, ui.replaceStrategy.node,
      ]),
    ]);

    const optionsSection = el('section', { class: 'av1-section', 'data-section': 'immich-options' }, [
      el('h3', { class: 'section-title', text: 'Opções de codificação' }),
      el('div', { class: 'av1-grid av1-grid-4' }, [
        ui.minVmaf.node, ui.encoder.node, ui.preset.node, ui.container.node,
        ui.concurrency.node, ui.minSavings.node, ui.samples.node, ui.sampleDuration.node,
      ]),
      advanced,
    ]);

    /* -------------------------------------------------------- listagem */

    const scanBtn = el('button', { class: 'btn btn-secondary', type: 'button', onclick: () => scanVideos() }, [
      el('span', { text: 'Listar vídeos do Immich' }),
    ]);
    const scanStatus = el('span', { class: 'av1-inline-status', text: 'Nenhuma listagem ainda.' });
    const listSection = el('section', { class: 'av1-section', 'data-section': 'immich-list' }, [
      el('h3', { class: 'section-title', text: 'Vídeos do Immich' }),
      el('p', { class: 'muted', text: 'Busca todos os vídeos (exceto a lixeira) e monta a fila. Rodar de novo adiciona os novos e mantém o andamento dos que já existem.' }),
      el('div', { class: 'av1-scan-row' }, [scanBtn, scanStatus]),
    ]);
    ui.scanBtn = scanBtn;

    /* --------------------------------------------------------- fases */

    const phaseNodes = {};
    const phasesSection = el('section', { class: 'av1-section', 'data-section': 'immich-phases' }, [
      el('h3', { class: 'section-title', text: 'Fases' }),
      el('div', { class: 'av1-phases' }),
    ]);
    const phasesBox = phasesSection.querySelector('.av1-phases');

    for (const phase of ['analyze', 'convert', 'replace']) {
      const info = PHASE_INFO[phase];
      const count = el('span', { class: 'av1-inline-status', text: '—' });
      const note = el('p', { class: 'av1-phase-note', hidden: true });
      const startBtn = el('button', { class: 'btn btn-primary btn-sm', type: 'button', disabled: true, onclick: () => startPhase(phase) }, [
        el('span', { text: info.start }),
      ]);
      const extraBtn = el('button', { class: 'btn btn-ghost btn-sm', type: 'button', disabled: true, hidden: true });
      let noGainRow = null;
      let noGainInput = null;
      let noGainBtn = null;
      let noGainBreakdown = null;
      if (phase === 'analyze') {
        extraBtn.append(el('span', { text: 'Reanalisar todos' }));
        extraBtn.addEventListener('click', () => startPhase('analyze', { reanalyze: true }));
        noGainInput = el('input', {
          class: 'field-input av1-im-reanalyze-input',
          type: 'number',
          min: '50',
          max: '100',
          step: '0.5',
          'aria-label': 'VMAF alvo para reanalisar os vídeos sem ganho',
          title: 'VMAF alvo para reanalisar os vídeos sem ganho (precisa ser menor que o alvo usado na análise)',
        });
        noGainBtn = el('button', { class: 'btn btn-ghost btn-sm av1-im-reanalyze-btn', type: 'button', disabled: true, onclick: () => reanalyzeNoGain() }, [
          el('span', { text: 'Reanalisar sem ganho' }),
        ]);
        noGainInput.addEventListener('input', () => {
          noGainInput.dataset.touched = '1';
          noGainBtn.firstElementChild.textContent = `Reanalisar sem ganho (VMAF ${noGainInput.value || '?'})`;
        });
        noGainRow = el('div', { class: 'av1-im-reanalyze', hidden: true }, [
          el('label', { text: 'VMAF menor só para os "Sem ganho"' }),
          noGainInput,
          noGainBtn,
        ]);
        noGainBreakdown = el('div', { class: 'av1-im-nogain-breakdown', hidden: true });
      } else {
        extraBtn.append(el('span', { text: 'Reenfileirar falhas' }));
        extraBtn.addEventListener('click', () => retryFailed(phase));
      }
      const card = el('div', { class: 'av1-phase', 'data-phase': phase }, [
        el('h4', { class: 'av1-phase-title', text: info.title }),
        el('p', { class: 'av1-phase-desc', text: info.desc }),
        note,
        noGainRow,
        noGainBreakdown,
        el('div', { class: 'av1-phase-foot' }, [startBtn, extraBtn]),
        count,
      ]);
      phaseNodes[phase] = { card, count, note, startBtn, extraBtn, noGainRow, noGainInput, noGainBtn, noGainBreakdown };
      phasesBox.append(card);
    }

    /* ------------------------------------------------------- relatório */

    const tiles = el('div', { class: 'av1-tiles' });
    const csvLink = el('a', { class: 'btn btn-ghost btn-sm', href: '/api/immich/report.csv', download: 'relatorio-immich-av1.csv' }, [el('span', { text: 'Baixar CSV' })]);
    const jsonLink = el('a', { class: 'btn btn-ghost btn-sm', href: '/api/immich/report.json', download: 'relatorio-immich-av1.json', target: '_blank', rel: 'noopener' }, [el('span', { text: 'Baixar JSON' })]);
    const reportSection = el('section', { class: 'av1-section', 'data-section': 'immich-report' }, [
      el('h3', { class: 'section-title', text: 'Relatório de economia de storage' }),
      tiles,
      el('div', { class: 'av1-scan-row' }, [
        csvLink, jsonLink,
        el('span', { class: 'av1-inline-status', text: 'Previsto = estimativa da análise; confirmado = tamanho real do arquivo conferido.' }),
      ]),
    ]);

    /* --------------------------------------------------------- tabela */

    const statusFilter = tk.selectField({
      label: 'Status',
      options: [{ value: '', label: 'Todos os status' }, ...Object.entries(C.IMMICH_STATUS).map(([value, label]) => ({ value, label }))],
      value: '',
    });
    const searchInput = el('input', { class: 'field-input', type: 'search', placeholder: 'Filtrar por nome ou ID…', spellcheck: 'false' });
    searchInput.addEventListener('input', () => {
      clearTimeout(state.searchTimer);
      state.searchTimer = setTimeout(() => {
        state.page.q = searchInput.value.trim();
        state.page.offset = 0;
        poll({ forceAssets: true });
      }, 300);
    });
    const pageInfo = el('span', { class: 'av1-inline-status', text: '' });
    const prevBtn = el('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, [el('span', { text: 'Anterior' })]);
    const nextBtn = el('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, [el('span', { text: 'Próxima' })]);
    prevBtn.addEventListener('click', () => {
      state.page.offset = Math.max(0, state.page.offset - state.page.limit);
      poll({ forceAssets: true });
    });
    nextBtn.addEventListener('click', () => {
      const total = state.assets?.filtered ?? 0;
      if (state.page.offset + state.page.limit < total) {
        state.page.offset += state.page.limit;
        poll({ forceAssets: true });
      }
    });
    statusFilter.select.addEventListener('change', () => {
      state.page.status = statusFilter.select.value;
      state.page.offset = 0;
      poll({ forceAssets: true });
    });
    const tableBody = el('tbody');
    const table = el('table', { class: 'av1-table av1-im-table' }, [
      el('thead', {}, [
        el('tr', {}, [
          el('th', { text: 'Arquivo' }),
          el('th', { text: 'Status' }),
          el('th', { text: 'Original' }),
          el('th', { text: 'CRF' }),
          el('th', { text: 'VMAF (análise / conferido)' }),
          el('th', { text: 'Convertido' }),
          el('th', { text: 'Economia' }),
        ]),
      ]),
      tableBody,
    ]);
    const tableSection = el('section', { class: 'av1-section', 'data-section': 'immich-table' }, [
      el('h3', { class: 'section-title', text: 'Arquivos' }),
      el('div', { class: 'av1-im-filters' }, [statusFilter.select, searchInput]),
      el('div', { class: 'av1-table-wrap av1-im-table-wrap' }, [table]),
      el('div', { class: 'av1-scan-row' }, [prevBtn, nextBtn, pageInfo]),
    ]);

    /* ------------------------------------------------------------ log */

    const logBox = el('div', { class: 'av1-log av1-im-log', role: 'log', 'aria-live': 'polite' });
    const logSection = el('section', { class: 'av1-section', 'data-section': 'immich-log' }, [
      el('h3', { class: 'section-title', text: 'Registro' }),
      logBox,
    ]);

    /* ---------------------------------------------------------- rodapé */

    const footerStatus = el('span', { class: 'action-status', text: 'Immich: pronto' });
    const pauseBtn = el('button', { class: 'btn btn-secondary', type: 'button', disabled: true, onclick: () => pausePhase() }, [el('span', { text: 'Pausar' })]);
    const resumeBtn = el('button', { class: 'btn btn-primary', type: 'button', disabled: true, hidden: true, onclick: () => resumePhase() }, [el('span', { text: 'Retomar' })]);
    const cancelBtn = el('button', { class: 'btn btn-ghost', type: 'button', disabled: true, hidden: true, onclick: () => cancelPhase() }, [el('span', { text: 'Cancelar' })]);
    const footer = el('div', { class: 'av1-footer av1-im-footer' }, [footerStatus, pauseBtn, resumeBtn, cancelBtn]);

    host.append(
      introRow, connectionSection, optionsSection, listSection, phasesSection, reportSection, tableSection, logSection,
    );
    ctx.setFooter(footer);

    /* ================================================================ */

    function busy() {
      const runState = state.session?.runState || 'idle';
      return runState === 'running' || runState === 'paused';
    }

    function fillConfigOnce(config) {
      if (state.filled || !config) return;
      state.filled = true;
      ui.serverUrl.input.value = config.serverUrl || '';
      ui.workDir.input.value = config.workDir || '';
      ui.backupDir.input.value = config.backupDir || '';
      if (config.apiKeySet) ui.apiKey.input.placeholder = '•••••••• (chave salva — deixe em branco para manter)';
      const opts = config.options || {};
      if (opts.encoder) ui.encoder.select.value = opts.encoder;
      if (opts.preset !== undefined && opts.preset !== null) ui.preset.input.value = String(opts.preset);
      if (opts.minVmaf !== undefined) ui.minVmaf.input.value = String(opts.minVmaf);
      if (opts.container) ui.container.select.value = opts.container;
      if (opts.concurrency !== undefined) ui.concurrency.input.value = String(opts.concurrency);
      if (opts.minSavingsPercent !== undefined) ui.minSavings.input.value = String(opts.minSavingsPercent);
      if (opts.samples !== null && opts.samples !== undefined) ui.samples.input.value = String(opts.samples);
      if (opts.sampleDuration) ui.sampleDuration.input.value = String(opts.sampleDuration);
      if (opts.pixFormat) ui.pixFormat.input.value = String(opts.pixFormat);
      if (opts.keyint !== null && opts.keyint !== undefined) ui.keyint.input.value = String(opts.keyint);
      if (opts.vfilter) ui.vfilter.input.value = String(opts.vfilter);
      if (Array.isArray(opts.svt) && opts.svt.length) ui.svt.input.value = opts.svt.join(', ');
      if (Array.isArray(opts.enc) && opts.enc.length) ui.enc.input.value = opts.enc.join(', ');
      if (opts.replaceStrategy) ui.replaceStrategy.select.value = opts.replaceStrategy;
    }

    function readConfig() {
      return {
        serverUrl: ui.serverUrl.input.value.trim(),
        apiKey: ui.apiKey.input.value.trim(),
        workDir: ui.workDir.input.value.trim(),
        backupDir: ui.backupDir.input.value.trim(),
        options: {
          encoder: ui.encoder.select.value,
          preset: Number(ui.preset.input.value),
          minVmaf: Number(ui.minVmaf.input.value),
          container: ui.container.select.value,
          concurrency: Number(ui.concurrency.input.value),
          minSavingsPercent: Number(ui.minSavings.input.value),
          samples: ui.samples.input.value === '' ? null : Number(ui.samples.input.value),
          sampleDuration: ui.sampleDuration.input.value.trim() || null,
          pixFormat: ui.pixFormat.input.value.trim() || null,
          keyint: ui.keyint.input.value === '' ? null : Number(ui.keyint.input.value),
          vfilter: ui.vfilter.input.value.trim(),
          svt: ui.svt.input.value.trim(),
          enc: ui.enc.input.value.trim(),
          replaceStrategy: ui.replaceStrategy.select.value,
          maxEncodedPercent: 100,
        },
      };
    }

    async function saveAll({ quiet = false } = {}) {
      const cfg = readConfig();
      const body = {
        serverUrl: cfg.serverUrl,
        workDir: cfg.workDir,
        backupDir: cfg.backupDir,
        options: cfg.options,
      };
      if (cfg.apiKey) body.apiKey = cfg.apiKey;
      const res = await api('/api/immich/config', { method: 'POST', body: JSON.stringify(body) });
      if (cfg.apiKey) {
        ui.apiKey.input.value = '';
        ui.apiKey.input.placeholder = '•••••••• (chave salva — deixe em branco para manter)';
      }
      if (!quiet) ctx.toast('Configuração do Immich salva.', 'success');
      await poll({ forceAssets: false });
      return res.config;
    }

    async function testConnection() {
      testBtn.disabled = true;
      serverCard.dataset.state = 'checking';
      try {
        const cfg = readConfig();
        const res = await api('/api/immich/test', {
          method: 'POST',
          body: JSON.stringify({ serverUrl: cfg.serverUrl, apiKey: cfg.apiKey || undefined }),
        });
        const version = res.version ? `${res.version.major}.${res.version.minor}.${res.version.patch}` : '?';
        ctx.toast(`Conectado ao Immich ${version} (${res.user?.email || res.user?.name || '?'}).`, 'success');
        await poll({ forceAssets: false });
      } catch (err) {
        serverCard.dataset.state = 'offline';
        serverText.textContent = '';
        serverText.append(el('strong', { text: 'Não conectou ao Immich' }), el('span', { text: err.message }));
        ctx.toast(err.message, 'error');
      } finally {
        testBtn.disabled = false;
      }
    }

    async function scanVideos() {
      if (busy()) return;
      scanBtn.disabled = true;
      scanStatus.textContent = 'Listando vídeos no Immich…';
      try {
        await saveAll({ quiet: true });
        const res = await api('/api/immich/scan', { method: 'POST', body: '{}' });
        scanStatus.textContent = `${res.summary.total} vídeo(s) na fila · ${res.added} novo(s)${res.missing ? ` · ${res.missing} não estão mais no servidor` : ''}.`;
        ctx.toast(`Listagem concluída: ${res.summary.total} vídeo(s), ${res.added} novo(s).`, 'success');
        state.page.offset = 0;
        await poll({ forceAssets: true });
      } catch (err) {
        scanStatus.textContent = err.message;
        ctx.toast(err.message, 'error');
      } finally {
        scanBtn.disabled = false;
      }
    }

    async function startPhase(phase, { reanalyze = false, reanalyzeNoGain = false, vmafTarget = null } = {}) {
      if (busy()) return;
      try {
        if (phase === 'replace') {
          const cfg = readConfig();
          if (!cfg.backupDir) {
            ctx.toast('Escolha a pasta de backup dos originais antes de substituir.', 'warning');
            return;
          }
          const ok = typeof global.confirm === 'function'
            ? global.confirm(
              'Substituir os arquivos convertidos no Immich?\n\n'
              + `O original de cada vídeo será salvo e conferido em:\n${cfg.backupDir}\n\n`
              + 'Só depois do backup conferido o arquivo convertido é enviado ao Immich.',
            )
            : true;
          if (!ok) return;
        }
        await saveAll({ quiet: true });
        const payload = { phase, reanalyze };
        if (reanalyzeNoGain) {
          payload.reanalyzeNoGain = true;
          payload.vmafTarget = vmafTarget;
        }
        await api('/api/immich/start', { method: 'POST', body: JSON.stringify(payload) });
        ctx.toast(reanalyzeNoGain
          ? `Reanálise dos vídeos sem ganho iniciada com VMAF ${vmafTarget}.`
          : reanalyze ? 'Reanálise iniciada.' : `Fase iniciada: ${PHASE_LABEL[phase]}.`, 'success');
        await poll({ forceAssets: true });
      } catch (err) {
        ctx.toast(err.message, 'error');
        await poll({ forceAssets: true });
      }
    }

    function suggestedNoGainVmaf() {
      const base = Number(state.session?.options?.minVmaf) || 97;
      return Math.max(50, Math.round((base - 2) * 2) / 2);
    }

    async function reanalyzeNoGain() {
      if (busy()) return;
      const input = phaseNodes.analyze.noGainInput;
      const value = Number(input?.value);
      if (!Number.isFinite(value) || value < 50 || value > 100) {
        ctx.toast('Informe um VMAF alvo entre 50 e 100 para a reanálise.', 'warning');
        return;
      }
      const ok = typeof global.confirm === 'function'
        ? global.confirm(`Reanalisar os vídeos "Sem ganho" com VMAF alvo ${value}?\n\nSó os vídeos com a flag "Sem ganho" serão refeitos; os já analisados não mudam.`)
        : true;
      if (!ok) return;
      await startPhase('analyze', { reanalyzeNoGain: true, vmafTarget: value });
    }

    async function pausePhase() {
      try {
        await api('/api/immich/pause', { method: 'POST', body: '{}' });
        ctx.toast('Pausa pedida: o arquivo em andamento termina e os próximos não iniciam.', 'info');
        await poll();
      } catch (err) {
        ctx.toast(err.message, 'error');
      }
    }

    async function resumePhase() {
      try {
        await api('/api/immich/resume', { method: 'POST', body: '{}' });
        ctx.toast('Fase retomada.', 'success');
        await poll({ forceAssets: true });
      } catch (err) {
        ctx.toast(err.message, 'error');
      }
    }

    async function cancelPhase() {
      const ok = typeof global.confirm === 'function'
        ? global.confirm('Cancelar a fase em execução? O arquivo em andamento é interrompido e volta para a fila; o que já foi concluído fica salvo.')
        : true;
      if (!ok) return;
      try {
        await api('/api/immich/cancel', { method: 'POST', body: '{}' });
        ctx.toast('Fase cancelada; os arquivos em andamento voltaram para a fila.', 'info');
        await poll({ forceAssets: true });
      } catch (err) {
        ctx.toast(err.message, 'error');
      }
    }

    async function retryFailed(phase) {
      if (busy()) return;
      try {
        const res = await api('/api/immich/retry-failed', { method: 'POST', body: JSON.stringify({ phase }) });
        ctx.toast(res.retried ? `${res.retried} falha(s) voltaram para a fila.` : 'Nenhuma falha para reenfileirar.', res.retried ? 'success' : 'info');
        await poll({ forceAssets: true });
      } catch (err) {
        ctx.toast(err.message, 'error');
      }
    }

    /* ---------------------------------------------------------- polling */

    async function poll({ forceAssets = false } = {}) {
      if (state.destroyed || state.fetching) return;
      state.fetching = true;
      try {
        const session = await api(`/api/immich/session?logSince=${state.logSeq}`);
        applySession(session);
        const key = `${state.page.offset}|${state.page.limit}|${state.page.status}|${state.page.q}`;
        const stale = Date.now() - state.assetsAt > 4000;
        if (forceAssets || key !== state.lastAssetsKey || stale || !state.assets) {
          await refreshAssets();
        }
      } catch (err) {
        serverCard.dataset.state = 'offline';
        serverText.textContent = '';
        serverText.append(el('strong', { text: 'Serviço local indisponível' }), el('span', { text: err.message }));
      } finally {
        state.fetching = false;
      }
    }

    async function refreshAssets() {
      const params = new URLSearchParams({
        offset: String(state.page.offset),
        limit: String(state.page.limit),
        status: state.page.status || '',
        q: state.page.q || '',
      });
      const data = await api(`/api/immich/assets?${params.toString()}`);
      state.assets = data;
      state.assetsAt = Date.now();
      state.lastAssetsKey = `${state.page.offset}|${state.page.limit}|${state.page.status}|${state.page.q}`;
      renderTable();
    }

    function applySession(session) {
      state.session = session;
      state.logSeq = session.logSeq || state.logSeq;
      fillConfigOnce(session.config);

      const unknown = session.runState === 'idle'
        && (!session.server?.user && !session.server?.checkedAt)
        && session.summary.total === 0;
      if (unknown) {
        serverCard.dataset.state = 'checking';
        serverText.textContent = '';
        serverText.append(
          el('strong', { text: 'Immich não testado' }),
          el('span', { text: 'Informe a URL e a chave de API e clique em Testar conexão.' }),
        );
      } else {
        const srv = session.server || {};
        const version = srv.serverVersion
          ? `Immich ${srv.serverVersion.major}.${srv.serverVersion.minor}.${srv.serverVersion.patch}`
          : 'Immich (versão desconhecida)';
        const who = srv.user?.email || srv.user?.name || '';
        const strategyText = srv.chosen === 'replace'
          ? 'substitui o original no mesmo item'
          : 'item novo + antigo na lixeira';
        serverCard.dataset.state = srv.checkedAt ? 'online' : 'checking';
        serverText.textContent = '';
        serverText.append(
          el('strong', { text: `${version}${who ? ` · ${who}` : ''}` }),
          el('span', { text: `Substituição: ${strategyText}${srv.warning ? ' (a lixeira do Immich ocupa espaço até ser esvaziada)' : ''}` }),
        );
      }

      renderSummary(session);
      renderDonut(session);
      renderPhases(session);
      renderFooter(session);
      appendLogs(session.log || []);
    }

    /** Donut ao lado do texto de apresentação: % da etapa atual (ou da última). */
    function renderDonut(session) {
      const p = session.progress;
      if (!p || !p.phase || !p.total) {
        progressBox.hidden = true;
        return;
      }
      progressBox.hidden = false;
      progressBox.dataset.phase = p.phase;
      const pct = Math.max(0, Math.min(100, Math.round(Number(p.percent) || 0)));
      const dash = ((pct / 100) * DONUT_CIRC).toFixed(2);
      donutFill.setAttribute('stroke-dasharray', `${dash} ${DONUT_CIRC.toFixed(2)}`);
      donutPct.textContent = `${pct}%`;
      const label = PHASE_LABEL[p.phase] || p.phase;
      donutPhase.textContent = label;
      const stateText = session.runState === 'running'
        ? 'em execução'
        : session.runState === 'paused'
          ? 'pausada'
          : pct >= 100 ? 'concluída' : 'parada';
      donutDetail.textContent = `${p.done} de ${p.total} vídeo(s) · ${stateText}`;
      donutWrap.setAttribute('aria-label', `${label}: ${pct}% (${p.done} de ${p.total} vídeos)`);
    }

    /* ---------------------------------------------------------- render */

    function tile(label, value, sub) {
      return el('div', { class: 'av1-tile' }, [
        el('span', { class: 'av1-tile-label', text: label }),
        el('strong', { class: 'av1-tile-value', text: value }),
        sub ? el('span', { class: 'av1-tile-sub', text: sub }) : null,
      ]);
    }

    function signedPercent(value) {
      if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
      return `${Number(value).toFixed(1).replace('.', ',')}%`;
    }

    function renderSummary(session) {
      const s = session.summary;
      const c = s.counts;
      tiles.textContent = '';
      tiles.append(
        tile('Vídeos', String(s.total), `${fmt.bytes(s.totalBytes)} no total`),
        tile(
          'Economia prevista',
          s.predictedInputBytes ? fmt.bytes(s.predictedSavedBytes) : '—',
          s.predictedInputBytes
            ? `${signedPercent(s.predictedSavedPercent)} · ${fmt.bytes(s.predictedInputBytes)} → ${fmt.bytes(s.predictedOutputBytes)}`
            : 'Rode a fase de análise',
        ),
        tile(
          'Convertidos e conferidos',
          s.convertedCount ? fmt.bytes(s.confirmedSavedBytes) : '—',
          s.convertedCount
            ? `${signedPercent(s.confirmedSavedPercent)} · ${s.convertedCount} arquivo(s) verificados`
            : 'Rode a fase de conversão',
        ),
        tile(
          'Substituídos',
          s.replacedCount ? fmt.bytes(s.replacedSavedBytes) : '—',
          `${s.replacedCount} arquivo(s) no Immich`,
        ),
        tile('Analisados', String(s.analyzedCount), `CRF médio ${s.avgCrf !== null ? fmt.number(s.avgCrf, 1) : '—'}`),
        tile('VMAF médio', s.avgVmaf !== null ? fmt.number(s.avgVmaf, 2) : '—', `${c.failed} falha(s) · ${c['no-gain']} sem ganho · ${c.skipped} pulado(s)`),
      );

      const waitingText = session.runState === 'running'
        ? 'em execução'
        : session.runState === 'paused'
          ? 'pausado (dá para retomar)'
          : `${c.pending} pendente(s), ${c.analyzed} analisado(s), ${c.verified} verificado(s)`;
      scanStatus.textContent = `${s.total} vídeo(s) · ${waitingText}.`;
      scanStatus.dataset.kind = c.failed ? 'warning' : s.total ? 'ok' : '';
    }

    const NO_GAIN_ADVICE = {
      amostras: 'Ajuste: amostras',
      vmaf: 'Ajuste: VMAF alvo',
      revisar: 'Ajuste: revisar o motivo',
    };

    function renderPhases(session) {
      const c = session.summary.counts;
      const idle = session.runState === 'idle';
      const eligible = session.eligibility || { analyze: 0, convert: 0, replace: 0 };

      const failedByPhase = session.failedByPhase || {};

      // Análise
      const a = phaseNodes.analyze;
      a.count.textContent = `${eligible.analyze} para analisar · ${c.analyzed} analisado(s) · ${c['no-gain']} sem ganho · ${c.skipped} pulado(s)${failedByPhase.analyze ? ` · ${failedByPhase.analyze} falha(s)` : ''}`;
      a.startBtn.disabled = !idle || eligible.analyze === 0;
      a.extraBtn.hidden = !(c.analyzed + c['no-gain'] > 0);
      a.extraBtn.disabled = !idle || c.analyzed + c['no-gain'] === 0;
      if (a.noGainRow) {
        const noGain = c['no-gain'] || 0;
        a.noGainRow.hidden = noGain === 0;
        const suggested = suggestedNoGainVmaf();
        if (!a.noGainInput.dataset.touched) a.noGainInput.value = String(suggested);
        a.noGainInput.disabled = !idle || noGain === 0;
        a.noGainBtn.disabled = !idle || noGain === 0;
        a.noGainBtn.firstElementChild.textContent = `Reanalisar sem ganho (VMAF ${a.noGainInput.value || suggested})`;
      }
      if (a.noGainBreakdown) {
        const noGain = c['no-gain'] || 0;
        const groups = Array.isArray(session.summary.noGainReasons) ? session.summary.noGainReasons : [];
        a.noGainBreakdown.hidden = noGain === 0 || groups.length === 0;
        a.noGainBreakdown.textContent = '';
        if (!a.noGainBreakdown.hidden) {
          a.noGainBreakdown.append(el('span', {
            class: 'av1-im-nogain-title',
            text: `Motivos dos "Sem ganho" (${noGain}):`,
          }));
          const list = el('ul', { class: 'av1-im-nogain-list' });
          for (const group of groups) {
            list.append(el('li', { 'data-kind': group.key || 'other' }, [
              el('span', { class: 'av1-im-nogain-count', text: `${group.count}× ${group.label || group.key}` }),
              el('span', {
                class: 'av1-im-nogain-advice',
                'data-advice': group.advice || 'revisar',
                text: NO_GAIN_ADVICE[group.advice] || NO_GAIN_ADVICE.revisar,
                title: group.hint || '',
              }),
            ]));
          }
          a.noGainBreakdown.append(list);
        }
      }

      // Conversão
      const v = phaseNodes.convert;
      v.count.textContent = `${eligible.convert} para converter · ${c.converting} convertendo · ${c.verified} verificado(s)${failedByPhase.convert ? ` · ${failedByPhase.convert} falha(s)` : ''}`;
      v.startBtn.disabled = !idle || eligible.convert === 0;
      v.extraBtn.hidden = false;
      v.extraBtn.disabled = !idle || !failedByPhase.convert;

      // Substituição
      const r = phaseNodes.replace;
      r.count.textContent = `${eligible.replace} para substituir · ${c.replaced} substituído(s)${failedByPhase.replace ? ` · ${failedByPhase.replace} falha(s)` : ''}`;
      const backupProblem = session.paths.backupConfigured
        ? session.paths.backupError
        : 'Escolha a pasta de backup dos originais (fora da pasta de trabalho) para liberar a substituição.';
      r.startBtn.disabled = !idle || eligible.replace === 0 || Boolean(backupProblem);
      r.note.hidden = !backupProblem && !session.server?.warning;
      r.note.textContent = '';
      if (backupProblem) {
        r.note.append(el('strong', { text: 'Backup obrigatório: ' }), document.createTextNode(backupProblem));
        r.note.dataset.kind = 'warning';
      } else if (session.server?.warning) {
        r.note.append(el('strong', { text: 'Atenção: ' }), document.createTextNode(session.server.warning));
        r.note.dataset.kind = 'info';
      }
      r.extraBtn.hidden = false;
      r.extraBtn.disabled = !idle || !failedByPhase.replace;
    }

    function renderFooter(session) {
      const running = session.runState === 'running';
      const paused = session.runState === 'paused';
      const phase = session.activePhase ? PHASE_LABEL[session.activePhase] : null;
      const activeCount = (session.active || []).length;
      pauseBtn.hidden = false;
      pauseBtn.disabled = !running || session.pauseRequested;
      resumeBtn.hidden = !paused;
      resumeBtn.disabled = !paused;
      cancelBtn.hidden = !(running || paused);
      cancelBtn.disabled = !(running || paused);
      footerStatus.dataset.kind = running ? 'ok' : paused ? 'warning' : '';
      if (running) {
        footerStatus.textContent = `${phase} em execução · ${activeCount} arquivo(s) agora`
          + `${session.pauseRequested ? ' · pausando ao terminar o arquivo atual' : ''}`;
      } else if (paused) {
        footerStatus.textContent = `${phase || 'Fase'} pausada — use Retomar para continuar de onde parou.`;
      } else {
        footerStatus.textContent = session.summary.total
          ? `Immich: pronto · ${session.summary.total} vídeo(s)`
          : 'Immich: pronto';
      }
    }

    function appendLogs(entries) {
      if (!entries.length) return;
      for (const entry of entries) {
        if (!entry || entry.seq <= state.lastLogSeq) continue;
        state.lastLogSeq = entry.seq;
        state.logs.push(entry);
        const time = new Date(entry.at || Date.now()).toLocaleTimeString('pt-BR');
        const line = el('div', { class: 'av1-log-line', 'data-level': String(entry.level || 'info').toLowerCase() }, [
          el('span', { class: 'av1-log-time', text: time }),
          el('span', { class: 'av1-log-text', text: entry.text }),
        ]);
        logBox.append(line);
      }
      while (logBox.children.length > 600) logBox.firstElementChild.remove();
      logBox.scrollTop = logBox.scrollHeight;
    }

    function imSub(text, extraClass = '') {
      return el('span', { class: `av1-im-sub ${extraClass}`.trim(), text, title: text });
    }

    /** Link direto para o vídeo no Immich (visor de fotos/vídeos: /photos/<id>). */
    function assetWebUrl(id) {
      const base = String(state.session?.config?.serverUrl || '').replace(/\/+$/, '');
      if (!base || !id) return '';
      return `${base}/photos/${encodeURIComponent(id)}`;
    }

    function renderTable() {
      const data = state.assets;
      tableBody.textContent = '';
      if (!data || !data.assets.length) {
        tableBody.append(el('tr', {}, [
          el('td', { colspan: '7' }, [
            el('span', { class: 'av1-empty', text: data && data.total ? 'Nenhum vídeo com esse filtro.' : 'Nenhum vídeo listado ainda. Clique em "Listar vídeos do Immich".' }),
          ]),
        ]));
      }
      for (const task of data?.assets || []) {
        const status = el('div', { class: 'av1-im-status' }, [
          el('span', { class: `av1-badge av1-badge-${task.status}`, text: C.IMMICH_STATUS[task.status] || task.status }),
        ]);
        if (task.status === 'failed' && task.failedPhase) {
          status.append(imSub(`falhou em ${PHASE_LABEL[task.failedPhase] || task.failedPhase}`, 'av1-im-error'));
        }
        if (task.progress && ['analyzing', 'converting', 'replacing', 'verified'].includes(task.status)) {
          status.append(imSub(`${Math.round(task.progress.percent || 0)}% · ${task.progress.text || ''}`));
        }
        if (task.missing) status.append(imSub('não está mais no Immich'));
        if (task.reason) status.append(imSub(task.reason));
        if (task.error) status.append(imSub(task.error, 'av1-im-error'));

        const vmafText = `${task.vmaf !== null ? fmt.number(task.vmaf, 2) : '—'} / ${task.encoded?.vmaf !== undefined && task.encoded?.vmaf !== null ? fmt.number(task.encoded.vmaf, 2) : '—'}`;
        const vmafTargetNote = task.vmafTarget !== null && task.vmafTarget !== undefined
          ? `alvo ${fmt.number(task.vmafTarget, 1)}`
          : '';
        const vmafCell = el('td', {}, [
          el('div', { text: vmafText }),
          vmafTargetNote ? imSub(vmafTargetNote) : null,
        ]);
        const encodedText = task.encoded?.bytes ? fmt.bytes(task.encoded.bytes) : '—';
        let savingsText = '—';
        if (task.encoded?.bytes && task.size) {
          const saved = task.size - task.encoded.bytes;
          const pct = saved / task.size * 100;
          savingsText = `${fmt.bytes(saved)} (${signedPercent(pct)})`;
        }
        const href = assetWebUrl(task.id);
        const nameEl = href
          ? el('a', {
            class: 'av1-im-link', href, target: '_blank', rel: 'noopener noreferrer',
            title: `Abrir no Immich (${task.id})`, text: task.name || task.id,
          })
          : el('strong', { text: task.name || task.id, title: task.id });
        const nameCell = el('div', { class: 'av1-im-name' }, [
          nameEl,
          el('span', { text: [task.fileCreatedAt ? new Date(task.fileCreatedAt).toLocaleDateString('pt-BR') : '', task.backup?.path ? 'backup salvo' : ''].filter(Boolean).join(' · ') }),
        ]);

        tableBody.append(el('tr', { 'data-status': task.status, 'data-id': task.id }, [
          el('td', {}, [nameCell]),
          el('td', {}, [status]),
          el('td', { text: fmt.bytes(task.size) }),
          el('td', { text: task.crf !== null && task.crf !== undefined ? fmt.number(task.crf, 2) : '—' }),
          vmafCell,
          el('td', { text: encodedText }),
          el('td', { text: savingsText }),
        ]));
      }
      const filtered = data?.filtered ?? 0;
      const start = filtered ? state.page.offset + 1 : 0;
      const end = Math.min(filtered, state.page.offset + state.page.limit);
      pageInfo.textContent = `${start}–${end} de ${filtered}${data && data.total !== filtered ? ` (filtrado de ${data.total})` : ''}`;
      prevBtn.disabled = state.page.offset <= 0;
      nextBtn.disabled = state.page.offset + state.page.limit >= filtered;
    }

    /* -------------------------------------------------------- ciclo de vida */

    function startPolling() {
      if (state.timer || state.destroyed) return;
      state.timer = setInterval(() => { poll(); }, 1200);
    }

    function stopPolling() {
      clearInterval(state.timer);
      state.timer = null;
    }

    poll({ forceAssets: true }).finally(() => startPolling());

    return {
      onShow() {
        poll({ forceAssets: true });
        startPolling();
      },
      destroy() {
        state.destroyed = true;
        stopPolling();
        clearTimeout(state.searchTimer);
        ctx.setFooter(null);
      },
    };
  }

  global.Av1ImmichPanel = { create };
})(window);

/**
 * Codificador AV1 — núcleo puro (sem DOM, sem filesystem)
 *
 * Tudo o que é decisão — validar opções, montar os argumentos do ab-av1,
 * interpretar a saída, planejar a fila, calcular economia e gerar relatório —
 * vive aqui. É o mesmo código no painel, no servidor local (runner) e no CLI,
 * e é o que os testes exercitam.
 *
 * Exposto como globalThis.Av1Core e, no Node, também via module.exports.
 */
(function (root) {
  'use strict';

  const VERSION = '1.10.4';

  const VIDEO_EXTENSIONS = [
    '.mp4', '.mkv', '.avi', '.mov', '.webm', '.m4v', '.wmv',
    '.flv', '.mpg', '.mpeg', '.ts', '.m2ts', '.mts', '.vob', '.3gp', '.ogv',
  ];

  // Ordem de uso real: SVT-AV1 é o encoder que o ab-av1 assume.
  const ENCODERS = [
    { id: 'libsvtav1', label: 'SVT-AV1 (libsvtav1)', note: 'Padrão do ab-av1. Rápido e ótima qualidade por bitrate.' },
    { id: 'libaom-av1', label: 'aom (libaom-av1)', note: 'Mais lento, referência de qualidade AV1.' },
    { id: 'librav1e', label: 'rav1e (librav1e)', note: 'Encoder em Rust; bom equilíbrio, sem aceleração.' },
    { id: 'av1_nvenc', label: 'NVIDIA NVENC (av1_nvenc)', note: 'GPU NVIDIA. Muito rápido, mas VMAF-alvo pode não ser alcançado em bitrate baixo.' },
    { id: 'av1_qsv', label: 'Intel Quick Sync (av1_qsv)', note: 'GPU Intel. Muito rápido.' },
    { id: 'av1_vaapi', label: 'VAAPI (av1_vaapi)', note: 'Aceleração VAAPI (Linux/Mesa).' },
    { id: 'libx265', label: 'x265 (HEVC)', note: 'Não é AV1 — útil só para comparação de tamanho.' },
    { id: 'libx264', label: 'x264 (H.264)', note: 'Não é AV1 — útil só para comparação de tamanho.' },
    { id: 'libvpx-vp9', label: 'VP9 (libvpx-vp9)', note: 'Não é AV1 — útil só para comparação de tamanho.' },
  ];

  const CONTAINERS = [
    { id: 'mkv', label: 'MKV — todas as faixas' },
    { id: 'mp4', label: 'MP4 — compatível' },
    { id: 'webm', label: 'WebM — web' },
  ];

  const AUDIO_CODECS = [
    { id: 'copy', label: 'Copiar (sem reencodar)' },
    { id: 'libopus', label: 'Opus (reencodar)' },
    { id: 'aac', label: 'AAC (reencodar)' },
    { id: 'none', label: 'Descartar áudio' },
  ];

  const MODES = [
    { id: 'encode', label: 'Codificar', note: 'crf-search + encode: encontra o CRF e gera o arquivo.' },
    { id: 'analyze', label: 'Só analisar', note: 'crf-search apenas: CRF recomendado, VMAF e tamanho previsto, sem gerar arquivo.' },
  ];

  const DEFAULTS = {
    mode: 'encode',
    encoder: 'libsvtav1',
    // 8 é o preset padrão do SVT-AV1 no ab-av1: bom equilíbrio.
    preset: 8,
    minVmaf: 95,
    maxEncodedPercent: 80,
    minCrf: null,
    maxCrf: null,
    samples: null,
    sampleDuration: null,
    sampleEvery: null,
    pixFormat: null,
    keyint: null,
    scd: null,
    svt: [],
    enc: [],
    encInput: [],
    vfilter: '',
    referenceVfilter: '',
    thorough: false,
    crfIncrement: null,
    cache: true,
    verbose: 0,
    // saída
    outputSuffix: '_av1',
    container: 'mkv',
    organizeByCrf: false,
    audio: 'copy',
    downmix: false,
    videoOnly: false,
    overwrite: false,
    // copia tags, capítulos e datas do original para o arquivo gerado
    preserveMetadata: true,
    // fila
    recursive: true,
    skipExisting: true,
  };

  const STATUS = {
    pending: 'Na fila',
    queued: 'Na fila',
    running: 'Em execução',
    analyzing: 'Analisando',
    encoding: 'Codificando',
    paused: 'Pausado',
    done: 'Concluído',
    skipped: 'Pulado',
    failed: 'Falhou',
    cancelled: 'Cancelado',
    interrupted: 'Interrompido',
  };

  /* ==================================================================== */
  /* Utilidades numéricas e de texto                                      */
  /* ==================================================================== */

  function clamp(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  function toNumber(value, fallback = null) {
    if (value === null || value === undefined || value === '') return fallback;
    const n = Number(String(value).replace(',', '.'));
    return Number.isFinite(n) ? n : fallback;
  }

  /** 1234567 → "1,18 MiB" (base 1024, como o ab-av1 reporta). */
  function formatBytes(bytes, digits = 2) {
    if (bytes === null || bytes === undefined || bytes === '') return '—';
    const n = Number(bytes);
    if (!Number.isFinite(n)) return '—';
    if (n === 0) return '0 B';
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    const sign = n < 0 ? '-' : '';
    let value = Math.abs(n);
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit++;
    }
    const decimals = unit === 0 ? 0 : digits;
    return `${sign}${value.toFixed(decimals).replace('.', ',')} ${units[unit]}`;
  }

  /** "443.25 KiB" → 453888 bytes. Usado ao ler o tamanho previsto do ab-av1. */
  function parseSize(text) {
    const match = String(text ?? '').match(/([\d.]+)\s*([KMGT]?i?B)\b/i);
    if (!match) return null;
    const value = Number(match[1]);
    if (!Number.isFinite(value)) return null;
    const unit = match[2].toUpperCase();
    const powers = { B: 0, KB: 1, KIB: 1, MB: 2, MIB: 2, GB: 3, GIB: 3, TB: 4, TIB: 4 };
    const power = powers[unit] ?? 0;
    return Math.round(value * 1024 ** power);
  }

  /** 3725 → "1h 02m"; 95 → "1m 35s"; 8 → "8s"; 0,4 → "<1s". */
  function formatDuration(seconds) {
    const raw = Math.max(0, Number(seconds) || 0);
    const total = Math.round(raw);
    if (total === 0 && raw > 0) return '<1s';
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h) return `${h}h ${String(m).padStart(2, '0')}m`;
    if (m) return `${m}m ${String(s).padStart(2, '0')}s`;
    return `${s}s`;
  }

  function formatEta(seconds) {
    if (!Number.isFinite(seconds) || seconds <= 0) return '—';
    return `~${formatDuration(seconds)}`;
  }

  function formatPercent(value, digits = 1) {
    if (value === null || value === undefined || value === '') return '—';
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    return `${n.toFixed(digits).replace('.', ',')}%`;
  }

  function formatNumber(value, digits = 0) {
    if (value === null || value === undefined || value === '') return '—';
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    return n.toFixed(digits).replace('.', ',');
  }

  /** "00:01:23.45" → 83.45 */
  function parseClock(text) {
    const match = String(text ?? '').match(/(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/);
    if (!match) return null;
    return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  }

  /** "1 minute 30 seconds" / "4 hours" → segundos. */
  function parseEtaText(text) {
    const source = String(text ?? '').toLowerCase();
    let total = 0;
    let found = false;
    // Plural importa: "88 minutes" não casava com "minute" + \b (bug real na
    // primeira versão, que devolvia ETA vazio em encodes longos).
    const re = /(\d+(?:\.\d+)?)\s*(hours?|hrs?|minutes?|mins?|seconds?|secs?|h|m|s)\b/g;
    let match;
    while ((match = re.exec(source))) {
      const value = Number(match[1]);
      const unit = match[2];
      const factor = unit.startsWith('h') ? 3600 : unit.startsWith('m') ? 60 : 1;
      total += value * factor;
      found = true;
    }
    return found ? total : null;
  }

  function basename(p) {
    return String(p ?? '').split(/[\\/]/).filter(Boolean).pop() || '';
  }

  function dirname(p) {
    const parts = String(p ?? '').split(/[\\/]/);
    parts.pop();
    const joined = parts.join(p && p.includes('\\') ? '\\' : '/');
    return joined || '';
  }

  function extname(p) {
    const base = basename(p);
    const index = base.lastIndexOf('.');
    return index > 0 ? base.slice(index).toLowerCase() : '';
  }

  function stem(p) {
    const base = basename(p);
    const index = base.lastIndexOf('.');
    return index > 0 ? base.slice(0, index) : base;
  }

  function isVideoFile(name) {
    return VIDEO_EXTENSIONS.includes(extname(name));
  }

  function slugify(text) {
    return String(text ?? '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'job';
  }

  let idCounter = 0;
  function newId(prefix = 'job') {
    idCounter = (idCounter + 1) % 1000;
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    return `${prefix}-${stamp}-${String(idCounter).padStart(3, '0')}`;
  }

  function nowIso() {
    return new Date().toISOString();
  }

  /* ==================================================================== */
  /* Opções                                                               */
  /* ==================================================================== */

  /**
   * Normaliza qualquer entrada (formulário, JSON do CLI) para as opções
   * canônicas. Nada explode: valores fora da faixa são ajustados e o motivo
   * vem em `warnings`, para a interface mostrar antes de gastar CPU.
   */
  function sanitizeOptions(raw = {}) {
    const input = { ...DEFAULTS, ...(raw || {}) };
    const warnings = [];

    const mode = MODES.some((m) => m.id === input.mode) ? input.mode : DEFAULTS.mode;
    if (input.mode && input.mode !== mode) warnings.push(`modo "${input.mode}" desconhecido; usando ${mode}.`);

    let encoder = String(input.encoder || DEFAULTS.encoder);
    if (!ENCODERS.some((e) => e.id === encoder)) {
      warnings.push(`encoder "${encoder}" não está na lista; usando ${DEFAULTS.encoder}.`);
      encoder = DEFAULTS.encoder;
    }

    // preset aceita número (0-13) ou palavra, que o ab-av1 repassa ao encoder.
    let preset = input.preset;
    const presetNumber = Number(preset);
    if (Number.isFinite(presetNumber)) {
      const clamped = clamp(presetNumber, 0, 13, DEFAULTS.preset);
      if (clamped !== presetNumber) warnings.push(`preset ${presetNumber} fora de 0–13; usando ${clamped}.`);
      preset = Math.round(clamped);
    } else if (typeof preset === 'string' && preset.trim()) {
      preset = preset.trim().toLowerCase();
      if (!['fastest', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow'].includes(preset)) {
        warnings.push(`preset "${preset}" não é palavra conhecida; o ab-av1 decide.`);
      }
    } else {
      preset = DEFAULTS.preset;
    }

    const minVmaf = clamp(input.minVmaf, 50, 100, DEFAULTS.minVmaf);
    if (minVmaf !== toNumber(input.minVmaf, NaN)) warnings.push(`VMAF mínimo ajustado para ${minVmaf}.`);

    // Abaixo de 1% nenhum encode faz sentido; acima de 400% é só teste.
    const maxEncodedPercent = clamp(input.maxEncodedPercent, 1, 400, DEFAULTS.maxEncodedPercent);
    const maxEncodedRaw = Number(input.maxEncodedPercent);
    if (Number.isFinite(maxEncodedRaw) && maxEncodedRaw !== maxEncodedPercent) {
      warnings.push(`tamanho máximo ${maxEncodedRaw}% fora de 1–400%; usando ${maxEncodedPercent}%.`);
    }

    const minCrf = toNumber(input.minCrf, null);
    const maxCrf = toNumber(input.maxCrf, null);
    const crfRange = { minCrf, maxCrf };
    if (minCrf !== null && maxCrf !== null && minCrf >= maxCrf) {
      warnings.push('CRF mínimo maior ou igual ao máximo; o intervalo será ignorado.');
      crfRange.minCrf = null;
      crfRange.maxCrf = null;
    }

    const samples = toNumber(input.samples, null);
    const sampleDuration = normalizeDuration(input.sampleDuration);
    const sampleEvery = normalizeDuration(input.sampleEvery);

    const container = CONTAINERS.some((c) => c.id === input.container) ? input.container : DEFAULTS.container;
    if (input.container && input.container !== container) {
      warnings.push(`contêiner "${input.container}" desconhecido; usando ${container}.`);
    }
    const audio = AUDIO_CODECS.some((a) => a.id === input.audio) ? input.audio : DEFAULTS.audio;
    if (input.audio && input.audio !== audio) {
      warnings.push(`áudio "${input.audio}" desconhecido; usando ${audio}.`);
    }

    let suffix = String(input.outputSuffix ?? DEFAULTS.outputSuffix);
    // O sufixo entra no nome do arquivo: nada de separador de caminho nem
    // caractere proibido no Windows.
    if (/[<>:"/\\|?*\u0000-\u001f]/.test(suffix)) {
      warnings.push('sufixo continha caractere inválido para nome de arquivo; removido.');
      suffix = suffix.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '');
    }
    suffix = suffix.slice(0, 40);

    const options = {
      mode,
      encoder,
      preset,
      minVmaf: Math.round(minVmaf * 100) / 100,
      maxEncodedPercent: Math.round(maxEncodedPercent * 100) / 100,
      minCrf: crfRange.minCrf,
      maxCrf: crfRange.maxCrf,
      samples: samples === null ? null : clamp(Math.round(samples), 1, 50, null),
      sampleDuration,
      sampleEvery,
      pixFormat: ['yuv420p', 'yuv420p10le', 'yuv422p10le', 'yuv444p10le'].includes(input.pixFormat)
        ? input.pixFormat
        : null,
      keyint: input.keyint === '' || input.keyint === null || input.keyint === undefined ? null : String(input.keyint),
      scd: typeof input.scd === 'boolean' ? input.scd : null,
      svt: normalizeArgs(input.svt),
      enc: normalizeArgs(input.enc),
      encInput: normalizeArgs(input.encInput),
      vfilter: String(input.vfilter || '').trim(),
      referenceVfilter: String(input.referenceVfilter || '').trim(),
      thorough: Boolean(input.thorough),
      crfIncrement: toNumber(input.crfIncrement, null),
      cache: input.cache !== false,
      verbose: clamp(input.verbose, 0, 2, 0),
      outputSuffix: suffix,
      container,
      organizeByCrf: Boolean(input.organizeByCrf),
      audio,
      downmix: Boolean(input.downmix),
      videoOnly: Boolean(input.videoOnly),
      overwrite: Boolean(input.overwrite),
      preserveMetadata: input.preserveMetadata !== false,
      recursive: input.recursive !== false,
      skipExisting: input.skipExisting !== false,
    };

    // Cache do ab-av1 e `organizeByCrf` mudam arquivos no disco: avisa.
    if (options.organizeByCrf) {
      warnings.push('Organizar por CRF move os arquivos originais de pasta.');
    }

    return { options, warnings };
  }

  function normalizeDuration(value) {
    if (value === null || value === undefined || value === '') return null;
    const text = String(value).trim().toLowerCase();
    if (/^\d+(?:\.\d+)?(?:ms|s|m|h)?$/.test(text)) return text;
    if (/^\d+:\d{1,2}(?::\d{1,2})?$/.test(text)) return text;
    return null;
  }

  /** Aceita array, string com vírgulas ou repetições do formulário. */
  function normalizeArgs(value) {
    if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
    if (typeof value === 'string') {
      return value
        .split(/[,\n]/)
        .flatMap((part) => part.trim().split(/\s+(?=[a-z0-9-]+=)/i))
        .map((part) => part.trim())
        .filter(Boolean);
    }
    return [];
  }

  function presetLabel(preset) {
    const n = Number(preset);
    if (!Number.isFinite(n)) return String(preset);
    if (n <= 2) return 'Mais lento · menor tamanho';
    if (n <= 5) return 'Lento · alta qualidade';
    if (n <= 8) return 'Equilibrado';
    if (n <= 11) return 'Rápido';
    return 'Muito rápido · maior tamanho';
  }

  /* ==================================================================== */
  /* Nomes e caminhos de saída                                            */
  /* ==================================================================== */

  /**
   * Nome do arquivo de saída. Quando `crf` é informado (organizar por CRF),
   * inclui a pasta CRF_xx no caminho final — o chamador decide a base.
   */
  function outputName(inputPath, options, crf = null) {
    const opts = options || DEFAULTS;
    const suffix = opts.outputSuffix ?? '';
    const container = opts.container || 'mkv';
    return `${stem(inputPath)}${suffix}.${container}`;
  }

  /**
   * Junta pasta + nome respeitando o separador da plataforma. O núcleo roda
   * no navegador e no Node (Windows/Linux), então não pode assumir "\\" —
   * foi o que a CI pegou: no Linux virava um nome de arquivo com barra
   * invertida e o "pular existente" nunca funcionava.
   */
  function joinPath(dir, name) {
    const base = String(dir).replace(/[\\/]+$/, '');
    if (!base) return name;
    const sep = /^[A-Za-z]:/.test(base) || base.includes('\\') ? '\\' : '/';
    return `${base}${sep}${name}`;
  }

  /**
   * Caminho completo de saída. `outputDir` é a pasta escolhida; quando vazia,
   * o arquivo fica ao lado do original (comportamento do ab-av1).
   */
  function outputPathFor(inputPath, outputDir, options, crf = null) {
    const name = outputName(inputPath, options, crf);
    const dir = outputDir
      ? String(outputDir).replace(/[\\/]+$/, '')
      : dirname(inputPath);
    if (options && options.organizeByCrf && crf !== null && crf !== undefined) {
      const bucket = `CRF_${Math.round(Number(crf))}`;
      return joinPath(joinPath(dir, bucket), name);
    }
    return joinPath(dir, name);
  }

  /* ==================================================================== */
  /* Metadados: do arquivo original para o processado                     */
  /* ==================================================================== */

  // O contêiner e o encoder do arquivo novo são outros: chaves que descrevem
  // os antigos não são copiadas (o ffmpeg grava as do arquivo novo).
  const METADATA_SKIP_GLOBAL = ['encoder', 'major_brand', 'minor_version', 'compatible_brands'];
  // Estatísticas que o MKV antigo carrega por faixa (duração, bps, nº de
  // quadros/bytes) valem para o arquivo antigo, não para o novo.
  const METADATA_SKIP_STREAM = ['encoder', 'duration'];

  function isMovFamily(container) {
    const text = String(container || '').toLowerCase();
    const ext = text.startsWith('.') ? text : `.${text}`;
    return ['.mp4', '.m4v', '.mov', '.3gp', '.3g2'].includes(ext);
  }

  function skipMetadataKey(key, { stream = false } = {}) {
    const lower = String(key || '').toLowerCase();
    if (METADATA_SKIP_GLOBAL.includes(lower)) return true;
    if (!stream) return false;
    return METADATA_SKIP_STREAM.includes(lower)
      || /^bps($|-)/.test(lower)
      || /^number_of_(frames|bytes)($|-)/.test(lower)
      || lower.startsWith('_statistics');
  }

  /**
   * Tags de um arquivo (ffprobe -show_format / -show_streams) que fazem sentido
   * no arquivo processado. O resto é copiado como está: creation_time,
   * com.apple.quicktime.*, GPS, título, comentário, idioma…
   */
  function copyableMetadataTags(tags, { stream = false } = {}) {
    const result = {};
    if (!tags || typeof tags !== 'object') return result;
    for (const [key, value] of Object.entries(tags)) {
      if (value === null || value === undefined) continue;
      const text = String(value);
      if (!text) continue;
      if (skipMetadataKey(key, { stream })) continue;
      result[key] = text;
    }
    return result;
  }

  /**
   * Planeja a cópia de metadados do original para o resultado, a partir das
   * saídas do ffprobe (`-show_format -show_streams -show_chapters`).
   * Devolve `null` quando não há nada para aplicar (não vale a pena remuxar).
   *
   * `args` é o trecho final do ffmpeg de remuxagem (`-c copy`, com o original
   * como input 1): tags globais e capítulos do original via `-map_metadata 1`
   * / `-map_chapters 1` (as tags dos capítulos só sobrevivem por esse caminho),
   * remoção das chaves técnicas do contêiner antigo e tags das faixas
   * (vídeo 0 → vídeo 0, áudio 0 → áudio 0, …). Para MP4/MOV,
   * `use_metadata_tags` é obrigatório para que chaves como
   * com.apple.quicktime.* sobrevivam.
   */
  function metadataPlan(sourceProbe, targetProbe, { container = '' } = {}) {
    const rawGlobal = sourceProbe?.format?.tags || {};
    const globalTags = copyableMetadataTags(rawGlobal);
    const removeKeys = Object.keys(rawGlobal).filter((key) => skipMetadataKey(key));
    const chapters = Array.isArray(sourceProbe?.chapters) ? sourceProbe.chapters.length : 0;
    const sourceStreams = Array.isArray(sourceProbe?.streams) ? sourceProbe.streams : [];
    const targetStreams = Array.isArray(targetProbe?.streams) ? targetProbe.streams : [];

    const seen = new Map();
    const streamTags = [];
    for (const stream of targetStreams) {
      const type = stream?.codec_type;
      if (!['video', 'audio', 'subtitle'].includes(type)) continue;
      const ordinal = seen.get(type) || 0;
      seen.set(type, ordinal + 1);
      const original = sourceStreams.filter((s) => s?.codec_type === type)[ordinal];
      if (!original) continue;
      const tags = copyableMetadataTags(original.tags, { stream: true });
      if (!Object.keys(tags).length) continue;
      streamTags.push({ index: Number(stream.index), tags });
    }

    const globalCount = Object.keys(globalTags).length;
    if (!globalCount && !chapters && !streamTags.length) return null;

    const args = ['-map_metadata', '1'];
    if (chapters) args.push('-map_chapters', '1');
    for (const key of removeKeys) args.push('-metadata', `${key}=`);
    for (const { index, tags } of streamTags) {
      for (const [key, value] of Object.entries(tags)) args.push(`-metadata:s:${index}`, `${key}=${value}`);
    }
    if (isMovFamily(container)) args.push('-movflags', '+use_metadata_tags');

    const streamTagCount = streamTags.reduce((total, item) => total + Object.keys(item.tags).length, 0);
    return {
      args,
      globalTags,
      removedTags: removeKeys,
      streamTags,
      chapters,
      tags: globalCount,
      streamTagCount,
    };
  }

  /** Texto curto do que foi aplicado, para o log e o CLI. */
  function describeMetadata(result = {}) {
    const parts = [];
    if (result.tags) parts.push(`${result.tags} tag(s)`);
    if (result.streamTags) parts.push(`${result.streamTags} tag(s) de faixa`);
    if (result.chapters) parts.push(`${result.chapters} capítulo(s)`);
    if (result.timestamps) parts.push('datas do arquivo');
    return parts.join(', ');
  }

  /**
   * Compara dois valores de metadados. Datas equivalentes ("…10Z" vs
   * "…10.000000Z") valem igual; o resto precisa ser idêntico.
   */
  function metadataValuesEqual(key, expected, actual) {
    if (String(expected) === String(actual)) return true;
    if (/time|date/i.test(String(key))) {
      const a = Date.parse(String(expected));
      const b = Date.parse(String(actual));
      if (Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1000) return true;
    }
    return false;
  }

  /** Mapa de tags com chave em minúsculas (MP4/MKV mudam a caixa das chaves). */
  function lowerTagMap(tags) {
    const map = new Map();
    if (!tags || typeof tags !== 'object') return map;
    for (const [key, value] of Object.entries(tags)) {
      if (value === null || value === undefined) continue;
      map.set(String(key).toLowerCase(), value);
    }
    return map;
  }

  /**
   * Confere se o arquivo processado herdou do original as tags úteis (globais
   * e de faixa) e os capítulos. Usado na verificação pós-conversão do Immich:
   * se faltar alguma coisa, o arquivo não é aprovado para substituição.
   */
  function verifyMetadataPreserved(sourceProbe, targetProbe) {
    const result = {
      ok: true,
      missingGlobal: [],
      mismatchedGlobal: [],
      missingStream: [],
      mismatchedStream: [],
      chapters: { expected: 0, actual: 0, ok: true, mismatch: null },
    };

    const srcGlobal = copyableMetadataTags(sourceProbe?.format?.tags);
    const tgtGlobal = lowerTagMap(targetProbe?.format?.tags);
    for (const [key, value] of Object.entries(srcGlobal)) {
      const actual = tgtGlobal.get(key.toLowerCase());
      if (actual === undefined) result.missingGlobal.push(key);
      else if (!metadataValuesEqual(key, value, actual)) {
        result.mismatchedGlobal.push({ key, expected: value, actual });
      }
    }

    const srcChapters = Array.isArray(sourceProbe?.chapters) ? sourceProbe.chapters : [];
    const tgtChapters = Array.isArray(targetProbe?.chapters) ? targetProbe.chapters : [];
    result.chapters.expected = srcChapters.length;
    result.chapters.actual = tgtChapters.length;
    if (tgtChapters.length < srcChapters.length) result.chapters.ok = false;
    if (result.chapters.ok) {
      for (let i = 0; i < srcChapters.length; i++) {
        const expected = copyableMetadataTags(srcChapters[i]?.tags);
        const actualMap = lowerTagMap(tgtChapters[i]?.tags);
        for (const [key, value] of Object.entries(expected)) {
          const actual = actualMap.get(key.toLowerCase());
          if (actual === undefined || !metadataValuesEqual(key, value, actual)) {
            result.chapters.ok = false;
            result.chapters.mismatch = { index: i, key, expected: value, actual: actual ?? null };
            break;
          }
        }
        if (!result.chapters.ok) break;
      }
    }

    const srcStreams = Array.isArray(sourceProbe?.streams) ? sourceProbe.streams : [];
    const tgtStreams = Array.isArray(targetProbe?.streams) ? targetProbe.streams : [];
    const seen = new Map();
    for (const stream of tgtStreams) {
      const type = stream?.codec_type;
      if (!['video', 'audio', 'subtitle'].includes(type)) continue;
      const ordinal = seen.get(type) || 0;
      seen.set(type, ordinal + 1);
      const original = srcStreams.filter((s) => s?.codec_type === type)[ordinal];
      if (!original) continue;
      const expected = copyableMetadataTags(original.tags, { stream: true });
      const actualMap = lowerTagMap(stream.tags);
      for (const [key, value] of Object.entries(expected)) {
        const actual = actualMap.get(key.toLowerCase());
        if (actual === undefined) result.missingStream.push({ stream: type, ordinal, key });
        else if (!metadataValuesEqual(key, value, actual)) {
          result.mismatchedStream.push({ stream: type, ordinal, key, expected: value, actual });
        }
      }
    }

    result.ok = !result.missingGlobal.length
      && !result.mismatchedGlobal.length
      && !result.missingStream.length
      && !result.mismatchedStream.length
      && result.chapters.ok;
    return result;
  }

  /* ==================================================================== */
  /* Immich: alvo do contêiner, resumo e relatório                        */
  /* ==================================================================== */

  const IMMICH_STATUS = {
    pending: 'Pendente',
    analyzing: 'Analisando',
    analyzed: 'Analisada',
    converting: 'Convertendo',
    verified: 'Verificada',
    replacing: 'Substituindo',
    replaced: 'Substituída',
    'no-gain': 'Sem ganho',
    skipped: 'Pulada',
    failed: 'Falhou',
  };

  /**
   * Contêiner de saída para um vídeo do Immich. Em "auto" mantém a família do
   * original: MP4/MOV viram MP4 (AV1 + áudio copiado); WebM vira WebM; o resto
   * vira MKV, que aceita qualquer faixa copiada. Legendas que o MP4 não aceita
   * (srt, ass) fazem o arquivo ir para MKV.
   */
  function immichTargetContainer({ originalName = '', preferred = 'auto', probe = null } = {}) {
    const choice = ['auto', 'mp4', 'mkv', 'webm'].includes(preferred) ? preferred : 'auto';
    if (choice !== 'auto') return choice;
    const ext = extname(originalName);
    const streams = Array.isArray(probe?.streams) ? probe.streams : [];
    const codecsOf = (type) => streams
      .filter((s) => s?.codec_type === type)
      .map((s) => String(s.codec_name || '').toLowerCase());
    const audio = codecsOf('audio');
    const subtitles = codecsOf('subtitle');
    const others = streams.filter((s) => s?.codec_type && !['video', 'audio', 'subtitle'].includes(s.codec_type));
    // WebM só aceita Opus/Vorbis no áudio e WebVTT na legenda; qualquer outra
    // faixa impede copiar sem reencodar (e o pipeline não reencoda áudio/legenda).
    if (ext === '.webm') {
      const okAudio = audio.every((c) => ['opus', 'vorbis'].includes(c));
      const okSubs = subtitles.every((c) => c === 'webvtt');
      return okAudio && okSubs && !others.length ? 'webm' : 'mkv';
    }
    // MP4 aceita só alguns codecs de áudio e legendas de texto; se houver
    // qualquer faixa fora disso, o arquivo vai para MKV (que aceita cópia de tudo).
    const mp4Audio = ['aac', 'mp3', 'mp2', 'ac3', 'eac3', 'opus', 'alac', 'flac'];
    const mp4Subtitles = subtitles.every((c) => ['mov_text', 'tx3g'].includes(c));
    const movFamily = ['.mp4', '.mov', '.m4v', '.3gp', '.3g2'].includes(ext);
    return movFamily && mp4Subtitles && audio.every((c) => mp4Audio.includes(c)) && !others.length ? 'mp4' : 'mkv';
  }

  /**
   * Duração do Immich em milissegundos. O v4 manda inteiro (ms); o v2 manda
   * texto de relógio ("0:00:03.000"). Devolve null quando não entende.
   */
  function parseImmichDuration(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    const text = String(value).trim();
    if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text);
    let match = text.match(/^(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/);
    if (match) return Math.round((Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3])) * 1000);
    match = text.match(/^(\d+):(\d{1,2}(?:\.\d+)?)$/);
    if (match) return Math.round((Number(match[1]) * 60 + Number(match[2])) * 1000);
    return null;
  }

  /**
   * Motivos de "Sem ganho" agrupados por tipo, para decidir o que ajustar:
   * amostras (estimativa da análise) ou VMAF alvo (qualidade/ganho real).
   */
  const IMMICH_NO_GAIN_KINDS = [
    {
      key: 'no-crf',
      label: 'Não há CRF que atinja o VMAF alvo',
      advice: 'vmaf',
      hint: 'O CRF que atinge o VMAF alvo não ficou menor que o original. Baixe o VMAF alvo em "Reanalisar sem ganho"; mais amostras não resolvem.',
    },
    {
      key: 'predicted-bigger',
      label: 'Previsão maior que o original',
      advice: 'vmaf',
      hint: 'A estimativa no VMAF alvo ficou igual ou maior que o original. Baixe o VMAF alvo; mais amostras só confirmam.',
    },
    {
      key: 'predicted-savings',
      label: 'Economia prevista abaixo do mínimo',
      advice: 'amostras',
      hint: 'A estimativa das amostras ficou perto do mínimo. Teste mais amostras (ou amostra mais longa) para confirmar; se a economia for mesmo pequena, baixe o VMAF alvo ou o mínimo.',
    },
    {
      key: 'converted-bigger',
      label: 'Arquivo convertido não ficou menor',
      advice: 'vmaf',
      hint: 'O arquivo real não ficou menor que o original. Não é ruído de amostras: baixe o VMAF alvo.',
    },
    {
      key: 'converted-savings',
      label: 'Economia real abaixo do mínimo',
      advice: 'vmaf',
      hint: 'A economia medida no arquivo final ficou abaixo do mínimo. Baixe o VMAF alvo (ou o mínimo); amostras não mudam o arquivo real.',
    },
    {
      key: 'other',
      label: 'Outro motivo',
      advice: 'revisar',
      hint: 'Motivo não reconhecido (sessão antiga ou texto diferente). Veja o motivo de cada vídeo na tabela.',
    },
  ];

  /** Tipo do motivo de "Sem ganho" pelo texto gravado em `task.reason`. */
  function immichNoGainKind(reason) {
    const text = String(reason || '').trim();
    if (!text) return 'other';
    if (/^Não há CRF que atinja VMAF/i.test(text)) return 'no-crf';
    if (/^A previsão\b.*não é menor que o original/i.test(text)) return 'predicted-bigger';
    if (/^Economia prevista de\b.*abaixo do mínimo/i.test(text)) return 'predicted-savings';
    if (/^O arquivo convertido\b.*não ficou menor que o original/i.test(text)) return 'converted-bigger';
    if (/^Economia de\b.*abaixo do mínimo/i.test(text)) return 'converted-savings';
    return 'other';
  }

  /** Resumo do acervo e da economia (prevista e já confirmada pela verificação). */
  function immichSummary(assets = []) {
    const counts = {
      pending: 0, analyzing: 0, analyzed: 0, converting: 0, verified: 0,
      replacing: 0, replaced: 0, 'no-gain': 0, skipped: 0, failed: 0,
    };
    const stats = {
      total: assets.length,
      totalBytes: 0,
      counts,
      noGainReasons: [],
      analyzedCount: 0,
      convertedCount: 0,
      replacedCount: 0,
      predictedInputBytes: 0,
      predictedOutputBytes: 0,
      predictedSavedBytes: 0,
      predictedSavedPercent: null,
      confirmedInputBytes: 0,
      confirmedOutputBytes: 0,
      confirmedSavedBytes: 0,
      confirmedSavedPercent: null,
      replacedSavedBytes: 0,
      avgVmaf: null,
      avgCrf: null,
    };
    let vmafSum = 0;
    let vmafCount = 0;
    let crfSum = 0;
    let crfCount = 0;

    for (const task of assets) {
      const size = Number(task.size) || 0;
      stats.totalBytes += size;
      const status = task.status || 'pending';
      if (counts[status] === undefined) counts.pending++;
      else counts[status]++;

      if (task.crf !== null && task.crf !== undefined) {
        stats.analyzedCount++;
        crfSum += Number(task.crf);
        crfCount++;
      }
      const vmaf = task.encoded?.vmaf ?? task.vmaf;
      if (vmaf !== null && vmaf !== undefined) {
        vmafSum += Number(vmaf);
        vmafCount++;
      }

      // Entram na economia prevista os arquivos que vão (ou já) virar AV1.
      if (['analyzed', 'converting', 'verified', 'replacing', 'replaced'].includes(status) && size) {
        const output = Number(task.encoded?.bytes) || Number(task.estimatedBytes) || null;
        if (output) {
          stats.predictedInputBytes += size;
          stats.predictedOutputBytes += output;
          if (output < size) stats.predictedSavedBytes += size - output;
        }
      }

      if (['verified', 'replacing', 'replaced'].includes(status) && task.encoded?.bytes && size) {
        const bytes = Number(task.encoded.bytes);
        stats.convertedCount++;
        stats.confirmedInputBytes += size;
        stats.confirmedOutputBytes += bytes;
        if (bytes < size) stats.confirmedSavedBytes += size - bytes;
      }

      if (status === 'replaced' && task.encoded?.bytes && size) {
        const bytes = Number(task.encoded.bytes);
        stats.replacedCount++;
        if (bytes < size) stats.replacedSavedBytes += size - bytes;
      }
    }

    stats.predictedSavedPercent = stats.totalBytes ? (stats.predictedSavedBytes / stats.totalBytes) * 100 : null;
    stats.confirmedSavedPercent = stats.totalBytes ? (stats.confirmedSavedBytes / stats.totalBytes) * 100 : null;
    stats.avgVmaf = vmafCount ? vmafSum / vmafCount : null;
    stats.avgCrf = crfCount ? crfSum / crfCount : null;

    const byKind = new Map();
    for (const task of assets) {
      if (!task || task.status !== 'no-gain') continue;
      const kind = immichNoGainKind(task.reason);
      byKind.set(kind, (byKind.get(kind) || 0) + 1);
    }
    stats.noGainReasons = IMMICH_NO_GAIN_KINDS
      .filter((kind) => byKind.has(kind.key))
      .map((kind) => ({
        key: kind.key,
        label: kind.label,
        advice: kind.advice,
        hint: kind.hint,
        count: byKind.get(kind.key),
      }))
      .sort((a, b) => b.count - a.count);
    return stats;
  }

  const IMMICH_REPORT_COLUMNS = [
    { key: 'id', label: 'ID_Immich' },
    { key: 'name', label: 'Arquivo' },
    { key: 'status', label: 'Status' },
    { key: 'date', label: 'Data' },
    { key: 'durationSeconds', label: 'Duracao_s' },
    { key: 'sizeBytes', label: 'Tamanho_bytes' },
    { key: 'codecSource', label: 'Codec_original' },
    { key: 'crf', label: 'CRF' },
    { key: 'vmafAnalysis', label: 'VMAF_analise' },
    { key: 'vmafVerified', label: 'VMAF_conferido' },
    { key: 'predictedBytes', label: 'Previsto_bytes' },
    { key: 'predictedPercent', label: 'Previsto_%' },
    { key: 'encodedBytes', label: 'Convertido_bytes' },
    { key: 'savedBytes', label: 'Economia_bytes' },
    { key: 'savedPercent', label: 'Economia_%' },
    { key: 'container', label: 'Conteiner' },
    { key: 'verification', label: 'Verificacao' },
    { key: 'backupPath', label: 'Backup' },
    { key: 'replaceStrategy', label: 'Estrategia' },
    { key: 'newAssetId', label: 'Novo_item' },
    { key: 'reason', label: 'Motivo' },
    { key: 'error', label: 'Erro' },
  ];

  function fixed(value, digits = 2) {
    if (value === null || value === undefined || value === '') return '';
    const n = Number(value);
    return Number.isFinite(n) ? n.toFixed(digits).replace('.', ',') : '';
  }

  function immichReportRows(assets = []) {
    return assets.map((task) => {
      const size = task.size ?? '';
      const encoded = task.encoded?.bytes ?? '';
      const savedBytes = task.encoded?.bytes && task.size ? task.size - task.encoded.bytes : '';
      const savedPercent = task.encoded?.bytes && task.size ? (1 - task.encoded.bytes / task.size) * 100 : '';
      const predictedPercent = task.estimatedBytes && task.size ? (1 - task.estimatedBytes / task.size) * 100 : '';
      const duration = task.source?.duration ?? (task.durationMs ? task.durationMs / 1000 : '');
      return {
        id: task.id,
        name: task.name || '',
        status: IMMICH_STATUS[task.status] || task.status || '',
        date: task.fileCreatedAt || '',
        durationSeconds: duration === '' ? '' : fixed(duration, 2),
        sizeBytes: size,
        codecSource: task.source?.codec || '',
        crf: task.crf === null || task.crf === undefined ? '' : fixed(task.crf, 2),
        vmafAnalysis: task.vmaf === null || task.vmaf === undefined ? '' : fixed(task.vmaf, 2),
        vmafVerified: task.encoded?.vmaf === null || task.encoded?.vmaf === undefined ? '' : fixed(task.encoded.vmaf, 2),
        predictedBytes: task.estimatedBytes ?? '',
        predictedPercent: fixed(predictedPercent, 1),
        encodedBytes: encoded,
        savedBytes,
        savedPercent: fixed(savedPercent, 1),
        container: task.encoded?.container || '',
        verification: task.encoded ? (task.encoded.verification?.ok ? 'ok' : 'falhou') : '',
        backupPath: task.backup?.path || '',
        replaceStrategy: task.replace?.strategy || '',
        newAssetId: task.replace?.newAssetId || '',
        reason: task.reason || '',
        error: task.error || '',
      };
    });
  }

  function immichCsv(rows = []) {
    const header = IMMICH_REPORT_COLUMNS.map((c) => c.label).join(';');
    const lines = rows.map((row) => IMMICH_REPORT_COLUMNS.map((c) => csvEscape(row[c.key])).join(';'));
    return [header, ...lines].join('\r\n');
  }

  /* ==================================================================== */
  /* Comandos do ab-av1                                                   */
  /* ==================================================================== */

  function buildArgs({ mode = 'encode', input, output, options } = {}) {
    const opts = options || DEFAULTS;
    const command = mode === 'analyze' ? 'crf-search' : 'auto-encode';
    const args = [command, '-i', String(input)];

    if (opts.encoder && opts.encoder !== 'libsvtav1') args.push('--encoder', opts.encoder);
    if (opts.preset !== null && opts.preset !== undefined && opts.preset !== '') {
      args.push('--preset', String(opts.preset));
    }
    args.push('--min-vmaf', String(opts.minVmaf));
    args.push('--max-encoded-percent', String(opts.maxEncodedPercent));

    if (opts.minCrf !== null && opts.minCrf !== undefined) args.push('--min-crf', String(opts.minCrf));
    if (opts.maxCrf !== null && opts.maxCrf !== undefined) args.push('--max-crf', String(opts.maxCrf));
    if (opts.samples !== null && opts.samples !== undefined) args.push('--samples', String(opts.samples));
    if (opts.sampleDuration) args.push('--sample-duration', opts.sampleDuration);
    if (opts.sampleEvery) args.push('--sample-every', opts.sampleEvery);
    if (opts.pixFormat) args.push('--pix-format', opts.pixFormat);
    if (opts.keyint) args.push('--keyint', String(opts.keyint));
    if (opts.scd !== null) args.push('--scd', String(opts.scd));
    if (opts.thorough) args.push('--thorough');
    if (opts.crfIncrement !== null && opts.crfIncrement !== undefined) {
      args.push('--crf-increment', String(opts.crfIncrement));
    }
    if (opts.vfilter) args.push('--vfilter', opts.vfilter);
    if (opts.referenceVfilter) args.push('--reference-vfilter', opts.referenceVfilter);
    for (const arg of opts.svt || []) args.push('--svt', arg);
    for (const arg of opts.enc || []) args.push('--enc', arg);
    for (const arg of opts.encInput || []) args.push('--enc-input', arg);
    if (opts.cache === false) args.push('--cache', 'false');
    for (let i = 0; i < (opts.verbose || 0); i++) args.push('-v');

    if (mode !== 'analyze') {
      if (output) args.push('-o', String(output));
      // "Descartar áudio" = --video-only: o ab-av1 não tem um "acodec none"
      // documentado, e --video-only é o jeito suportado de largar as outras
      // faixas (áudio/legendas).
      if (opts.audio && opts.audio !== 'copy' && opts.audio !== 'none') args.push('--acodec', opts.audio);
      if (opts.downmix) args.push('--downmix-to-stereo');
      if (opts.videoOnly || opts.audio === 'none') args.push('--video-only');
    }

    return args;
  }

  /** Aspas só quando necessário, para copiar/colar no terminal. */
  function quoteArg(arg) {
    const text = String(arg);
    if (/^[\w@%+=:,./\\-]+$/.test(text) && !text.includes(' ')) return text;
    return `"${text.replace(/"/g, '\\"')}"`;
  }

  function displayCommand(args, binary = 'ab-av1') {
    return [binary, ...args.map(quoteArg)].join(' ');
  }

  function buildCommand({ mode, input, output, options, binary = 'ab-av1' } = {}) {
    const args = buildArgs({ mode, input, output, options });
    return { args, display: displayCommand(args, binary) };
  }

  /* ==================================================================== */
  /* Leitura da saída do ab-av1                                           */
  /* ==================================================================== */

  const LOG_PREFIX = /^\[[^\]\s]+\s+(TRACE|DEBUG|INFO|WARN|ERROR)\s+([^\]]+)\]\s*/;

  /**
   * Converte uma linha (stdout/stderr do ab-av1 ou do ffmpeg) em um evento
   * tipado. Nunca lança: linha desconhecida vira `{ type: 'log' }`.
   *
   * Formatos reais cobertos (ab-av1 0.9–0.11):
   *   sample 3/11 crf 37.5 VMAF 94.30 (32%) (cache)
   *   crf 37.5 VMAF 93.02 predicted video stream size 859.39 MiB (32%) taking 88 minutes
   *   crf 31.75 successful
   *   93%, 28 fps, eta 1 second
   *   encoding out1.mkv
   *   Encoded 502.78 KiB (45%)
   *   frame=  123 fps=24 time=00:00:05.12 bitrate=... speed=1.2x
   */
  function parseLine(rawLine) {
    const original = String(rawLine ?? '').replace(/\r+$/, '');
    const text = original.replace(/\u001b\[[0-9;]*m/g, '').trim();
    if (!text) return { type: 'empty', text: '' };

    let level = 'INFO';
    let module = '';
    let message = text;
    const prefix = text.match(LOG_PREFIX);
    if (prefix) {
      level = prefix[1];
      module = prefix[2].trim();
      message = text.slice(prefix[0].length).trim();
    }

    // ffmpeg: linha de progresso
    const ffmpeg = message.match(/frame=\s*(\d+).*?fps=\s*([\d.]+).*?time=\s*(\d+:\d{2}:\d{2}(?:\.\d+)?)/i);
    if (ffmpeg) {
      return {
        type: 'ffmpeg',
        level,
        module,
        frame: Number(ffmpeg[1]),
        fps: Number(ffmpeg[2]),
        seconds: parseClock(ffmpeg[3]),
        text: message,
        raw: original,
      };
    }

    // amostra: com ou sem resultado de VMAF. "encoding sample …" é o início
    // da amostra, não o início do encode final.
    let match = message.match(/^(?:encoding\s+)?sample\s+(\d+)\/(\d+)\s+crf\s+([\d.]+)(?:\s+VMAF\s+([\d.]+)\s+\(([\d.]+)%\))?(?:\s+\(cache\))?$/);
    if (match) {
      return {
        type: match[4] ? 'sample-result' : 'sample-start',
        level,
        module,
        index: Number(match[1]),
        total: Number(match[2]),
        crf: Number(match[3]),
        vmaf: match[4] ? Number(match[4]) : null,
        percent: match[5] ? Number(match[5]) : null,
        cached: /\(cache\)/.test(message),
        text: message,
        raw: original,
      };
    }

    // resultado final de um CRF: com previsão de tamanho ou só a nota
    match = message.match(/^crf\s+([\d.]+)\s+VMAF\s+([\d.]+)(?:\s+predicted video stream size\s+([\d.]+)\s*([KMGT]i?B)\s+\(([\d.]+)%\)\s+taking\s+(.+?))?(?:\s+\(cache\))?$/i);
    if (match) {
      return {
        type: 'crf-result',
        level,
        module,
        crf: Number(match[1]),
        vmaf: Number(match[2]),
        predictedBytes: match[3] ? parseSize(`${match[3]} ${match[4]}`) : null,
        percent: match[5] ? Number(match[5]) : null,
        predictedSeconds: match[6] ? parseEtaText(match[6]) : null,
        predictedText: match[6] || null,
        cached: /\(cache\)/.test(message),
        text: message,
        raw: original,
      };
    }

    match = message.match(/^crf\s+([\d.]+)\s+(successful|failed)/i);
    if (match) {
      return {
        type: 'crf-search-result',
        level,
        module,
        crf: Number(match[1]),
        ok: match[2].toLowerCase() === 'successful',
        text: message,
        raw: original,
      };
    }

    if (/failed to find a suitable crf/i.test(message)) {
      return { type: 'no-crf', level, module, text: message, raw: original };
    }

    // progresso das amostras: "93%, 28 fps, eta 1 second"
    match = message.match(/^(\d+)%,\s*([\d.]+)\s*fps,\s*eta\s+(.+)$/i);
    if (match) {
      return {
        type: 'sample-progress',
        level,
        module,
        percent: Number(match[1]),
        fps: Number(match[2]),
        etaSeconds: parseEtaText(match[3]),
        text: message,
        raw: original,
      };
    }

    // "encoding out1.mkv" = começo do encode final (o "encoding sample" já foi
    // tratado acima como início de amostra).
    match = message.match(/^encoding\s+(?!sample\b)(.+)$/i);
    if (match) {
      return { type: 'encode-start', level, module, output: match[1].trim(), text: message, raw: original };
    }

    match = message.match(/^Encoded\s+([\d.]+)\s*([KMGT]i?B)\s+\(([\d.]+)%\)$/i);
    if (match) {
      return {
        type: 'encoded',
        level,
        module,
        bytes: parseSize(`${match[1]} ${match[2]}`),
        percent: Number(match[3]),
        text: message,
        raw: original,
      };
    }

    if (/^Error[:\s]/i.test(message) || /\bpanicked at\b/i.test(message) || level === 'ERROR') {
      return { type: 'error', level, module, text: message, raw: original };
    }

    return { type: 'log', level, module, text: message, raw: original };
  }

  /* ==================================================================== */
  /* Estado de um arquivo (reducer)                                       */
  /* ==================================================================== */

  function createFileState(item) {
    const input = typeof item === 'string' ? { path: item } : (item || {});
    return {
      path: input.path,
      name: input.name || basename(input.path),
      rel: input.rel || '',
      size: input.size ?? null,
      duration: input.duration ?? null,
      width: input.width ?? null,
      height: input.height ?? null,
      codec: input.codec ?? null,
      status: input.status || 'pending',
      phase: 'idle',
      progress: 0,
      crf: null,
      vmaf: null,
      predictedPercent: null,
      predictedBytes: null,
      predictedSeconds: null,
      encodePercent: null,
      outputPath: input.outputPath || null,
      outputBytes: null,
      attempts: [],
      error: null,
      suggestion: null,
      metadataApplied: null,
      warnings: [],
      startedAt: null,
      endedAt: null,
      elapsedSeconds: 0,
    };
  }

  function upsertAttempt(state, event) {
    const crf = event.crf;
    if (crf === null || crf === undefined) return null;
    let attempt = state.attempts.find((a) => a.crf === crf);
    if (!attempt) {
      attempt = { crf, vmaf: null, percent: null, bytes: null, cached: false };
      state.attempts.push(attempt);
      state.attempts.sort((a, b) => a.crf - b.crf);
    }
    if (event.vmaf !== null && event.vmaf !== undefined) attempt.vmaf = event.vmaf;
    if (event.percent !== null && event.percent !== undefined) attempt.percent = event.percent;
    if (event.predictedBytes) attempt.bytes = event.predictedBytes;
    if (event.cached) attempt.cached = true;
    return attempt;
  }

  /**
   * Aplica um evento ao estado do arquivo. Mutação intencional (o reducer
   * roda sobre uma linha da fila); retorna o próprio estado para encadear.
   */
  function reduceEvent(state, event) {
    if (!state || !event) return state;

    switch (event.type) {
      case 'sample-start': {
        state.phase = 'analyzing';
        state.status = state.status === 'pending' ? 'analyzing' : state.status;
        const ratio = event.total ? event.index / event.total : 0;
        state.progress = Math.max(state.progress, 4 + ratio * 10);
        break;
      }
      case 'sample-result': {
        state.phase = 'analyzing';
        upsertAttempt(state, event);
        if (event.vmaf !== null) state.vmaf = event.vmaf;
        const ratio = event.total ? event.index / event.total : 0;
        state.progress = Math.max(state.progress, 5 + ratio * 12);
        break;
      }
      case 'sample-progress': {
        state.phase = 'analyzing';
        state.progress = Math.max(state.progress, 6 + (event.percent / 100) * 10);
        break;
      }
      case 'crf-result': {
        state.phase = 'analyzing';
        upsertAttempt(state, event);
        state.crf = event.crf;
        if (event.vmaf !== null) state.vmaf = event.vmaf;
        if (event.percent !== null) state.predictedPercent = event.percent;
        if (event.predictedBytes) state.predictedBytes = event.predictedBytes;
        if (event.predictedSeconds) state.predictedSeconds = event.predictedSeconds;
        state.progress = Math.max(state.progress, 18);
        break;
      }
      case 'crf-search-result': {
        state.phase = 'analyzing';
        if (event.ok) {
          if (state.crf === null) state.crf = event.crf;
          state.progress = Math.max(state.progress, 20);
        }
        break;
      }
      case 'encode-start': {
        state.phase = 'encoding';
        state.status = 'encoding';
        if (event.output) state.outputPath = state.outputPath || event.output;
        state.progress = Math.max(state.progress, 22);
        break;
      }
      case 'ffmpeg': {
        if (state.phase !== 'encoding') state.phase = 'encoding';
        state.encodePercent = event.seconds && state.duration
          ? Math.min(100, (event.seconds / state.duration) * 100)
          : state.encodePercent;
        if (state.encodePercent !== null) {
          state.progress = Math.max(state.progress, 22 + state.encodePercent * 0.78);
        }
        break;
      }
      case 'encoded': {
        if (event.percent !== undefined && event.percent !== null) state.encodePercent = event.percent;
        if (event.bytes) state.outputBytes = event.bytes;
        state.progress = 100;
        break;
      }
      case 'no-crf': {
        state.error = 'Não foi possível encontrar um CRF que atenda aos critérios.';
        break;
      }
      case 'error': {
        if (event.level === 'ERROR' || /^Error/i.test(event.text)) {
          state.error = event.text;
        }
        break;
      }
      default:
        break;
    }
    return state;
  }

  /** Fecha o arquivo com o resultado do processo (código de saída). */
  function finishFile(state, { exitCode = 0, mode = 'encode', outputBytes = null, error = null, cancelled = false, interrupted = false, at = null } = {}) {
    const stamp = at || nowIso();
    if (!state.startedAt) state.startedAt = stamp;
    state.endedAt = stamp;
    state.progress = state.progress || 0;
    state.elapsedSeconds = Math.max(
      state.elapsedSeconds,
      (new Date(state.endedAt).getTime() - new Date(state.startedAt).getTime()) / 1000,
    );

    if (cancelled) {
      state.status = 'cancelled';
      state.phase = 'idle';
      return state;
    }
    if (interrupted) {
      state.status = 'interrupted';
      state.phase = 'idle';
      state.error = state.error || 'Interrompido (o serviço foi encerrado).';
      return state;
    }

    if (exitCode === 0) {
      state.status = 'done';
      state.phase = 'done';
      state.progress = 100;
      if (outputBytes) state.outputBytes = outputBytes;
      if (mode === 'analyze') {
        state.outputPath = null;
      }
      state.error = null;
      return state;
    }

    state.status = 'failed';
    state.phase = 'idle';
    if (error) state.error = error;
    else if (!state.error) state.error = `ab-av1 terminou com código ${exitCode}.`;
    state.suggestion = suggestionFor(state);
    return state;
  }

  /**
   * O que fazer quando o ab-av1 não encontra CRF: a causa real observada é
   * `--max-encoded-percent` baixo demais para o VMAF pedido. Devolve uma
   * sugestão concreta em vez do "erro 1" da interface antiga.
   */
  function suggestionFor(state) {
    if (state.status !== 'failed') return null;
    const text = String(state.error || '').toLowerCase();
    const noCrf = text.includes('suitable crf') || text.includes('crf que atenda');
    if (!noCrf) {
      if (text.includes('no such file') || text.includes('not found')) {
        return 'Arquivo de entrada não encontrado. Confira o caminho ou reescaneie a pasta.';
      }
      if (text.includes('permission') || text.includes('acesso negado')) {
        return 'Sem permissão de escrita na pasta de saída. Escolha outra pasta.';
      }
      return null;
    }
    return 'Tente subir "Tamanho máximo" (ex.: 120%), baixar o VMAF mínimo em 1–2 pontos ou reduzir o preset.';
  }

  function suggestionForOptions(options) {
    const opts = options || {};
    return {
      relaxed: {
        ...opts,
        maxEncodedPercent: Math.min(400, Math.round((opts.maxEncodedPercent ?? 80) * 1.5)),
        minVmaf: Math.max(50, Math.round((opts.minVmaf ?? 95) - 2)),
      },
    };
  }

  /* ==================================================================== */
  /* Planejamento da fila                                                 */
  /* ==================================================================== */

  /**
   * Decide o que fazer com cada arquivo antes de começar.
   * `isExisting(outputPath)` é injetado: o navegador não lê o disco, o runner
   * lê com fs.
   */
  function planBatch({ files = [], outputDir = '', options, isExisting } = {}) {
    const opts = options || DEFAULTS;
    const exists = typeof isExisting === 'function' ? isExisting : () => false;
    const rows = [];
    const seen = new Set();

    for (const file of files) {
      const path = typeof file === 'string' ? file : file.path;
      if (!path) continue;
      const key = path.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);

      const meta = typeof file === 'object' ? file : {};
      const outputPath = outputPathFor(path, outputDir, opts, null);
      const zeroBytes = Number(meta.size) === 0;
      let action = opts.mode === 'analyze' ? 'analyze' : 'encode';

      if (zeroBytes) action = 'invalid';
      else if (opts.mode !== 'analyze' && opts.skipExisting && exists(outputPath)) action = 'skip';

      rows.push({
        path,
        name: meta.name || basename(path),
        rel: meta.rel || '',
        size: meta.size ?? null,
        duration: meta.duration ?? null,
        width: meta.width ?? null,
        height: meta.height ?? null,
        codec: meta.codec ?? null,
        outputPath,
        action,
        reason: zeroBytes
          ? 'arquivo vazio'
          : action === 'skip'
            ? 'saída já existe'
            : null,
      });
    }
    return rows;
  }

  /* ==================================================================== */
  /* Progresso, ETA e estatísticas                                        */
  /* ==================================================================== */

  function fileWeight(row) {
    // Arquivos grandes dominam o tempo. Usa bytes; sem tamanho, peso igual.
    const size = Number(row.size);
    return Number.isFinite(size) && size > 0 ? size : 1;
  }

  /**
   * Progresso do lote, ponderado por tamanho: um arquivo de 8 GB não pode
   * valer o mesmo que um de 200 MB (defeito da interface antiga, que somava
   * arquivos e fazia a barra enganar).
   */
  function overallProgress(rows = []) {
    if (!rows.length) return 0;
    let total = 0;
    let done = 0;
    for (const row of rows) {
      const weight = fileWeight(row);
      total += weight;
      const finished = row.status === 'done' || row.status === 'skipped' || row.status === 'failed' || row.status === 'cancelled';
      done += weight * (finished ? 1 : Math.min(100, row.progress || 0) / 100);
    }
    return total ? (done / total) * 100 : 0;
  }

  /**
   * ETA do lote. Prefere a previsão do próprio ab-av1 ("taking 88 minutes")
   * e cai para throughput medido nos arquivos concluídos; só no começo usa a
   * média por arquivo. Retorna também a origem da estimativa, para a UI não
   * fingir precisão que não existe.
   */
  function estimateJob({ rows = [], elapsedSeconds = 0 } = {}) {
    let remaining = 0;
    let source = 'sem dados';
    let measuredBytes = 0;
    let measuredSeconds = 0;

    for (const row of rows) {
      if (row.status === 'done' && row.elapsedSeconds > 0 && row.size) {
        measuredBytes += Number(row.size);
        measuredSeconds += Number(row.elapsedSeconds);
      }
    }
    const throughput = measuredSeconds > 0 ? measuredBytes / measuredSeconds : null;

    for (const row of rows) {
      if (row.status === 'done' || row.status === 'failed' || row.status === 'skipped' || row.status === 'cancelled') continue;
      const fractionDone = Math.min(1, Math.max(0, (row.progress || 0) / 100));
      let predicted = Number(row.predictedSeconds) || null;

      if (!predicted && throughput && row.size) {
        // encode costuma dominar; análise é barata perto disso.
        predicted = (Number(row.size) / throughput) * 1.05;
      }
      if (!predicted) {
        const average = rows.filter((r) => r.status === 'done' && r.elapsedSeconds > 0);
        const avg = average.length
          ? average.reduce((sum, r) => sum + r.elapsedSeconds, 0) / average.length
          : 0;
        predicted = avg || null;
      }
      if (!predicted) continue;

      remaining += predicted * (1 - fractionDone);
      source = row.predictedSeconds ? 'previsão do ab-av1' : throughput ? 'throughput medido' : 'média dos arquivos';
    }

    return {
      remainingSeconds: Math.round(remaining),
      totalSeconds: Math.round(elapsedSeconds + remaining),
      source,
      throughputBytesPerSecond: throughput ? Math.round(throughput) : null,
    };
  }

  function aggregate(rows = []) {
    const stats = {
      files: rows.length,
      done: 0,
      skipped: 0,
      failed: 0,
      cancelled: 0,
      pending: 0,
      inputBytes: 0,
      outputBytes: 0,
      savedBytes: 0,
      savedPercent: null,
      vmafSum: 0,
      vmafCount: 0,
      avgVmaf: null,
      avgCrf: null,
      elapsedSeconds: 0,
    };
    let crfSum = 0;
    let crfCount = 0;

    for (const row of rows) {
      if (row.status === 'done') {
        stats.done++;
        stats.inputBytes += Number(row.size) || 0;
        if (row.outputBytes) stats.outputBytes += Number(row.outputBytes);
        if (row.vmaf) { stats.vmafSum += Number(row.vmaf); stats.vmafCount++; }
        if (row.crf !== null && row.crf !== undefined) { crfSum += Number(row.crf); crfCount++; }
        stats.elapsedSeconds += Number(row.elapsedSeconds) || 0;
      } else if (row.status === 'skipped') stats.skipped++;
      else if (row.status === 'failed') stats.failed++;
      else if (row.status === 'cancelled') stats.cancelled++;
      else stats.pending++;
    }

    stats.savedBytes = stats.outputBytes
      ? stats.inputBytes - stats.outputBytes
      : 0;
    stats.savedPercent = stats.inputBytes && stats.outputBytes
      ? (stats.savedBytes / stats.inputBytes) * 100
      : null;
    stats.avgVmaf = stats.vmafCount ? stats.vmafSum / stats.vmafCount : null;
    stats.avgCrf = crfCount ? crfSum / crfCount : null;
    return stats;
  }

  function savingsFor(inputBytes, outputBytes) {
    const input = Number(inputBytes) || 0;
    const output = Number(outputBytes) || 0;
    if (!input || !output) return null;
    const saved = input - output;
    return { savedBytes: saved, savedPercent: (saved / input) * 100 };
  }

  /* ==================================================================== */
  /* Relatório                                                            */
  /* ==================================================================== */

  const REPORT_COLUMNS = [
    { key: 'name', label: 'Arquivo' },
    { key: 'status', label: 'Status' },
    { key: 'crf', label: 'CRF' },
    { key: 'vmaf', label: 'VMAF' },
    { key: 'inputBytes', label: 'Entrada_bytes' },
    { key: 'outputBytes', label: 'Saida_bytes' },
    { key: 'savedPercent', label: 'Economia_%' },
    { key: 'elapsedSeconds', label: 'Tempo_s' },
    { key: 'outputPath', label: 'Saida' },
    { key: 'error', label: 'Erro' },
  ];

  // O relatório usa ";" como separador (padrão do Excel em pt-BR), então a
  // vírgula decimal NÃO precisa de aspas — só o próprio separador e quebras.
  function csvEscape(value) {
    if (value === null || value === undefined) return '';
    const text = String(value);
    if (/[";\n\r]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
    return text;
  }

  function reportRows(rows = []) {
    return rows.map((row) => ({
      name: row.name,
      status: STATUS[row.status] || row.status,
      crf: row.crf === null || row.crf === undefined ? '' : Number(row.crf).toFixed(2).replace('.', ','),
      vmaf: row.vmaf === null || row.vmaf === undefined ? '' : Number(row.vmaf).toFixed(2).replace('.', ','),
      inputBytes: row.size ?? '',
      outputBytes: row.outputBytes ?? '',
      savedPercent: row.size && row.outputBytes
        ? ((1 - row.outputBytes / row.size) * 100).toFixed(1).replace('.', ',')
        : '',
      elapsedSeconds: Math.round(row.elapsedSeconds || 0),
      outputPath: row.outputPath || '',
      error: row.error || '',
    }));
  }

  function toCsv(rows = []) {
    const header = REPORT_COLUMNS.map((c) => c.label).join(';');
    const lines = rows.map((row) => REPORT_COLUMNS.map((c) => csvEscape(row[c.key])).join(';'));
    return [header, ...lines].join('\r\n');
  }

  /** Mesma informação em JSON, para automação. */
  function toReport(rows = []) {
    const stats = aggregate(rows);
    return {
      generatedAt: nowIso(),
      stats,
      rows: rows.map((row) => ({
        name: row.name,
        status: row.status,
        crf: row.crf,
        vmaf: row.vmaf,
        inputBytes: row.size,
        outputBytes: row.outputBytes,
        savedPercent: row.size && row.outputBytes
          ? Number(((1 - row.outputBytes / row.size) * 100).toFixed(2))
          : null,
        elapsedSeconds: Math.round(row.elapsedSeconds || 0),
        outputPath: row.outputPath,
        attempts: row.attempts,
        error: row.error,
      })),
    };
  }

  /* ==================================================================== */

  const api = {
    VERSION,
    VIDEO_EXTENSIONS,
    ENCODERS,
    CONTAINERS,
    AUDIO_CODECS,
    MODES,
    DEFAULTS,
    STATUS,
    REPORT_COLUMNS,
    // números/texto
    clamp, toNumber, formatBytes, parseSize, formatDuration, formatEta,
    formatPercent, formatNumber, parseClock, parseEtaText, isVideoFile,
    // caminhos
    basename, dirname, extname, stem, joinPath, slugify, newId, nowIso,
    // opções
    sanitizeOptions, normalizeArgs, presetLabel, normalizeDuration,
    // saída
    outputName, outputPathFor,
    // metadados do original
    isMovFamily, copyableMetadataTags, metadataPlan, describeMetadata,
    metadataValuesEqual, verifyMetadataPreserved,
    // Immich
    IMMICH_STATUS, IMMICH_REPORT_COLUMNS, IMMICH_NO_GAIN_KINDS, immichTargetContainer,
    parseImmichDuration, immichNoGainKind, immichSummary, immichReportRows, immichCsv,
    // comandos
    buildArgs, buildCommand, displayCommand, quoteArg,
    // leitura da saída
    parseLine, createFileState, reduceEvent, finishFile, upsertAttempt,
    suggestionFor, suggestionForOptions,
    // fila
    planBatch,
    // progresso
    overallProgress, estimateJob, aggregate, savingsFor, fileWeight,
    // relatório
    csvEscape, reportRows, toCsv, toReport,
  };

  root.Av1Core = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);

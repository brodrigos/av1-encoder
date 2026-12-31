/**
 * Codificador AV1 — pipeline do Immich (três fases)
 *
 * Fase 1 (análise): baixa cada vídeo do Immich (conferindo o SHA-1 contra o
 *   checksum do servidor), roda `ab-av1 crf-search` com o VMAF alvo e guarda o
 *   CRF recomendado, o VMAF e o tamanho previsto. O original baixado é apagado.
 * Fase 2 (conversão): baixa de novo, codifica no CRF escolhido, aplica os
 *   metadados e as datas do original, e só aceita o arquivo depois de conferir:
 *   codec AV1, resolução, duração, faixas de áudio/legenda idênticas (hash),
 *   metadados preservados, decodificação completa e VMAF do arquivo inteiro.
 *   Nada é enviado ao Immich nesta fase.
 * Fase 3 (substituição): antes de tocar no Immich, baixa o original para a
 *   pasta de backup escolhida pelo usuário e confere o SHA-1 do backup no
 *   disco. Só então envia o convertido (Immich ≤ 2.x: PUT do original; Immich
 *   ≥ 3.x: item novo + cópia de vínculos + item antigo para a lixeira) e
 *   confere o checksum no servidor.
 *
 * Tudo é persistido em `<dataDir>/immich/session.json` a cada passo: desligar o
 * PC no meio não perde o andamento, e reiniciar retoma do ponto seguro.
 * Sem dependências externas.
 */
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { lowPriorityCommand } from './priority.mjs';
import { createReadStream, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import {
  appendFile, mkdir, readFile, rename, rm, stat, utimes, writeFile,
} from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { cpus } from 'node:os';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import {
  createImmichClient, ImmichError, StoppedError, checksumEquals, checksumToBase64, normalizeBaseUrl,
} from './immich-client.mjs';
import {
  preserveMetadata as applyPreservedMetadata, probeMedia, runTool, WINDOWS_TIMES_SCRIPT,
} from './metadata.mjs';

const require = createRequire(import.meta.url);
const C = require('../lib/av1-core.js');

const LOG_RING = 4000;
const LOG_FILE_LIMIT = 20000;
const STDOUT_LIMIT = 2 * 1024 * 1024;

export { lowPriorityCommand };
export const PHASE_LABEL = { analyze: 'Análise', convert: 'Conversão', replace: 'Substituição' };
const IN_PROGRESS = { analyze: 'analyzing', convert: 'converting', replace: 'replacing' };
const BACK_TO_QUEUE = { analyze: 'pending', convert: 'analyzed', replace: 'verified' };
const PHASE_PROGRESS = { analyzing: 'analyze', converting: 'convert', replacing: 'replace' };

export const DEFAULT_OPTIONS = {
  encoder: 'libsvtav1',
  preset: 8,
  // "Sem perda de qualidade": o app usa 95; no Immich o alvo é 97 por padrão.
  minVmaf: 97,
  maxEncodedPercent: 100,
  samples: null,
  sampleDuration: null,
  pixFormat: null,
  keyint: null,
  svt: [],
  enc: [],
  vfilter: '',
  container: 'auto',
  concurrency: 1,
  minSavingsPercent: 5,
  replaceStrategy: 'auto',
  // Segundo plano: prioridade mínima de CPU/disco no Linux (jogo na frente).
  lowPriority: true,
  // Limite de threads só quando o PC está em uso (jogo etc.); ocioso = full.
  // 0 = automático (metade dos núcleos, até 4); >0 usa o valor informado.
  maxThreads: 0,
};

/**
 * Limite de threads efetivo: 0 (sem limite, máquina inteira) quando o PC
 * está ocioso; quando está em uso, o valor configurado em `maxThreads` ou,
 * se 0, metade dos núcleos (1–4). Menos threads no SVT-AV1 e no VMAF = menos
 * CPU e menos RAM (o libvmaf aloca buffers por thread).
 */
export function effectiveThreadLimit(options = {}, { busy = false, cpuCount = cpus().length } = {}) {
  if (!busy) return 0;
  const configured = Math.round(Number(options.maxThreads) || 0);
  if (configured > 0) return configured;
  return Math.max(1, Math.min(4, Math.floor(cpuCount / 2)));
}

/** Limiares da detecção automática de uso do PC e controle de reinícios. */
export const LOAD_THRESHOLDS = {
  // CPU de fora (fora da árvore do serviço), fração da máquina.
  cpuBusy: 0.30,
  cpuCalm: 0.10,
  // RAM livre (MemAvailable / MemTotal) e swap usada.
  memAvailLow: 0.10,
  memAvailOk: 0.15,
  swapUsedHigh: 0.5,
  swapUsedOk: 0.3,
  // Amostras de 2 s para entrar/sair do modo limitado (histerese).
  enterSamples: 2,
  exitSamples: 4,
  // Reinício do arquivo em análise: no máximo 2 por arquivo e 1 por minuto.
  maxRestartsPerFile: 2,
  restartCooldownMs: 60000,
};

/**
 * Há pressão agora? CPU de fora ≥ 30%, RAM livre < 10% ou swap ≥ 50% usada.
 * Devolve o motivo ('cpu' | 'ram' | 'swap') ou null.
 */
export function machinePressure({ cpuRatio = 0, mem = null } = {}, t = LOAD_THRESHOLDS) {
  if (cpuRatio >= t.cpuBusy) return 'cpu';
  if (mem) {
    if (mem.availRatio < t.memAvailLow) return 'ram';
    if (mem.swapTotal > 0 && mem.swapUsedRatio >= t.swapUsedHigh) return 'swap';
  }
  return null;
}

/** O PC está calmo o bastante para voltar ao máximo? */
export function machineCalm({ cpuRatio = 0, mem = null } = {}, t = LOAD_THRESHOLDS) {
  if (cpuRatio > t.cpuCalm) return false;
  if (!mem) return true;
  if (mem.availRatio < t.memAvailOk) return false;
  if (mem.swapTotal > 0 && mem.swapUsedRatio > t.swapUsedOk) return false;
  return true;
}

/**
 * Aplica o limite de threads às opções de ab-av1: no SVT-AV1 via `--svt
 * lp=N` (não sobrescreve um lp definido pelo usuário) e, para análise, no
 * VMAF via `--vmaf n_threads=N`. Menos threads = menos CPU e menos RAM
 * (o libvmaf aloca buffers por thread).
 */
export function threadLimitArgs(args, options, { vmaf = false } = {}) {
  const limit = Math.round(Number(options?.maxThreads) || 0);
  if (!(limit > 0)) return args;
  const out = [...args];
  if (!options.encoder || options.encoder === 'libsvtav1') {
    const hasLp = (options.svt || []).some((arg) => /^lp=/i.test(String(arg)));
    if (!hasLp) out.push('--svt', `lp=${limit}`);
  }
  if (vmaf) out.push('--vmaf', `n_threads=${limit}`);
  return out;
}


const PRESET_LIMITS = {
  libsvtav1: [0, 13],
  'libaom-av1': [0, 8],
  librav1e: [0, 10],
  libx265: [0, 9],
  libx264: [0, 9],
  'libvpx-vp9': [0, 9],
};

const COPY_WARNING = 'Este Immich não tem mais a API de substituir o original (removida na versão 3). '
  + 'A fase de substituição envia o convertido como item novo, copia álbuns/favoritos/links/tags e manda o antigo para a lixeira. '
  + 'O antigo só libera espaço quando a lixeira do Immich for esvaziada.';

function httpError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

function nowIso() {
  return new Date().toISOString();
}

function normalizeDir(path) {
  const resolved = resolve(String(path || ''));
  const trimmed = resolved.replace(/[\\/]+$/, '');
  return trimmed || resolved;
}

/**
 * Confere a pasta de backup: obrigatória e fora da pasta de trabalho (o
 * convertido é apagado de lá depois de substituído; o backup não).
 * Devolve a mensagem de erro, ou null quando está tudo certo.
 */
export function validateBackupDir(backupDir, workDir, pythonPlatform = process.platform) {
  if (!backupDir || !String(backupDir).trim()) {
    return 'Escolha a pasta de backup dos originais (fora da pasta de trabalho). A substituição não roda sem backup.';
  }
  const norm = (value) => {
    const base = normalizeDir(value);
    return pythonPlatform === 'win32' ? base.toLowerCase() : base;
  };
  const b = norm(backupDir);
  const w = norm(workDir);
  if (b === w) return 'A pasta de backup não pode ser a mesma da pasta de trabalho.';
  const inside = pythonPlatform === 'win32' ? sep : '/';
  if (b.startsWith(`${w}${inside}`) || b.startsWith(`${w}/`) || b.startsWith(`${w}\\`)) {
    return 'A pasta de backup não pode ficar dentro da pasta de trabalho. Escolha outra pasta.';
  }
  try {
    if (existsSync(backupDir) && !statSync(backupDir).isDirectory()) {
      return 'A pasta de backup aponta para um arquivo, não para uma pasta.';
    }
  } catch {
    /* sem acesso agora: o mkdir na hora de usar dá o erro real */
  }
  return null;
}

/** Estratégia efetiva de substituição para a versão do servidor. */
export function resolveStrategy({ preferred = 'auto', version = null } = {}) {
  if (preferred === 'replace' || preferred === 'copy') return preferred;
  const major = Number(version?.major);
  if (Number.isFinite(major)) return major <= 2 ? 'replace' : 'copy';
  return 'copy';
}

/** Duração no formato que cada versão do Immich aceita nos formulários. */
export function formatServerDuration(seconds, major = 2) {
  const ms = Math.max(0, Math.round((Number(seconds) || 0) * 1000));
  if (Number(major) >= 3) return String(ms);
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const milli = ms % 1000;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(milli).padStart(3, '0')}`;
}

/**
 * VMAF alvo efetivo da tarefa: o alvo salvo pela reanálise ("sem ganho" com
 * VMAF menor) ou o alvo global das opções.
 */
export function effectiveVmafTarget(task, options = DEFAULT_OPTIONS) {
  const own = Number(task?.vmafTarget);
  if (Number.isFinite(own) && own > 0) return own;
  return Number(options?.minVmaf);
}

/**
 * Planeja a reanálise dos vídeos "Sem ganho" com um VMAF alvo menor. Devolve
 * só tarefas nesse status (nunca analisadas, puladas ou de outras fases) cujo
 * alvo atual é maior que o novo valor.
 */
export function planNoGainReanalysis(assets = [], vmafTarget, options = DEFAULT_OPTIONS) {
  const target = Number(vmafTarget);
  if (!Number.isFinite(target) || target < 50 || target > 100) {
    return { tasks: [], error: 'Informe um VMAF alvo entre 50 e 100 para a reanálise.', status: 400 };
  }
  const candidates = (assets || []).filter((task) => task && !task.missing && task.status === 'no-gain');
  if (!candidates.length) {
    return { tasks: [], error: 'Nenhum vídeo com "Sem ganho" para reanalisar.', status: 409 };
  }
  const eligible = candidates.filter((task) => target < effectiveVmafTarget(task, options));
  if (!eligible.length) {
    return {
      tasks: [],
      error: `O VMAF informado (${target}) não é menor que o alvo usado na análise desses vídeos. Use um valor menor.`,
      status: 409,
    };
  }
  return { tasks: eligible, error: null, status: null };
}

export function safeFileName(name) {
  const base = String(name || '').replace(/^.*[\\/]/, '');
  const cleaned = base
    .replace(/[\u0000-\u001f<>:"|?*]/g, '_')
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .trim();
  return cleaned || 'video';
}

function encodeContainerContentType(container) {
  if (container === 'mp4') return 'video/mp4';
  if (container === 'webm') return 'video/webm';
  return 'video/x-matroska';
}

function contentTypeForName(name) {
  const ext = extname(String(name || '')).toLowerCase();
  if (ext === '.mp4' || ext === '.m4v' || ext === '.mov') return 'video/mp4';
  if (ext === '.webm') return 'video/webm';
  if (ext === '.mkv') return 'video/x-matroska';
  return 'application/octet-stream';
}

/** Opções do Immich: mesma validação para gravar e para ler. */
function sanitizeOptions(input = {}, base = DEFAULT_OPTIONS) {
  const source = { ...base, ...(input || {}) };
  const encoder = C.ENCODERS.some((e) => e.id === source.encoder) ? source.encoder : DEFAULT_OPTIONS.encoder;
  const limits = PRESET_LIMITS[encoder] || [0, 13];
  const presetRaw = Number(source.preset);
  const preset = Number.isFinite(presetRaw)
    ? Math.min(limits[1], Math.max(limits[0], Math.round(presetRaw)))
    : Math.min(limits[1], Math.max(limits[0], DEFAULT_OPTIONS.preset));
  const samplesRaw = source.samples;
  const samples = samplesRaw === null || samplesRaw === undefined || samplesRaw === ''
    ? null
    : Math.round(C.clamp(samplesRaw, 1, 100, 10));
  const keyintRaw = source.keyint;
  const keyint = keyintRaw === null || keyintRaw === undefined || keyintRaw === ''
    ? null
    : Math.round(C.clamp(keyintRaw, 1, 10000, 250));
  const pixFormatRaw = String(source.pixFormat ?? '').trim().toLowerCase();
  const pixFormat = /^[a-z0-9_]+$/.test(pixFormatRaw) ? pixFormatRaw : null;
  const sampleDurationRaw = C.normalizeDuration(source.sampleDuration);
  return {
    encoder,
    preset,
    minVmaf: C.clamp(source.minVmaf, 50, 100, DEFAULT_OPTIONS.minVmaf),
    maxEncodedPercent: C.clamp(source.maxEncodedPercent, 1, 100, 100),
    samples,
    sampleDuration: sampleDurationRaw,
    pixFormat,
    keyint,
    svt: C.normalizeArgs(source.svt),
    enc: C.normalizeArgs(source.enc),
    vfilter: String(source.vfilter ?? '').trim(),
    container: ['auto', 'mp4', 'mkv', 'webm'].includes(source.container) ? source.container : 'auto',
    concurrency: Math.round(C.clamp(source.concurrency, 1, 8, 1)),
    minSavingsPercent: C.clamp(source.minSavingsPercent, 0, 95, DEFAULT_OPTIONS.minSavingsPercent),
    replaceStrategy: ['auto', 'replace', 'copy'].includes(source.replaceStrategy)
      ? source.replaceStrategy
      : 'auto',
    lowPriority: source.lowPriority !== false,
    maxThreads: Math.round(C.clamp(source.maxThreads, 0, 64, 0)),
  };
}

function sanitizeConfig(raw = {}, base = null) {
  const prev = base || {
    serverUrl: 'http://192.168.1.130:2283',
    apiKey: '',
    workDir: '',
    backupDir: '',
    options: DEFAULT_OPTIONS,
  };
  let serverUrl = prev.serverUrl;
  if (raw.serverUrl !== undefined) {
    const normalized = normalizeBaseUrl(raw.serverUrl || 'http://192.168.1.130:2283');
    if (!normalized) throw httpError('Informe a URL do Immich.', 400);
    serverUrl = normalized;
  }
  return {
    serverUrl,
    apiKey: prev.apiKey,
    workDir: prev.workDir,
    backupDir: prev.backupDir,
    options: sanitizeOptions(raw.options, prev.options),
  };
}

async function fileSha1(path) {
  const hash = createHash('sha1');
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  const hex = hash.digest('hex');
  return { hex, base64: Buffer.from(hex, 'hex').toString('base64'), bytes };
}

function isQuarterTurn(videoStream) {
  const side = Array.isArray(videoStream?.side_data_list) ? videoStream.side_data_list : [];
  for (const item of side) {
    const rotation = Number(item?.rotation);
    if (Number.isFinite(rotation) && Math.abs(rotation) % 180 === 90) return true;
  }
  const tag = videoStream?.tags?.rotate;
  if (tag !== undefined) {
    const rotation = Number(tag);
    if (Number.isFinite(rotation) && Math.abs(rotation) % 180 === 90) return true;
  }
  return false;
}

function errorFromResult(result) {
  const lines = `${result?.stderr || ''}\n${result?.stdout || ''}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const hit = [...lines].reverse().find((line) => /error|failed|panic|invalid|unable|no such/i.test(line));
  return (hit || lines[lines.length - 1] || `processo terminou com código ${result?.code ?? '?'}`).slice(0, 600);
}

/* ==================================================================== */

export function createImmichManager({
  dataDir = join(resolve(import.meta.dirname, '..'), '.data'),
  encoderPath = null,
  ffmpegPath = null,
  ffprobePath = null,
  fake = process.env.AV1_ENCODER_FAKE === '1',
} = {}) {
  const root = resolve(import.meta.dirname, '..');
  const immichDir = join(dataDir, 'immich');
  const configFile = join(immichDir, 'config.json');
  const sessionFile = join(immichDir, 'session.json');
  const logFile = join(immichDir, 'session.log.jsonl');

  const resolvedEncoder = encoderPath
    || process.env.AB_AV1_PATH
    || (() => {
      const name = process.platform === 'win32' ? 'ab-av1.exe' : 'ab-av1';
      for (const candidate of [join(root, 'bin', name), join(root, name)]) {
        if (existsSync(candidate)) return candidate;
      }
      return name;
    })();
  const resolvedFfmpeg = ffmpegPath || process.env.FFMPEG_PATH || (process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  const resolvedFfprobe = ffprobePath || process.env.FFPROBE_PATH || (process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');

  let config = sanitizeConfig({});
  const session = {
    version: 1,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    runState: 'idle',
    activePhase: null,
    phaseRun: null,
    server: null,
    assets: [],
  };
  const logLines = [];
  let logSeq = 0;
  let logFileLines = 0;
  let booted = false;

  // Laço em execução (uma fase por vez).
  const run = {
    loop: null,
    phase: null,
    controller: null,
    abort: false,
    pauseRequested: false,
    children: new Set(),
    encoders: new Set(),
    active: new Map(),
    analyzingLimit: undefined,
    analyzeRestarts: 0,
    lastAnalyzeRestart: 0,
  };
  // Uso do PC (Linux): CPU de fora + RAM livre/swap; limita threads só
  // enquanto o PC está em uso; ocioso volta ao máximo.
  const load = { busy: false, timer: null, prev: null, high: 0, low: 0 };

  const saving = { busy: false, pending: false, timer: null };

  /* ------------------------------------------------------- persistência */

  function pathsNow() {
    const workDir = config.workDir && String(config.workDir).trim()
      ? normalizeDir(config.workDir)
      : join(immichDir, 'work');
    const backupDir = config.backupDir && String(config.backupDir).trim()
      ? normalizeDir(config.backupDir)
      : '';
    return {
      dataDir,
      immichDir,
      workDir,
      backupDir,
      originalsDir: join(workDir, 'originals'),
      encodedDir: join(workDir, 'encoded'),
      tempDir: join(workDir, 'tmp'),
    };
  }

  function serializeSession() {
    session.updatedAt = nowIso();
    return {
      version: 1,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      runState: session.runState,
      activePhase: session.activePhase,
      phaseRun: session.phaseRun ? { phase: session.phaseRun.phase, ids: [...session.phaseRun.ids] } : null,
      server: session.server,
      assets: session.assets,
    };
  }

  async function writeSessionNow() {
    const target = sessionFile;
    const tmp = `${target}.tmp`;
    await writeFile(tmp, JSON.stringify(serializeSession(), null, 1), 'utf8');
    await rename(tmp, target);
  }

  async function saveSession(immediate = false) {
    if (!booted && !immediate) return;
    if (immediate) {
      if (saving.timer) { clearTimeout(saving.timer); saving.timer = null; }
      if (saving.busy) { saving.pending = true; return; }
      saving.busy = true;
      try {
        await writeSessionNow();
      } catch (err) {
        console.error('[immich] falha ao salvar sessão:', err.message);
      } finally {
        saving.busy = false;
        if (saving.pending) {
          saving.pending = false;
          await saveSession(true);
        }
      }
      return;
    }
    if (saving.timer) return;
    saving.timer = setTimeout(() => {
      saving.timer = null;
      saveSession(true);
    }, 350);
  }

  function log(level, text, taskId = null) {
    const entry = { seq: ++logSeq, at: Date.now(), level, text, ...(taskId ? { taskId } : {}) };
    logLines.push(entry);
    if (logLines.length > LOG_RING) logLines.splice(0, logLines.length - LOG_RING);
    logFileLines++;
    appendFile(logFile, `${JSON.stringify(entry)}\n`, 'utf8').catch(() => {});
    if (logFileLines > LOG_FILE_LIMIT) {
      logFileLines = logLines.length;
      writeFile(logFile, `${logLines.map((line) => JSON.stringify(line)).join('\n')}\n`, 'utf8').catch(() => {});
    }
    return entry;
  }

  async function loadConfig() {
    try {
      const raw = JSON.parse(await readFile(configFile, 'utf8'));
      config = sanitizeConfig(raw, sanitizeConfig({}));
      if (typeof raw.apiKey === 'string') config.apiKey = raw.apiKey;
      config.workDir = typeof raw.workDir === 'string' ? raw.workDir : '';
      config.backupDir = typeof raw.backupDir === 'string' ? raw.backupDir : '';
    } catch (err) {
      if (err?.code !== 'ENOENT') console.error('[immich] config inválida, usando padrão:', err.message);
      config = sanitizeConfig({});
    }
  }

  async function loadSession() {
    try {
      const raw = JSON.parse(await readFile(sessionFile, 'utf8'));
      if (raw && typeof raw === 'object') {
        session.createdAt = raw.createdAt || session.createdAt;
        session.updatedAt = raw.updatedAt || session.updatedAt;
        session.runState = ['idle', 'running', 'paused'].includes(raw.runState) ? raw.runState : 'idle';
        session.activePhase = ['analyze', 'convert', 'replace'].includes(raw.activePhase) ? raw.activePhase : null;
        const pr = raw.phaseRun;
        session.phaseRun = pr && ['analyze', 'convert', 'replace'].includes(pr.phase) && Array.isArray(pr.ids)
          ? { phase: pr.phase, ids: pr.ids.map(String) }
          : null;
        session.server = raw.server && typeof raw.server === 'object' ? raw.server : null;
        session.assets = Array.isArray(raw.assets) ? raw.assets : [];
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') console.error('[immich] sessão inválida, começando vazia:', err.message);
    }
  }

  async function loadLog() {
    try {
      const raw = await readFile(logFile, 'utf8');
      const lines = raw.split(/\r?\n/).filter(Boolean);
      logFileLines = lines.length;
      const parsed = [];
      for (const line of lines.slice(-LOG_RING)) {
        try { parsed.push(JSON.parse(line)); } catch { /* linha truncada */ }
      }
      logLines.splice(0, logLines.length, ...parsed);
      logSeq = parsed.reduce((max, entry) => Math.max(max, Number(entry.seq) || 0), 0);
    } catch (err) {
      if (err?.code !== 'ENOENT') console.error('[immich] log não lido:', err.message);
    }
  }

  /** Apaga originais baixados e temporários; os convertidos verificados ficam. */
  async function cleanupWorkDirs({ keepEncoded = true } = {}) {
    const p = pathsNow();
    for (const dir of [p.originalsDir, p.tempDir]) {
      try {
        await rm(dir, { recursive: true, force: true });
        await mkdir(dir, { recursive: true });
      } catch { /* pasta pode não existir */ }
    }
    if (!keepEncoded) {
      try { await rm(p.encodedDir, { recursive: true, force: true }); } catch { /* nada */ }
    }
  }

  function resetInProgress(phase = null) {
    let count = 0;
    for (const task of session.assets) {
      const phaseOfStatus = PHASE_PROGRESS[task.status];
      if (!phaseOfStatus) continue;
      if (phase && phaseOfStatus !== phase) continue;
      task.status = BACK_TO_QUEUE[phaseOfStatus];
      task.progress = null;
      task.failedPhase = null;
      task.error = null;
      task.updatedAt = nowIso();
      count++;
    }
    return count;
  }

  async function init() {
    await mkdir(immichDir, { recursive: true });
    await loadConfig();
    await loadSession();
    await loadLog();
    // Um serviço que caiu no meio de um arquivo: nada foi concluído, então o
    // arquivo volta para a fila (o backup e o item novo já enviados ficam).
    const repaired = resetInProgress();
    if (session.runState === 'running') {
      session.runState = session.activePhase ? 'paused' : 'idle';
      if (!session.activePhase) session.activePhase = null;
    }
    if (!session.activePhase) session.runState = session.runState === 'paused' ? 'idle' : session.runState;
    booted = true;
    await cleanupWorkDirs();
    if (repaired) log('warn', `${repaired} arquivo(s) interrompido(s) no meio de uma fase voltaram para a fila.`);
    if (session.runState === 'paused') log('info', `Sessão retomável: fase ${PHASE_LABEL[session.activePhase] || '?'} pausada.`);
    await saveSession(true);
  }

  /* ------------------------------------------------------------ config */

  function publicConfig() {
    return {
      serverUrl: config.serverUrl,
      apiKey: '',
      apiKeySet: Boolean(config.apiKey),
      workDir: config.workDir || '',
      backupDir: config.backupDir || '',
      options: config.options,
    };
  }

  function resolvePathInput(value, label) {
    if (value === null || value === undefined) return undefined;
    const text = String(value).trim();
    if (!text) return '';
    if (text.includes('\u0000')) throw httpError(`${label} inválida.`, 400);
    return normalizeDir(text);
  }

  async function saveConfig(patch = {}) {
    const prev = config;
    const next = { ...prev, options: { ...prev.options } };
    if (patch.serverUrl !== undefined) {
      const normalized = normalizeBaseUrl(patch.serverUrl || 'http://192.168.1.130:2283');
      if (!normalized) throw httpError('Informe a URL do Immich.', 400);
      next.serverUrl = normalized;
    }
    if (patch.clearApiKey === true) next.apiKey = '';
    else if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) next.apiKey = patch.apiKey.trim();
    if (patch.workDir !== undefined) {
      const value = resolvePathInput(patch.workDir, 'Pasta de trabalho');
      try {
        if (value && existsSync(value) && !statSync(value).isDirectory()) {
          throw httpError('A pasta de trabalho aponta para um arquivo.', 400);
        }
      } catch (err) {
        if (err.status) throw err;
      }
      next.workDir = value || '';
    }
    if (patch.backupDir !== undefined) {
      next.backupDir = resolvePathInput(patch.backupDir, 'Pasta de backup') || '';
    }
    if (patch.options && typeof patch.options === 'object') {
      next.options = sanitizeOptions(patch.options, prev.options);
    }
    if (next.backupDir) {
      const workDir = next.workDir ? normalizeDir(next.workDir) : join(immichDir, 'work');
      const problem = validateBackupDir(next.backupDir, workDir);
      if (problem) throw httpError(problem, 400);
    }
    config = next;
    await mkdir(immichDir, { recursive: true });
    const tmp = `${configFile}.tmp`;
    await writeFile(tmp, JSON.stringify(config, null, 1), 'utf8');
    await rename(tmp, configFile);
    return publicConfig();
  }

  /* ------------------------------------------------------------ cliente */

  function requireConnectionValues(serverUrl, apiKey) {
    const url = String(serverUrl ?? config.serverUrl ?? '').trim();
    if (!url) throw httpError('Informe a URL do Immich.', 400);
    const key = String(apiKey ?? '').trim() || config.apiKey;
    if (!key) throw httpError('Informe a chave de API do Immich (Account Settings → API Keys).', 400);
    return { url, key };
  }

  function makeClient({ serverUrl, apiKey } = {}) {
    const { url, key } = requireConnectionValues(serverUrl, apiKey);
    try {
      return createImmichClient({ serverUrl: url, apiKey: key });
    } catch (err) {
      if (err instanceof ImmichError) throw httpError(err.message, 400);
      throw err;
    }
  }

  function withStatus(err) {
    if (err instanceof StoppedError) return err;
    if (err instanceof ImmichError) {
      if (!err.status || err.status >= 500) err.status = err.status || 502;
      return err;
    }
    return err;
  }

  async function refreshServerInfo(client, { user = false } = {}) {
    try {
      const version = await client.getVersion();
      const previous = session.server || {};
      const detected = version ? (version.major <= 2 ? 'replace' : 'copy') : null;
      session.server = {
        ...previous,
        version,
        strategy: detected || previous.strategy || null,
        serverUrl: client.baseUrl,
        checkedAt: Date.now(),
        ...(user ? { user: await client.getMe() } : {}),
      };
      return session.server;
    } catch (err) {
      throw withStatus(err);
    }
  }

  function strategyInfo() {
    const server = session.server || {};
    const detected = server.strategy || (server.version ? (server.version.major <= 2 ? 'replace' : 'copy') : null);
    const chosen = resolveStrategy({ preferred: config.options.replaceStrategy, version: server.version });
    return {
      serverVersion: server.version || null,
      user: server.user || null,
      detected,
      chosen,
      replaceSupported: chosen === 'replace',
      warning: chosen === 'copy' ? COPY_WARNING : null,
      checkedAt: server.checkedAt || null,
    };
  }

  async function test({ serverUrl, apiKey } = {}) {
    const client = makeClient({ serverUrl, apiKey });
    try {
      const [version, user] = await Promise.all([client.getVersion(), client.getMe()]);
      if (!version) throw httpError('O Immich não informou a versão do servidor.', 502);
      const detected = version.major <= 2 ? 'replace' : 'copy';
      session.server = {
        version, user, strategy: detected, serverUrl: client.baseUrl, checkedAt: Date.now(),
      };
      await saveSession(true);
      return { ok: true, serverUrl: client.baseUrl, version, user, ...strategyInfo() };
    } catch (err) {
      throw withStatus(err);
    }
  }

  /* ------------------------------------------------------------- tarefas */

  function publicTask(task) {
    return {
      id: task.id,
      name: task.name,
      size: task.size ?? 0,
      durationMs: task.durationMs ?? null,
      fileCreatedAt: task.fileCreatedAt || null,
      fileModifiedAt: task.fileModifiedAt || null,
      status: task.status || 'pending',
      failedPhase: task.failedPhase || null,
      crf: task.crf ?? null,
      vmaf: task.vmaf ?? null,
      vmafTarget: task.vmafTarget ?? null,
      estimatedBytes: task.estimatedBytes ?? null,
      predictedPercent: task.estimatedBytes && task.size
        ? (1 - task.estimatedBytes / task.size) * 100
        : null,
      source: task.source || null,
      encoded: task.encoded || null,
      backup: task.backup || null,
      replace: task.replace || null,
      reason: task.reason || null,
      error: task.error || null,
      missing: Boolean(task.missing),
      progress: task.progress || null,
      updatedAt: task.updatedAt || null,
    };
  }

  function findTask(id) {
    return session.assets.find((task) => task.id === id) || null;
  }

  function isEligible(task, phase, { reanalyze = false } = {}) {
    if (!task || task.missing) return false;
    if (phase === 'analyze') {
      return task.status === 'pending'
        || (task.status === 'failed' && task.failedPhase === 'analyze')
        || (reanalyze && (task.status === 'analyzed' || task.status === 'no-gain'));
    }
    if (phase === 'convert') {
      return task.status === 'analyzed' || (task.status === 'failed' && task.failedPhase === 'convert');
    }
    if (phase === 'replace') {
      return task.status === 'verified' || (task.status === 'failed' && task.failedPhase === 'replace');
    }
    return false;
  }

  function eligibleTasks(phase, options = {}) {
    return session.assets.filter((task) => isEligible(task, phase, options));
  }

  // Status de cada tarefa que contam como "já passou" da fase.
  const PHASE_DONE = {
    analyze: (task) => ['analyzed', 'no-gain', 'skipped', 'converting', 'verified', 'replacing', 'replaced'].includes(task.status)
      || (task.status === 'failed' && task.failedPhase !== 'analyze'),
    convert: (task) => ['verified', 'replacing', 'replaced'].includes(task.status)
      || (task.status === 'failed' && task.failedPhase === 'convert'),
    replace: (task) => task.status === 'replaced'
      || (task.status === 'failed' && task.failedPhase === 'replace'),
  };

  /**
   * Universo da fase: todos os vídeos da base (não ausentes) que participam
   * dela, já concluídos inclusive — não só os faltantes. Serve de total do
   * donut e de fallback quando a sessão não tem `phaseRun` (sessões antigas).
   */
  function phaseScopeIds(phase) {
    const tasks = session.assets.filter((task) => task && !task.missing);
    if (phase === 'analyze') {
      return tasks
        .filter((task) => ['pending', 'analyzing', 'analyzed', 'no-gain', 'skipped', 'converting', 'verified', 'replacing', 'replaced'].includes(task.status)
          || task.status === 'failed')
        .map((task) => task.id);
    }
    if (phase === 'convert') {
      return tasks
        .filter((task) => ['analyzed', 'converting', 'verified', 'replacing', 'replaced'].includes(task.status)
          || (task.status === 'failed' && task.failedPhase === 'convert'))
        .map((task) => task.id);
    }
    return tasks
      .filter((task) => ['verified', 'replacing', 'replaced'].includes(task.status)
        || (task.status === 'failed' && task.failedPhase === 'replace'))
      .map((task) => task.id);
  }

  /**
   * Progresso da etapa atual (ou da última etapa executada): usa a lista da
   * fase (`session.phaseRun`), que tem o universo da base inteira, conta as
   * tarefas concluídas e soma o andamento dos arquivos em execução. Sem lista
   * salva e com fase ativa (pausada), cai no cálculo pelos status. Devolve
   * null quando nenhuma fase rodou ainda.
   */
  function phaseProgress() {
    const pr = session.phaseRun;
    const phase = session.activePhase || pr?.phase || null;
    if (!phase) return null;
    // Une a lista salva com o universo atual da fase: sessões gravadas por
    // versões antigas (só a fila) passam a mostrar a base inteira na hora.
    const ids = [...new Set([
      ...(Array.isArray(pr?.ids) ? pr.ids : []),
      ...phaseScopeIds(phase),
    ])];
    if (!ids.length) return null;
    const isDone = PHASE_DONE[phase];
    let done = 0;
    let partial = 0;
    let active = 0;
    for (const id of ids) {
      const task = findTask(id);
      if (!task) continue;
      if (isDone(task)) { done++; continue; }
      if (task.status === IN_PROGRESS[phase]) {
        active++;
        partial += Math.max(0, Math.min(100, Number(task.progress?.percent) || 0)) / 100;
      }
    }
    const total = ids.length;
    let percent = total ? Math.round(((done + partial) / total) * 100) : 0;
    if (done < total) percent = Math.min(99, percent);
    percent = Math.max(0, Math.min(100, percent));
    return { phase, percent, done, total, active, finished: session.runState === 'idle' && done >= total };
  }

  function overview({ logSince = 0 } = {}) {
    const p = pathsNow();
    const backupProblem = p.backupDir ? validateBackupDir(p.backupDir, p.workDir) : null;
    return {
      runState: session.runState,
      activePhase: session.activePhase,
      pauseRequested: Boolean(run.pauseRequested),
      progress: phaseProgress(),
      active: [...run.active.entries()].map(([id, phase]) => ({ id, phase })),
      updatedAt: session.updatedAt,
      summary: C.immichSummary(session.assets),
      server: strategyInfo(),
      config: publicConfig(),
      paths: {
        workDir: p.workDir,
        backupDir: p.backupDir,
        backupConfigured: Boolean(p.backupDir),
        backupError: backupProblem,
      },
      options: config.options,
      eligibility: {
        analyze: eligibleTasks('analyze').length,
        convert: eligibleTasks('convert').length,
        replace: eligibleTasks('replace').length,
      },
      failedByPhase: {
        analyze: session.assets.filter((t) => t.status === 'failed' && t.failedPhase === 'analyze').length,
        convert: session.assets.filter((t) => t.status === 'failed' && t.failedPhase === 'convert').length,
        replace: session.assets.filter((t) => t.status === 'failed' && t.failedPhase === 'replace').length,
      },
      log: logLines.filter((entry) => entry.seq > Number(logSince)).slice(-800),
      logSeq,
    };
  }

  /* ------------------------------------------------------------- listagem */

  async function scan() {
    if (run.loop) throw httpError('Há uma fase em execução. Cancele ou espere terminar antes de listar de novo.', 409);
    const client = makeClient();
    await refreshServerInfo(client);
    let items;
    try {
      items = await client.listVideos();
    } catch (err) {
      throw withStatus(err);
    }
    const now = nowIso();
    const byId = new Map(session.assets.map((task) => [task.id, task]));
    const newAssetIds = new Set();
    for (const task of session.assets) {
      if (task.replace?.newAssetId) newAssetIds.add(task.replace.newAssetId);
    }

    let added = 0;
    let reset = 0;
    const seen = new Set();
    for (const item of items) {
      if (!item?.id || newAssetIds.has(item.id)) continue;
      seen.add(item.id);
      const size = Number(item.exifInfo?.fileSizeInByte ?? item.fileSizeInByte) || 0;
      const durationMs = C.parseImmichDuration(item.duration);
      const name = item.originalFileName || basename(String(item.originalPath || '')) || `${item.id}.mp4`;
      const fields = {
        name,
        durationMs,
        fileCreatedAt: item.fileCreatedAt || null,
        fileModifiedAt: item.fileModifiedAt || null,
        checksum: item.checksum || null,
        serverSize: size,
        missing: false,
      };
      const existing = byId.get(item.id);
      if (!existing) {
        const task = {
          id: item.id,
          ...fields,
          size,
          status: 'pending',
          failedPhase: null,
          crf: null,
          vmaf: null,
          vmafTarget: null,
          estimatedBytes: null,
          analysis: null,
          source: null,
          encoded: null,
          backup: null,
          replace: null,
          reason: null,
          error: null,
          progress: null,
          createdAt: now,
          updatedAt: now,
        };
        session.assets.push(task);
        byId.set(task.id, task);
        added++;
        continue;
      }
      if (existing.status === 'replaced') {
        // O item já foi substituído: mantém o tamanho original (é o que o
        // relatório de economia usa) e só atualiza o que o servidor informa.
        existing.serverSize = size;
        existing.checksum = fields.checksum || existing.checksum;
        existing.missing = false;
        existing.updatedAt = now;
        continue;
      }
      const changed = (existing.checksum && fields.checksum && !checksumEquals(existing.checksum, fields.checksum))
        || (existing.size && size && existing.size !== size);
      const hadProgress = existing.status !== 'pending' || existing.crf !== null;
      Object.assign(existing, fields);
      if (!existing.size) existing.size = size;
      existing.updatedAt = now;
      if (changed && hadProgress) {
        // O arquivo mudou no Immich: análise e conversão antigas não valem mais.
        Object.assign(existing, {
          status: 'pending', failedPhase: null, crf: null, vmaf: null, vmafTarget: null, estimatedBytes: null,
          analysis: null, source: null, encoded: null, replace: null, reason: null, error: null,
          progress: null,
        });
        if (!existing.size) existing.size = size;
        reset++;
      }
    }

    let missing = 0;
    for (const task of session.assets) {
      if (seen.has(task.id)) continue;
      if (task.status === 'replaced') continue;
      if (!task.missing) {
        task.missing = true;
        task.updatedAt = now;
      }
      missing++;
    }
    session.assets.sort((a, b) => String(a.name).localeCompare(String(b.name), 'pt-BR', {
      numeric: true, sensitivity: 'base',
    }));
    if (added || reset) session.phaseRun = null;
    log('info', `Listagem do Immich: ${seen.size} vídeo(s); ${added} novo(s)${reset ? `, ${reset} redefinido(s) porque o arquivo mudou` : ''}${missing ? `, ${missing} não estão mais no servidor` : ''}.`);
    await saveSession(true);
    return { ...overview(), added, reset, missing, total: session.assets.length };
  }

  /* -------------------------------------------------------------- leitura */

  function assets({ offset = 0, limit = 100, status = '', q = '' } = {}) {
    const start = Math.max(0, Number(offset) || 0);
    const max = Math.min(1000, Math.max(1, Number(limit) || 100));
    const filter = String(status || '').trim();
    const query = String(q || '').trim().toLowerCase();
    const filtered = session.assets.filter((task) => {
      if (filter && task.status !== filter) return false;
      if (query && !`${task.name} ${task.id}`.toLowerCase().includes(query)) return false;
      return true;
    });
    return {
      total: session.assets.length,
      filtered: filtered.length,
      offset: start,
      limit: max,
      assets: filtered.slice(start, start + max).map(publicTask),
      summary: C.immichSummary(session.assets),
    };
  }

  function reportJson() {
    const rows = C.immichReportRows(session.assets);
    return {
      generatedAt: nowIso(),
      app: 'Codificador AV1',
      version: C.VERSION,
      server: strategyInfo(),
      options: config.options,
      summary: C.immichSummary(session.assets),
      rows,
    };
  }

  function reportCsv() {
    return C.immichCsv(C.immichReportRows(session.assets));
  }

  /* ------------------------------------------------ infraestrutura de execução */

  function killChild(child) {
    if (!child || child.__av1Killed) return;
    child.__av1Killed = true;
    const pid = child.pid;
    if (!pid) return;
    if (process.platform === 'win32') {
      try {
        spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
      } catch { /* cai no kill simples */ }
    }
    try { child.kill('SIGTERM'); } catch { /* já morreu */ }
    setTimeout(() => {
      try { if (!child.killed) child.kill('SIGKILL'); } catch { /* já morreu */ }
    }, 1500).unref?.();
  }

  function killChildren() {
    for (const child of [...run.children]) killChild(child);
  }

  function checkAbort() {
    if (run.abort || run.controller?.signal.aborted) throw new StoppedError();
  }

  function runSignal() {
    return run.controller?.signal;
  }

  /** Limite de threads agora: só com o PC em uso (Linux); ocioso = 0 (full). */
  function threadLimitNow() {
    if (process.platform !== 'linux') return 0;
    return effectiveThreadLimit(config.options, { busy: load.busy });
  }

  /** RAM livre e swap usada agora (/proc/meminfo), ou null se ilegível. */
  function readMemory() {
    try {
      const text = readFileSync('/proc/meminfo', 'utf8');
      const get = (key) => {
        const m = text.match(new RegExp(`^${key}:\\s+(\\d+)`, 'm'));
        return m ? Number(m[1]) : null;
      };
      const total = get('MemTotal');
      const avail = get('MemAvailable');
      if (!total || avail === null) return null;
      const swapTotal = get('SwapTotal') || 0;
      const swapFree = get('SwapFree') || 0;
      return {
        availRatio: avail / total,
        swapTotal,
        swapUsedRatio: swapTotal > 0 ? Math.max(0, swapTotal - swapFree) / swapTotal : 0,
      };
    } catch {
      return null;
    }
  }

  function setBusy(nowBusy, { ratio = 0, mem = null, reason = null } = {}) {
    if (load.busy === nowBusy) return;
    load.busy = nowBusy;
    const limit = threadLimitNow();
    if (nowBusy) {
      const why = reason === 'ram'
        ? `RAM livre ${Math.round((mem?.availRatio ?? 0) * 100)}%`
        : reason === 'swap'
          ? `swap ${Math.round((mem?.swapUsedRatio ?? 0) * 100)}% usada`
          : `${Math.round(ratio * 100)}% da CPU em outros processos`;
      log('info', `PC em uso (${why}): análise limitada a ${limit} thread(s). Volta ao máximo quando o PC ficar ocioso.`);
    } else {
      log('info', 'PC ocioso: análise volta a usar todos os núcleos.');
    }
    maybeRestartAnalysis();
  }

  /**
   * Troca o limite da análise em andamento encerrando o ab-av1 atual para o
   * mesmo arquivo recomeçar com o novo limite. Tem trava: só quando o limite
   * efetivo mudou, no máximo 1 vez por minuto e 2 vezes por arquivo; depois
   * disso o novo limite vale só a partir do próximo arquivo (sem reinícios
   * em série). O original baixado é reaproveitado.
   */
  function maybeRestartAnalysis() {
    if (run.phase !== 'analyze' || !run.loop || run.analyzingLimit === undefined) return;
    const limit = threadLimitNow();
    if (limit === run.analyzingLimit) return;
    if (run.analyzeRestarts >= LOAD_THRESHOLDS.maxRestartsPerFile) return;
    const now = Date.now();
    if (now - run.lastAnalyzeRestart < LOAD_THRESHOLDS.restartCooldownMs) return;
    run.analyzeRestarts++;
    run.lastAnalyzeRestart = now;
    log('info', `Limite de threads mudou (${run.analyzingLimit || 'sem limite'} → ${limit || 'sem limite'}): recomeçando o arquivo atual; os já analisados ficam.`);
    for (const child of [...run.encoders]) killChild(child);
  }

  /** Amostra CPU de fora + RAM/swap a cada 2 s e aplica histerese. */
  function sampleLoad() {
    try {
      const stats = new Map();
      for (const name of readdirSync('/proc')) {
        if (!/^\d+$/.test(name)) continue;
        try {
          const raw = readFileSync(`/proc/${name}/stat`, 'utf8');
          const close = raw.lastIndexOf(')');
          if (close < 0) continue;
          const f = raw.slice(close + 2).split(' ');
          stats.set(Number(name), {
            ppid: Number(f[1]),
            ticks: (Number(f[11]) || 0) + (Number(f[12]) || 0),
          });
        } catch { /* processo sumiu */ }
      }
      // Nossa árvore (serviço + ab-av1 + ffmpeg) é descontada: o encode não
      // pode contar como "PC em uso".
      const tree = new Set([process.pid]);
      let grew = true;
      while (grew) {
        grew = false;
        for (const [pid, s] of stats) {
          if (!tree.has(pid) && tree.has(s.ppid)) { tree.add(pid); grew = true; }
        }
      }
      let all = 0;
      let self = 0;
      for (const [pid, s] of stats) {
        all += s.ticks;
        if (tree.has(pid)) self += s.ticks;
      }
      if (load.prev) {
        const dAll = all - load.prev.all;
        const dSelf = self - load.prev.self;
        if (dAll > 0) {
          const cpuRatio = Math.max(0, dAll - dSelf) / dAll;
          const mem = readMemory();
          const reason = machinePressure({ cpuRatio, mem });
          const calm = machineCalm({ cpuRatio, mem });
          if (reason) { load.high++; load.low = 0; } else if (calm) { load.low++; load.high = 0; } else { load.high = 0; load.low = 0; }
          if (!load.busy && load.high >= LOAD_THRESHOLDS.enterSamples) {
            setBusy(true, { ratio: cpuRatio, mem, reason });
          } else if (load.busy && load.low >= LOAD_THRESHOLDS.exitSamples) {
            setBusy(false, { ratio: cpuRatio, mem });
          }
        }
      }
      load.prev = { all, self };
    } catch {
      load.prev = null;
    }
  }

  function startLoadMonitor() {
    if (process.platform !== 'linux' || load.timer) return;
    load.prev = null;
    load.timer = setInterval(sampleLoad, 2000);
    load.timer.unref?.();
  }

  function stopLoadMonitor() {
    if (load.timer) {
      clearInterval(load.timer);
      load.timer = null;
    }
    load.prev = null;
    load.busy = false;
    load.high = 0;
    load.low = 0;
  }

  /** Executa um comando externo, guardando o processo para poder interromper. */
  function runTracked(bin, args, { cwd = undefined, timeoutMs = 0, env = null, onLine = null, bucket = null } = {}) {
    return new Promise((resolvePromise) => {
      if (run.abort || run.controller?.signal.aborted) {
        resolvePromise({ ok: false, code: null, stdout: '', stderr: '', stopped: true });
        return;
      }
      let child;
      try {
        const launch = config.options.lowPriority === false
          ? { cmd: bin, args }
          : lowPriorityCommand(bin, args);
        child = spawn(launch.cmd, launch.args, {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          ...(cwd ? { cwd } : {}),
          ...(env ? { env } : {}),
        });
      } catch (err) {
        resolvePromise({ ok: false, code: null, stdout: '', stderr: err.message, error: err.message });
        return;
      }
      run.children.add(child);
      if (bucket) bucket.add(child);
      let stdout = '';
      let stderr = '';
      let settled = false;
      let pendingOut = '';
      let pendingErr = '';
      const emit = (text, stream) => {
        if (!onLine) return;
        for (const line of text.split(/\r?\n/)) {
          if (line.trim()) {
            try { onLine(line, stream); } catch { /* log nunca derruba o processo */ }
          }
        }
      };
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        run.children.delete(child);
        if (bucket) bucket.delete(child);
        resolvePromise(result);
      };
      const timer = timeoutMs > 0
        ? setTimeout(() => {
          killChild(child);
          finish({ ok: false, code: null, stdout, stderr: `${stderr}\ntempo esgotado`, timeout: true });
        }, timeoutMs)
        : null;
      child.stdout.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        stdout = (stdout + text).slice(-STDOUT_LIMIT);
        if (onLine) {
          const combined = pendingOut + text;
          const parts = combined.split(/\r?\n/);
          pendingOut = parts.pop() ?? '';
          for (const line of parts) if (line.trim()) { try { onLine(line, 'stdout'); } catch { /* nada */ } }
        }
      });
      child.stderr.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        stderr = (stderr + text).slice(-STDOUT_LIMIT);
        if (onLine) {
          const combined = pendingErr + text;
          const parts = combined.split(/\r?\n/);
          pendingErr = parts.pop() ?? '';
          for (const line of parts) if (line.trim()) { try { onLine(line, 'stderr'); } catch { /* nada */ } }
        }
      });
      child.on('error', (err) => finish({ ok: false, code: null, stdout, stderr: err.message, error: err.message }));
      child.on('close', (code, signal) => {
        if (pendingOut && onLine) emit(pendingOut, 'stdout');
        if (pendingErr && onLine) emit(pendingErr, 'stderr');
        const stopped = Boolean(run.abort || run.controller?.signal.aborted || child.__av1Killed);
        if (stopped) {
          finish({ ok: false, code, signal, stdout, stderr, stopped: true });
          return;
        }
        finish({ ok: code === 0, code, signal, stdout, stderr });
      });
    });
  }

  /** Roda o ab-av1 e traduz cada linha em evento do núcleo. */
  function runAbAv1(args, { cwd = undefined, onEvent = null } = {}) {
    return runTracked(resolvedEncoder, args, {
      cwd,
      bucket: run.encoders,
      onLine: (line) => {
        if (!onEvent) return;
        const event = C.parseLine(line);
        onEvent(event, line);
      },
    });
  }

  async function runFfmpeg(args, { cwd = undefined } = {}) {
    const result = await runTracked(resolvedFfmpeg, args, { cwd });
    if (result.stopped) throw new StoppedError();
    return result;
  }

  async function runFfprobeTool(bin, args, options) {
    return runTracked(bin, args, options);
  }

  async function probe(file) {
    checkAbort();
    const result = await probeMedia(resolvedFfprobe, file, { run: runFfprobeTool, timeoutMs: 0 });
    checkAbort();
    return result;
  }

  async function streamHashes(file, selector) {
    const result = await runFfmpeg([
      '-v', 'error', '-nostdin', '-i', file,
      '-map', selector, '-c', 'copy', '-f', 'streamhash', '-hash', 'sha256', '-',
    ]);
    if (!result.ok) throw new Error(`falha ao conferir as faixas (${selector}): ${errorFromResult(result)}`);
    return result.stdout.trim();
  }

  async function computeVmaf(distorted, reference, task) {
    checkAbort();
    const dir = join(pathsNow().tempDir, `vmaf-${randomBytes(6).toString('hex')}`);
    await mkdir(dir, { recursive: true });
    if (task) task.progress = { phase: 'verifying', percent: 72, text: 'Calculando VMAF do arquivo inteiro' };
    try {
      const cap = threadLimitNow();
      const threads = Math.max(1, Math.min(8, cpus().length, cap > 0 ? cap : 8));
      // Alinha quadro a quadro (N/FRAME_RATE) em vez de por PTS: MKV/MP4
      // podem ter instantes iniciais diferentes, e aí o PTS-STARTPTS comparava
      // quadros trocados e derrubava o VMAF sem o vídeo ter piorado.
      const align = 'settb=AVTB,setpts=N/FRAME_RATE/TB,format=yuv420p';
      const graph = `[0:v]${align}[d];[1:v]${align}[r];[d][r]libvmaf=n_threads=${threads}:log_fmt=json:log_path=vmaf.json`;
      const result = await runFfmpeg([
        '-hide_banner', '-nostdin', '-loglevel', 'error',
        '-i', distorted, '-i', reference,
        '-lavfi', graph, '-an', '-sn', '-f', 'null', '-',
      ], { cwd: dir });
      if (!result.ok) throw new Error(`VMAF: ${errorFromResult(result)}`);
      let data;
      try {
        data = JSON.parse(await readFile(join(dir, 'vmaf.json'), 'utf8'));
      } catch (err) {
        throw new Error(`VMAF: resultado não legível (${err.message})`);
      }
      const mean = Number(data?.pooled_metrics?.vmaf?.mean);
      if (!Number.isFinite(mean)) throw new Error('VMAF: resultado sem nota (pooled_metrics.vmaf.mean).');
      return { vmaf: mean, frames: Array.isArray(data.frames) ? data.frames.length : null };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Ajusta as datas do arquivo baixado para as datas do item no Immich. */
  async function applyAssetTimes(filePath, asset) {
    const created = Date.parse(asset?.fileCreatedAt || '');
    const modified = Date.parse(asset?.fileModifiedAt || asset?.fileCreatedAt || '');
    const createdDate = Number.isFinite(created) ? new Date(created) : new Date();
    const modifiedDate = Number.isFinite(modified) ? new Date(modified) : createdDate;
    try { await utimes(filePath, modifiedDate, modifiedDate); } catch { /* cosmético */ }
    if (process.platform === 'win32') {
      try {
        await runTracked('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_TIMES_SCRIPT], {
          timeoutMs: 20000,
          env: {
            ...process.env,
            AV1_META_PATH: resolve(filePath),
            AV1_META_BIRTH: createdDate.toISOString(),
            AV1_META_MTIME: modifiedDate.toISOString(),
            AV1_META_ATIME: modifiedDate.toISOString(),
          },
        });
      } catch { /* data de criação do Windows é best-effort */ }
    }
    return modifiedDate;
  }

  async function setProgress(task, progress) {
    task.progress = progress;
    task.updatedAt = nowIso();
    await saveSession();
  }

  async function markFailed(task, phase, message) {
    task.status = 'failed';
    task.failedPhase = phase;
    task.error = String(message || 'erro desconhecido').slice(0, 1200);
    task.progress = null;
    task.updatedAt = nowIso();
    log('error', `[${PHASE_LABEL[phase]}] ${task.name}: ${task.error}`, task.id);
    await saveSession(true);
  }

  /* ------------------------------------------------------------- análise */

  function originalPathFor(task) {
    return join(pathsNow().originalsDir, `${task.id}-${safeFileName(task.name)}`);
  }

  function crfSearchOptions(options) {
    return {
      ...options,
      mode: 'analyze',
      // 100% = só recusa CRF que ficaria maior que o original; o corte por
      // economia mínima é decidido aqui, com o tamanho real do arquivo.
      maxEncodedPercent: 100,
      cache: false,
      minCrf: null,
      maxCrf: null,
      // campos opcionais que o buildArgs só ignora quando são null/falsy
      sampleEvery: null,
      scd: null,
      thorough: false,
      crfIncrement: null,
      referenceVfilter: '',
      encInput: [],
      verbose: 0,
      audio: 'copy',
      videoOnly: false,
      downmix: false,
    };
  }

  async function analyzeTask(task) {
    const options = config.options;
    const targetVmaf = effectiveVmafTarget(task, options);
    const client = makeClient();
    const originalPath = originalPathFor(task);
    task.status = 'analyzing';
    task.failedPhase = null;
    task.error = null;
    task.reason = null;
    task.progress = { phase: 'analyzing', percent: 0, text: 'Baixando o original' };
    task.updatedAt = nowIso();
    run.analyzeRestarts = 0;
    await saveSession(true);
    log('info', `[análise] ${task.name}: baixando o original...`, task.id);
    try {
      const asset = await client.getAsset(task.id, { signal: runSignal() });
      checkAbort();
      if (!asset || asset.isTrashed) throw new Error('O vídeo não está mais disponível no Immich (ou está na lixeira). Nada foi alterado.');
      const checksum = asset.checksum || task.checksum;
      if (!checksum) throw new Error('O Immich não informou o checksum do arquivo.');
      const download = await client.downloadOriginal(task.id, originalPath, {
        expectedChecksum: checksum,
        signal: runSignal(),
        onProgress: (bytes, total) => {
          task.progress = {
            phase: 'analyzing',
            percent: total ? Math.max(1, Math.round((bytes / total) * 8)) : 2,
            text: 'Baixando o original',
          };
          saveSession();
        },
      });
      checkAbort();
      await applyAssetTimes(originalPath, asset);
      const sourceProbe = await probe(originalPath);
      const video = (sourceProbe.streams || []).find((s) => s.codec_type === 'video');
      const realSize = download.bytes;
      task.source = {
        codec: video?.codec_name || null,
        width: video?.width || null,
        height: video?.height || null,
        duration: Number(sourceProbe.format?.duration) || (task.durationMs ? task.durationMs / 1000 : null),
        bytes: realSize,
        audioStreams: (sourceProbe.streams || []).filter((s) => s.codec_type === 'audio').length,
        subtitleStreams: (sourceProbe.streams || []).filter((s) => s.codec_type === 'subtitle').length,
      };
      task.analyzedChecksum = checksumToBase64(checksum);
      if (!task.size) task.size = realSize;
      if (!video) throw new Error('O arquivo não tem faixa de vídeo.');
      if (realSize <= 0) throw new Error('O original baixado está vazio.');
      if (String(video.codec_name || '').toLowerCase() === 'av1') {
        Object.assign(task, {
          status: 'skipped', reason: 'O vídeo já está em AV1.', crf: null, vmaf: null,
          estimatedBytes: null, analysis: null, progress: null, updatedAt: nowIso(),
        });
        log('info', `[análise] ${task.name}: já está em AV1; pulado.`, task.id);
        await saveSession(true);
        return;
      }
      // O limite de threads segue o uso do PC: se ele mudar no meio do
      // arquivo (jogo abriu/fechou), o ab-av1 atual é encerrado e o mesmo
      // arquivo recomeça com o novo limite (o original já baixado fica).
      let state;
      let noCrf = false;
      let result;
      for (let attempt = 0; ; attempt++) {
        const limit = threadLimitNow();
        const args = threadLimitArgs(
          C.buildArgs({ mode: 'analyze', input: originalPath, options: crfSearchOptions({ ...options, minVmaf: targetVmaf }) }),
          { ...options, maxThreads: limit },
          { vmaf: true },
        );
        log('info', `[análise] ${task.name}: procurando o CRF para VMAF ${targetVmaf}${limit > 0 ? ` (limite de ${limit} thread(s) enquanto o PC está em uso)` : ' (todos os núcleos)'}...`, task.id);
        state = C.createFileState({
          path: originalPath, name: task.name, size: realSize, duration: task.source.duration,
        });
        noCrf = false;
        run.analyzingLimit = limit;
        result = await runAbAv1(args, {
          onEvent: (event) => {
            if (event.type === 'no-crf') noCrf = true;
            C.reduceEvent(state, event);
            if (['sample-start', 'sample-result', 'sample-progress', 'crf-result'].includes(event.type)) {
              const text = event.type === 'crf-result'
                ? `CRF ${event.crf} · VMAF ${event.vmaf}`
                : `Testando CRFs (amostra ${event.index || '?'} de ${event.total || '?'})`;
              task.progress = { phase: 'analyzing', percent: Math.min(95, Math.max(8, Math.round(state.progress || 8))), text };
              saveSession();
            }
          },
        });
        const aborted = run.abort || run.pauseRequested || run.controller?.signal.aborted || !run.loop;
        if (result.stopped) {
          if (aborted) throw new StoppedError();
          // Encerrado para trocar o limite de threads: recomeça este arquivo.
          task.progress = { phase: 'analyzing', percent: 4, text: 'Ajustando o uso do PC; recomeçando este arquivo' };
          saveSession();
          continue;
        }
        break;
      }
      const combined = `${result.stderr || ''}\n${result.stdout || ''}`;
      if (noCrf || /suitable crf/i.test(combined)) {
        Object.assign(task, {
          status: 'no-gain', crf: null, vmaf: null, estimatedBytes: null, analysis: null, progress: null,
          reason: `Não há CRF que atinja VMAF ${targetVmaf} e fique menor que o original.`,
          updatedAt: nowIso(),
        });
        log('info', `[análise] ${task.name}: sem ganho — ${task.reason}`, task.id);
        await saveSession(true);
        return;
      }
      if (!result.ok) throw new Error(errorFromResult(result));
      if (state.crf === null || state.crf === undefined) throw new Error('O ab-av1 não informou o CRF escolhido.');
      const predicted = state.predictedBytes ?? null;
      const predictedSavedPercent = predicted ? (1 - predicted / realSize) * 100 : null;
      Object.assign(task, {
        crf: state.crf,
        vmaf: state.vmaf,
        estimatedBytes: predicted,
        analyzedChecksum: checksumToBase64(checksum),
        analysis: { crf: state.crf, vmaf: state.vmaf, vmafTarget, predictedBytes: predicted, predictedSavedPercent, at: nowIso() },
        progress: null,
        updatedAt: nowIso(),
      });
      if (predicted !== null && predicted > 0) {
        if (predicted >= realSize) {
          task.status = 'no-gain';
          task.reason = `A previsão (${C.formatBytes(predicted)}) não é menor que o original (${C.formatBytes(realSize)}).`;
          log('info', `[análise] ${task.name}: sem ganho — ${task.reason}`, task.id);
          await saveSession(true);
          return;
        }
        if (predictedSavedPercent < options.minSavingsPercent) {
          task.status = 'no-gain';
          task.reason = `Economia prevista de ${predictedSavedPercent.toFixed(1)}% abaixo do mínimo (${options.minSavingsPercent}%).`;
          log('info', `[análise] ${task.name}: sem ganho — ${task.reason}`, task.id);
          await saveSession(true);
          return;
        }
      }
      task.status = 'analyzed';
      task.reason = null;
      log('info', `[análise] ${task.name}: CRF ${state.crf}, VMAF ${state.vmaf}${predicted ? `, previsto ${C.formatBytes(predicted)} (${predictedSavedPercent.toFixed(1)}% menor)` : ''}.`, task.id);
      await saveSession(true);
    } finally {
      run.analyzingLimit = undefined;
      await rm(originalPath, { force: true }).catch(() => {});
      await rm(`${originalPath}.part`, { force: true }).catch(() => {});
    }
  }

  /* ----------------------------------------------------------- conversão */

  function encodeArgs({ input, output, crf, options }) {
    const args = ['encode', '-i', String(input), '-o', String(output), '--crf', String(crf)];
    if (options.encoder && options.encoder !== 'libsvtav1') args.push('--encoder', options.encoder);
    if (options.preset !== null && options.preset !== undefined && options.preset !== '') {
      args.push('--preset', String(options.preset));
    }
    if (options.pixFormat) args.push('--pix-format', options.pixFormat);
    if (options.keyint) args.push('--keyint', String(options.keyint));
    if (options.vfilter) args.push('--vfilter', options.vfilter);
    for (const arg of options.svt || []) args.push('--svt', arg);
    for (const arg of options.enc || []) args.push('--enc', arg);
    return threadLimitArgs(args, { ...options, maxThreads: threadLimitNow() });
  }

  /** Conferências baratas (sem decodificar): codec, tamanho, faixas, duração. */
  function mediaChecks({ sourceProbe, targetProbe, sourceBytes, targetBytes, options }) {
    const failures = [];
    const sourceStreams = sourceProbe.streams || [];
    const targetStreams = targetProbe.streams || [];
    const srcVideo = sourceStreams.find((s) => s.codec_type === 'video');
    const tgtVideo = targetStreams.find((s) => s.codec_type === 'video');
    if (!tgtVideo) failures.push('o arquivo convertido não tem faixa de vídeo');
    else {
      if (String(tgtVideo.codec_name || '').toLowerCase() !== 'av1') {
        failures.push(`o vídeo convertido está em ${tgtVideo.codec_name || '?'}, não em AV1`);
      }
      const sw = Number(srcVideo?.width);
      const sh = Number(srcVideo?.height);
      const tw = Number(tgtVideo.width);
      const th = Number(tgtVideo.height);
      const rotated = isQuarterTurn(srcVideo);
      const sameSize = (tw === sw && th === sh) || (rotated && tw === sh && th === sw);
      if (sw && sh && !sameSize) failures.push(`a resolução mudou (${sw}x${sh} → ${tw}x${th})`);
    }
    const sd = Number(sourceProbe.format?.duration);
    const td = Number(targetProbe.format?.duration);
    const tolerance = Math.max(0.3, Math.min(1, (sd || 0) * 0.01));
    if (sd && td && Math.abs(sd - td) > tolerance) {
      failures.push(`a duração mudou (${sd.toFixed(2)}s → ${td.toFixed(2)}s)`);
    }
    for (const type of ['audio', 'subtitle']) {
      const label = type === 'audio' ? 'áudio' : 'legenda';
      const src = sourceStreams.filter((s) => s.codec_type === type);
      const tgt = targetStreams.filter((s) => s.codec_type === type);
      if (src.length !== tgt.length) {
        failures.push(`o número de faixas de ${label} mudou (${src.length} → ${tgt.length})`);
        continue;
      }
      for (let i = 0; i < src.length; i++) {
        const a = src[i];
        const b = tgt[i];
        if (String(a.codec_name || '') !== String(b.codec_name || '')) {
          failures.push(`faixa de ${label} ${i + 1}: codec ${a.codec_name} → ${b.codec_name}`);
        }
        if (type === 'audio') {
          if (Number(a.channels) !== Number(b.channels) || Number(a.sample_rate) !== Number(b.sample_rate)) {
            failures.push(`faixa de áudio ${i + 1}: canais ou taxa de amostragem mudaram`);
          }
        }
      }
    }
    if (!(targetBytes > 0)) failures.push('o arquivo convertido está vazio');
    let noGain = null;
    if (!failures.length && targetBytes >= sourceBytes) {
      noGain = `O arquivo convertido (${C.formatBytes(targetBytes)}) não ficou menor que o original (${C.formatBytes(sourceBytes)}).`;
    }
    if (!failures.length && !noGain) {
      const savedPercent = (1 - targetBytes / sourceBytes) * 100;
      const min = Number(options.minSavingsPercent) || 0;
      if (savedPercent < min) {
        noGain = `Economia de ${savedPercent.toFixed(1)}% abaixo do mínimo (${min}%).`;
      }
    }
    return { failures, noGain };
  }

  /**
   * Verificação pós-conversão. Só devolve ok:true quando TODAS as conferências
   * passam: metadados, datas, hash das faixas copiadas, decodificação completa
   * e VMAF do arquivo inteiro >= alvo − 0,5.
   */
  async function verifyEncoded({ task, originalPath, encodedPath, options, sourceProbe, sourceBytes }) {
    checkAbort();
    const targetVmaf = effectiveVmafTarget(task, options);
    const targetProbe = await probe(encodedPath);
    const targetInfo = await stat(encodedPath);
    const targetBytes = targetInfo.size;
    const quick = mediaChecks({ sourceProbe, targetProbe, sourceBytes, targetBytes, options });
    if (quick.failures.length) return { ok: false, vmafTooLow: false, vmaf: null, failures: quick.failures };
    if (quick.noGain) return { ok: false, noGain: quick.noGain, bytes: targetBytes, vmaf: null, failures: [] };

    const failures = [];
    const checks = {
      codec: 'av1',
      resolution: true,
      duration: true,
      streams: true,
      size: {
        sourceBytes,
        targetBytes,
        savedPercent: (1 - targetBytes / sourceBytes) * 100,
      },
      metadata: false,
      timestamps: false,
      decode: false,
      audioHash: false,
      subtitleHash: false,
      vmaf: null,
    };

    // 1) metadados (tags globais, tags de faixa e capítulos)
    const meta = C.verifyMetadataPreserved(sourceProbe, targetProbe);
    if (!meta.ok) {
      const parts = [];
      if (meta.missingGlobal.length) parts.push(`tags ausentes: ${meta.missingGlobal.join(', ')}`);
      if (meta.mismatchedGlobal.length) parts.push(`tags diferentes: ${meta.mismatchedGlobal.map((m) => m.key).join(', ')}`);
      if (meta.missingStream.length) parts.push(`tags de faixa ausentes: ${meta.missingStream.map((m) => `${m.stream}[${m.ordinal}]:${m.key}`).join(', ')}`);
      if (meta.mismatchedStream.length) parts.push(`tags de faixa diferentes: ${meta.mismatchedStream.map((m) => `${m.stream}[${m.ordinal}]:${m.key}`).join(', ')}`);
      if (!meta.chapters.ok) parts.push(`capítulos (${meta.chapters.actual}/${meta.chapters.expected})`);
      failures.push(`metadados do original não foram preservados (${parts.join('; ')})`);
    } else {
      checks.metadata = true;
    }

    // 2) datas do arquivo (modificação igual à do original)
    const srcMtime = (await stat(originalPath)).mtimeMs;
    if (Math.abs(srcMtime - targetInfo.mtimeMs) > 2000) {
      failures.push('a data de modificação do arquivo convertido é diferente da do original');
    } else {
      checks.timestamps = true;
    }

    // 3) faixas copiadas (áudio e legenda) têm de ser idênticas às do original
    const countOf = (data, type) => (data.streams || []).filter((s) => s.codec_type === type).length;
    for (const [type, label, selector, key] of [
      ['audio', 'áudio', '0:a?', 'audioHash'],
      ['subtitle', 'legenda', '0:s?', 'subtitleHash'],
    ]) {
      if (!countOf(sourceProbe, type)) {
        checks[key] = true;
        continue;
      }
      const expected = await streamHashes(originalPath, selector);
      const actual = await streamHashes(encodedPath, selector);
      if (expected && expected === actual) checks[key] = true;
      else failures.push(`as faixas de ${label} não são idênticas às do original (hash diferente)`);
    }

    // 4) decodificação completa do vídeo
    task.progress = { phase: 'verifying', percent: 62, text: 'Decodificando o arquivo inteiro' };
    await saveSession();
    const decode = await runFfmpeg([
      '-v', 'error', '-xerror', '-nostdin', '-i', encodedPath, '-map', '0:v:0', '-f', 'null', '-',
    ]);
    if (!decode.ok) failures.push(`a decodificação do vídeo falhou: ${errorFromResult(decode)}`);
    else checks.decode = true;

    if (failures.length) return { ok: false, vmafTooLow: false, vmaf: null, failures, checks };

    // 5) VMAF do arquivo inteiro contra o original
    const { vmaf } = await computeVmaf(encodedPath, originalPath, task);
    checks.vmaf = vmaf;
    const minAccepted = targetVmaf - 0.5;
    if (!(vmaf >= minAccepted)) {
      return {
        ok: false,
        vmafTooLow: true,
        vmaf,
        failures: [`VMAF conferido ${vmaf.toFixed(2)} abaixo do alvo ${targetVmaf} (mínimo aceito ${minAccepted.toFixed(2)})`],
        checks,
      };
    }
    return { ok: true, vmaf, failures: [], checks };
  }

  async function convertTask(task) {
    const options = config.options;
    const targetVmaf = effectiveVmafTarget(task, options);
    const client = makeClient();
    const originalPath = originalPathFor(task);
    const tmpEncoded = join(pathsNow().tempDir, `${task.id}-encode.${C.immichTargetContainer({ originalName: task.name, preferred: options.container })}`);
    task.status = 'converting';
    task.failedPhase = null;
    task.error = null;
    task.reason = null;
    task.progress = { phase: 'converting', percent: 0, text: 'Baixando o original' };
    task.updatedAt = nowIso();
    await saveSession(true);
    try {
      const asset = await client.getAsset(task.id, { signal: runSignal() });
      checkAbort();
      if (!asset || asset.isTrashed) throw new Error('O vídeo não está mais disponível no Immich (ou está na lixeira). Nada foi alterado.');
      const expectedChecksum = task.analyzedChecksum || task.checksum;
      if (expectedChecksum && asset.checksum && !checksumEquals(asset.checksum, expectedChecksum)) {
        throw new Error('O arquivo no Immich mudou desde a análise (checksum diferente). Refaça a análise deste vídeo.');
      }
      log('info', `[conversão] ${task.name}: baixando o original para converter...`, task.id);
      await client.downloadOriginal(task.id, originalPath, {
        expectedChecksum: asset.checksum || expectedChecksum,
        signal: runSignal(),
        onProgress: (bytes, total) => {
          task.progress = {
            phase: 'converting',
            percent: total ? Math.max(1, Math.round((bytes / total) * 8)) : 2,
            text: 'Baixando o original',
          };
          saveSession();
        },
      });
      checkAbort();
      await applyAssetTimes(originalPath, asset);
      const sourceProbe = await probe(originalPath);
      const sourceBytes = (await stat(originalPath)).size;
      const sourceDuration = Number(sourceProbe.format?.duration)
        || (task.durationMs ? task.durationMs / 1000 : null)
        || task.source?.duration
        || null;
      const container = C.immichTargetContainer({ originalName: task.name, preferred: options.container, probe: sourceProbe });
      const finalName = `${C.stem(safeFileName(task.name))}.${container}`;
      const finalPath = join(pathsNow().encodedDir, `${task.id}-${finalName}`);
      const tmpPath = join(pathsNow().tempDir, `${task.id}-encode.${container}`);
      let crf = Number(task.analysis?.crf ?? task.crf);
      if (!Number.isFinite(crf)) throw new Error('A tarefa não tem CRF analisado. Rode a análise de novo.');

      for (let attempt = 0; attempt <= 2; attempt++) {
        checkAbort();
        await rm(tmpPath, { force: true }).catch(() => {});
        await rm(`${tmpPath}.part`, { force: true }).catch(() => {});
        const args = encodeArgs({ input: originalPath, output: tmpPath, crf, options });
        task.progress = { phase: 'converting', percent: 10, text: `Codificando (CRF ${crf}, tentativa ${attempt + 1})` };
        await saveSession();
        log('info', `[conversão] ${task.name}: codificando em ${container.toUpperCase()} com CRF ${crf}${attempt ? ` (tentativa ${attempt + 1})` : ''}...`, task.id);
        const state = C.createFileState({
          path: originalPath, name: task.name, size: sourceBytes, duration: sourceDuration,
        });
        const result = await runAbAv1(args, {
          onEvent: (event) => {
            C.reduceEvent(state, event);
            if (event.type === 'ffmpeg' && state.encodePercent !== null && state.encodePercent !== undefined) {
              task.progress = {
                phase: 'converting',
                percent: Math.min(88, Math.max(10, Math.round(10 + state.encodePercent * 0.58))),
                text: `Codificando (CRF ${crf})`,
              };
              saveSession();
            } else if (event.type === 'encode-start') {
              task.progress = { phase: 'converting', percent: 10, text: `Codificando (CRF ${crf})` };
              saveSession();
            }
          },
        });
        if (result.stopped) throw new StoppedError();
        if (!result.ok) throw new Error(`ab-av1 encode falhou: ${errorFromResult(result)}`);
        const encodedInfo = await stat(tmpPath).catch(() => null);
        if (!encodedInfo || encodedInfo.size === 0) throw new Error('O ab-av1 não gerou o arquivo convertido.');

        // metadados e datas do original aplicados no arquivo convertido
        task.progress = { phase: 'converting', percent: 92, text: 'Aplicando metadados do original' };
        await saveSession();
        const meta = await applyPreservedMetadata({
          source: originalPath,
          target: tmpPath,
          ffmpegPath: resolvedFfmpeg,
          ffprobePath: resolvedFfprobe,
          container,
          run: runFfprobeTool,
        });
        checkAbort();
        if (!meta.ok) throw new Error(`os metadados do original não foram aplicados: ${meta.error}`);

        // verificação completa
        task.progress = { phase: 'verifying', percent: 58, text: 'Conferindo codec, faixas e metadados' };
        await saveSession();
        const verified = await verifyEncoded({
          task, originalPath, encodedPath: tmpPath, options, sourceProbe, sourceBytes,
        });
        checkAbort();

        if (verified.noGain) {
          await rm(tmpPath, { force: true }).catch(() => {});
          Object.assign(task, {
            status: 'no-gain',
            crf,
            estimatedBytes: null,
            encoded: null,
            reason: verified.noGain,
            progress: null,
            updatedAt: nowIso(),
          });
          log('info', `[conversão] ${task.name}: sem ganho — ${verified.noGain}`, task.id);
          await saveSession(true);
          return;
        }
        if (!verified.ok) {
          await rm(tmpPath, { force: true }).catch(() => {});
          if (verified.vmafTooLow && attempt < 2) {
            const nextCrf = Math.max(1, Math.round((crf - 2) * 100) / 100);
            log('warn', `[conversão] ${task.name}: VMAF conferido ${Number(verified.vmaf).toFixed(2)} abaixo do alvo ${targetVmaf}; refazendo com CRF ${nextCrf}.`, task.id);
            crf = nextCrf;
            continue;
          }
          throw new Error(verified.failures.join('; ') || 'a verificação do arquivo convertido falhou');
        }

        // arquivo aprovado: move para a pasta de convertidos (rename atômico)
        await mkdir(pathsNow().encodedDir, { recursive: true });
        await rm(finalPath, { force: true }).catch(() => {});
        await rename(tmpPath, finalPath);
        const finalInfo = await stat(finalPath);
        const sha1 = await fileSha1(finalPath);
        const targetProbe = await probe(finalPath);
        task.crf = crf;
        task.encoded = {
          path: finalPath,
          name: finalName,
          container,
          bytes: finalInfo.size,
          duration: Number(targetProbe.format?.duration) || sourceDuration || null,
          vmaf: verified.vmaf,
          attempts: attempt + 1,
          sha1Hex: sha1.hex,
          sha1Base64: sha1.base64,
          at: nowIso(),
          verification: { ok: true, ...verified.checks },
        };
        task.status = 'verified';
        task.error = null;
        task.failedPhase = null;
        task.reason = null;
        task.progress = null;
        task.updatedAt = nowIso();
        const saved = verified.checks.size.savedPercent;
        log('info', `[conversão] ${task.name}: convertido e conferido — ${C.formatBytes(sourceBytes)} → ${C.formatBytes(finalInfo.size)} (${saved.toFixed(1)}% menor), VMAF ${Number(verified.vmaf).toFixed(2)}, metadados preservados.`, task.id);
        await saveSession(true);
        return;
      }
    } finally {
      await rm(originalPath, { force: true }).catch(() => {});
      await rm(`${originalPath}.part`, { force: true }).catch(() => {});
      await rm(tmpEncoded, { force: true }).catch(() => {});
      for (const ext of ['mp4', 'mkv', 'webm']) {
        await rm(join(pathsNow().tempDir, `${task.id}-encode.${ext}`), { force: true }).catch(() => {});
      }
    }
  }

  /* -------------------------------------------------------- substituição */

  /**
   * Garante o backup do original na pasta escolhida pelo usuário, com o
   * SHA-1 conferido contra o checksum do Immich (na transferência e de novo
   * no disco). Só retorna depois que o backup está salvo e registrado.
   */
  async function ensureBackup({ task, client, asset }) {
    const dir = join(pathsNow().backupDir, task.id);
    await mkdir(dir, { recursive: true });
    const fileName = safeFileName(task.name);
    const dest = join(dir, fileName);
    const expected = checksumToBase64(asset.checksum);
    if (!expected) throw new Error('O Immich não informou o checksum do original; não dá para garantir o backup.');
    let reused = false;
    const existing = await stat(dest).catch(() => null);
    if (existing && existing.isFile()) {
      const hash = await fileSha1(dest);
      if (checksumEquals(hash.base64, expected)) {
        reused = true;
      } else {
        // Backup antigo de outra versão do arquivo: não sobrescreve, guarda ao lado.
        const tag = hash.hex.slice(0, 8);
        const ext = extname(fileName);
        const stem = C.stem(fileName);
        let alt = join(dir, `${stem}.anterior-${tag}${ext}`);
        for (let n = 1; existsSync(alt); n++) alt = join(dir, `${stem}.anterior-${tag}-${n}${ext}`);
        await rename(dest, alt);
        log('warn', `[backup] ${task.name}: havia um backup antigo diferente; guardado como ${basename(alt)}.`, task.id);
      }
    }
    if (!reused) {
      log('info', `[backup] ${task.name}: salvando o original em ${dest}...`, task.id);
      const dl = await client.downloadOriginal(task.id, dest, {
        expectedChecksum: expected,
        signal: runSignal(),
        onProgress: (bytes, total) => {
          task.progress = {
            phase: 'replacing',
            percent: total ? 8 + Math.round((bytes / total) * 22) : 12,
            text: 'Baixando o backup do original',
          };
          saveSession();
        },
      });
      checkAbort();
      if (!checksumEquals(dl.sha1Base64, expected)) {
        throw new Error('O backup baixado não confere com o checksum do original. O Immich não foi alterado.');
      }
      const disk = await fileSha1(dest);
      if (!checksumEquals(disk.base64, expected)) {
        throw new Error('O backup gravado no disco não confere com o checksum do original. O Immich não foi alterado.');
      }
    }
    await applyAssetTimes(dest, asset);
    const info = await stat(dest);
    const backup = {
      path: dest,
      dir,
      fileName,
      sha1Base64: expected,
      bytes: info.size,
      originalName: task.name,
      fileCreatedAt: asset.fileCreatedAt || task.fileCreatedAt || null,
      fileModifiedAt: asset.fileModifiedAt || task.fileModifiedAt || null,
      checksumImmich: asset.checksum,
      deviceAssetId: asset.deviceAssetId || null,
      deviceId: asset.deviceId || null,
      savedAt: task.backup?.savedAt || nowIso(),
      reused,
    };
    await writeFile(join(dir, 'backup.json'), JSON.stringify(backup, null, 1), 'utf8');
    task.backup = backup;
    task.updatedAt = nowIso();
    await saveSession(true);
    log('info', reused
      ? `[backup] ${task.name}: backup já existente conferido (${C.formatBytes(info.size)}).`
      : `[backup] ${task.name}: backup salvo e conferido (${C.formatBytes(info.size)}).`, task.id);
    return backup;
  }

  async function finalizeReplaced(task, { strategy, newAssetId = null }) {
    const encoded = task.encoded || {};
    const encodedPath = encoded.path;
    const oldChecksum = task.backup?.sha1Base64 || task.analyzedChecksum || task.checksum || null;
    task.replace = {
      strategy,
      at: nowIso(),
      newAssetId: strategy === 'copy' ? newAssetId : null,
      oldChecksum,
      backupPath: task.backup?.path || null,
    };
    task.status = 'replaced';
    task.failedPhase = null;
    task.error = null;
    task.reason = null;
    task.progress = null;
    if (encoded.sha1Base64) {
      task.checksum = encoded.sha1Base64;
      task.serverSize = encoded.bytes ?? task.serverSize;
    }
    if (encodedPath) {
      await rm(encodedPath, { force: true }).catch(() => {});
      task.encoded = { ...encoded, path: null, cleanedAt: nowIso() };
    }
    task.updatedAt = nowIso();
    log('info', `[substituição] ${task.name}: concluída (${strategy === 'copy' ? `item novo ${newAssetId}, antigo na lixeira` : 'original trocado no mesmo item'}). Backup: ${task.backup?.path || 'não registrado'}.`, task.id);
    await saveSession(true);
  }

  /** Immich ≤ 2.x: PUT /api/assets/:id/original (mesmo id do item). */
  async function replaceInPlace({ task, client, asset, backup, version }) {
    const encoded = task.encoded;
    const major = Number(version?.major) || 2;
    const fields = {
      deviceAssetId: asset.deviceAssetId || backup.deviceAssetId || `av1-${task.id}`,
      deviceId: asset.deviceId || backup.deviceId || 'av1-encoder',
      fileCreatedAt: asset.fileCreatedAt || task.fileCreatedAt,
      fileModifiedAt: asset.fileModifiedAt || task.fileModifiedAt,
      duration: formatServerDuration(encoded.duration ?? task.source?.duration, major),
      filename: encoded.name,
    };
    const file = { path: encoded.path, filename: encoded.name, contentType: encodeContainerContentType(encoded.container) };
    task.progress = { phase: 'replacing', percent: 35, text: 'Enviando o arquivo convertido' };
    await saveSession();
    let putError = null;
    let sent = false;
    try {
      const response = await client.replaceOriginal(task.id, file, fields, {
        signal: runSignal(),
        onProgress: (bytes, total) => {
          task.progress = {
            phase: 'replacing',
            percent: total ? 35 + Math.round((bytes / total) * 45) : 50,
            text: 'Enviando o arquivo convertido',
          };
          saveSession();
        },
      });
      sent = true;
      log('info', `[substituição] ${task.name}: Immich respondeu '${response?.status || 'ok'}'. Conferindo o checksum no servidor...`, task.id);
    } catch (err) {
      if (err instanceof StoppedError || run.abort) throw new StoppedError();
      putError = err;
    }
    checkAbort();

    let after = null;
    let verifyError = null;
    try {
      after = await client.getAsset(task.id, { signal: runSignal() });
    } catch (err) {
      if (err instanceof StoppedError || run.abort) throw new StoppedError();
      verifyError = err;
    }
    if (verifyError) {
      throw new Error(
        `O envio ${sent ? 'foi feito' : 'não foi confirmado'}, mas não deu para conferir o resultado no Immich (${verifyError.message}). `
        + `O backup do original está em ${backup.path}. Rode a substituição de novo para conferir.`,
      );
    }
    if (after && checksumEquals(after.checksum, encoded.sha1Base64)) {
      await finalizeReplaced(task, { strategy: 'replace' });
      return;
    }
    // O servidor continua com o original: nada foi trocado.
    if (after && checksumEquals(after.checksum, backup.sha1Base64)) {
      throw new Error(
        `A substituição não foi concluída: ${putError?.message || 'o checksum no Immich não mudou'}. `
        + `O original está intacto no Immich e o backup está em ${backup.path}.`,
      );
    }
    // Estado inesperado: tenta restaurar o backup e confere.
    log('error', `[substituição] ${task.name}: o checksum no Immich depois do envio não confere; restaurando o backup...`, task.id);
    let restored = false;
    let restoreError = null;
    try {
      const backupFile = { path: backup.path, filename: task.name, contentType: contentTypeForName(task.name) };
      await client.replaceOriginal(task.id, backupFile, {
        deviceAssetId: fields.deviceAssetId,
        deviceId: fields.deviceId,
        fileCreatedAt: backup.fileCreatedAt || fields.fileCreatedAt,
        fileModifiedAt: backup.fileModifiedAt || fields.fileModifiedAt,
        duration: formatServerDuration(task.source?.duration, major),
        filename: task.name,
      }, { signal: runSignal() });
      const check = await client.getAsset(task.id, { signal: runSignal() });
      restored = Boolean(check && checksumEquals(check.checksum, backup.sha1Base64));
    } catch (err) {
      restoreError = err;
    }
    throw new Error(restored
      ? `A substituição não pôde ser conferida (${putError?.message || 'checksum divergente'}); o original foi restaurado no Immich a partir do backup.`
      : `A substituição ficou em estado incerto (${putError?.message || 'checksum divergente'}) e a restauração automática falhou`
        + `${restoreError ? `: ${restoreError.message}` : ''}. O backup do original está intacto em ${backup.path}; restaure-o pelo Immich antes de continuar.`);
  }

  /** Immich ≥ 3.x: item novo + cópia de vínculos + antigo para a lixeira. */
  async function replaceByCopy({ task, client, asset, backup, version }) {
    const encoded = task.encoded;
    const major = Number(version?.major) || 4;
    const encodedDuration = Number(encoded.duration) || (task.source?.duration ?? null)
      || ((C.parseImmichDuration(asset.duration) || 0) / 1000) || null;
    let newAssetId = task.replace?.newAssetId || null;
    if (newAssetId) {
      const existing = await client.getAsset(newAssetId, { signal: runSignal() }).catch(() => null);
      checkAbort();
      if (existing && !existing.isTrashed && checksumEquals(existing.checksum, encoded.sha1Base64)) {
        log('info', `[substituição] ${task.name}: reaproveitando o item novo ${newAssetId} enviado antes.`, task.id);
      } else {
        newAssetId = null;
        task.replace = null;
        await saveSession(true);
      }
    }
    if (!newAssetId) {
      task.progress = { phase: 'replacing', percent: 35, text: 'Enviando o convertido como item novo' };
      await saveSession();
      const fields = {
        fileCreatedAt: asset.fileCreatedAt || task.fileCreatedAt,
        fileModifiedAt: asset.fileModifiedAt || task.fileModifiedAt,
        duration: formatServerDuration(encodedDuration, major),
        filename: encoded.name,
        isFavorite: asset.isFavorite ? 'true' : 'false',
        ...(asset.visibility ? { visibility: asset.visibility } : {}),
      };
      const response = await client.uploadAsset(
        { path: encoded.path, filename: encoded.name, contentType: encodeContainerContentType(encoded.container) },
        fields,
        {
          headers: { 'x-immich-checksum': encoded.sha1Base64 },
          signal: runSignal(),
          onProgress: (bytes, total) => {
            task.progress = {
              phase: 'replacing',
              percent: total ? 35 + Math.round((bytes / total) * 35) : 45,
              text: 'Enviando o convertido como item novo',
            };
            saveSession();
          },
        },
      );
      checkAbort();
      newAssetId = response?.id || null;
      if (!newAssetId) {
        throw new Error(`O Immich não devolveu o id do item novo (HTTP ${response?.httpStatus ?? response?.status ?? '?'}). O original não foi tocado.`);
      }
      if (newAssetId === task.id) {
        throw new Error('O Immich devolveu o próprio item antigo como duplicata; nada foi alterado.');
      }
      // Registra o id novo ANTES de qualquer outra ação: se o PC desligar agora,
      // a retomada reaproveita este item em vez de enviar de novo.
      task.replace = { strategy: 'copy', newAssetId, at: nowIso(), oldChecksum: backup.sha1Base64 };
      await saveSession(true);
      log('info', `[substituição] ${task.name}: enviado como item novo ${newAssetId} (${response?.status || 'created'}).`, task.id);
      let uploaded = null;
      try {
        uploaded = await client.getAsset(newAssetId, { signal: runSignal() });
      } catch (err) {
        if (err instanceof StoppedError || run.abort) throw new StoppedError();
        throw new Error(`O item novo ${newAssetId} foi enviado, mas não deu para conferir o checksum (${err.message}). O original não foi tocado; rode a substituição de novo.`);
      }
      if (!uploaded || !checksumEquals(uploaded.checksum, encoded.sha1Base64)) {
        throw new Error(`O checksum do item novo (${newAssetId}) no Immich não confere com o convertido. O original não foi tocado.`);
      }
    }

    // Vínculos: se falhar, o antigo NÃO vai para a lixeira (a retomada tenta de novo).
    task.progress = { phase: 'replacing', percent: 78, text: 'Copiando álbuns, favoritos, links e pilha' };
    await saveSession();
    try {
      await client.copyAsset({ sourceId: task.id, targetId: newAssetId, signal: runSignal() });
    } catch (err) {
      if (err instanceof StoppedError || run.abort) throw new StoppedError();
      checkAbort();
      throw new Error(`Não foi possível copiar os vínculos (álbuns, favoritos, links) para o item novo: ${err.message}. O item antigo continua ativo no Immich.`);
    }
    // Tags, descrição e nota: melhor esforço (o Immich não copia pelo /assets/copy).
    const tagIds = Array.isArray(asset.tags) ? asset.tags.map((tag) => tag?.id).filter(Boolean) : [];
    if (tagIds.length) {
      try {
        await client.addTags(tagIds, [newAssetId], { signal: runSignal() });
      } catch (err) {
        checkAbort();
        log('warn', `[substituição] ${task.name}: as tags não puderam ser copiadas para o item novo (${err.message}); copie à mão se precisar.`, task.id);
      }
    }
    const patch = {};
    if (asset.description) patch.description = asset.description;
    if (asset.rating !== undefined && asset.rating !== null) patch.rating = asset.rating;
    if (Object.keys(patch).length) {
      try {
        await client.updateAsset(newAssetId, patch, { signal: runSignal() });
      } catch (err) {
        checkAbort();
        log('warn', `[substituição] ${task.name}: descrição/nota não foram copiadas para o item novo (${err.message}).`, task.id);
      }
    }

    // Antigo para a lixeira (não apaga de vez; o usuário esvazia quando quiser).
    task.progress = { phase: 'replacing', percent: 92, text: 'Mandando o item antigo para a lixeira' };
    await saveSession();
    const beforeTrash = await client.getAsset(task.id, { signal: runSignal() });
    checkAbort();
    if (!beforeTrash || beforeTrash.isTrashed !== true) {
      await client.trashAssets([task.id], { signal: runSignal() });
      checkAbort();
      const afterTrash = await client.getAsset(task.id, { signal: runSignal() }).catch(() => null);
      if (afterTrash && afterTrash.isTrashed !== true) {
        throw new Error('O item antigo não foi para a lixeira do Immich. O item novo já existe e está conferido; rode a substituição de novo.');
      }
    }
    await finalizeReplaced(task, { strategy: 'copy', newAssetId });
  }

  async function replaceTask(task) {
    const options = config.options;
    const p = pathsNow();
    const backupProblem = validateBackupDir(p.backupDir, p.workDir);
    if (backupProblem) throw new Error(backupProblem);
    const client = makeClient();
    task.status = 'replacing';
    task.failedPhase = null;
    task.error = null;
    task.reason = null;
    task.progress = { phase: 'replacing', percent: 0, text: 'Conferindo o arquivo convertido' };
    task.updatedAt = nowIso();
    await saveSession(true);

    const encoded = task.encoded;
    const missingEncoded = () => {
      Object.assign(task, {
        status: 'analyzed', encoded: null, progress: null, error: null, failedPhase: null,
        reason: 'O arquivo convertido não está mais na pasta de trabalho; rode a fase de conversão de novo.',
        updatedAt: nowIso(),
      });
    };
    if (!encoded || !encoded.path) {
      missingEncoded();
      log('warn', `[substituição] ${task.name}: o arquivo convertido não está mais na pasta de trabalho; voltou para a conversão.`, task.id);
      await saveSession(true);
      return;
    }
    const encInfo = await stat(encoded.path).catch(() => null);
    if (!encInfo) {
      missingEncoded();
      log('warn', `[substituição] ${task.name}: o arquivo convertido não está mais na pasta de trabalho; voltou para a conversão.`, task.id);
      await saveSession(true);
      return;
    }
    const encHash = await fileSha1(encoded.path);
    if (!checksumEquals(encHash.base64, encoded.sha1Base64)) {
      throw new Error('O arquivo convertido na pasta de trabalho não confere com o verificado (SHA-1 diferente). Nada foi alterado no Immich.');
    }

    const asset = await client.getAsset(task.id, { signal: runSignal() });
    checkAbort();
    const version = session.server?.version || null;
    const strategy = resolveStrategy({ preferred: options.replaceStrategy, version });

    // Retomada no modo cópia: item novo já enviado, antigo já na lixeira.
    if (task.replace?.newAssetId && (!asset || asset.isTrashed === true)) {
      const created = await client.getAsset(task.replace.newAssetId, { signal: runSignal() }).catch(() => null);
      checkAbort();
      if (created && !created.isTrashed && checksumEquals(created.checksum, encoded.sha1Base64)) {
        await finalizeReplaced(task, { strategy: 'copy', newAssetId: task.replace.newAssetId });
        return;
      }
    }
    if (!asset || asset.isTrashed) {
      throw new Error('O vídeo não está mais disponível no Immich (ou está na lixeira). Nada foi alterado.');
    }
    // Já substituído em uma tentativa anterior (o envio chegou, mas o registro não).
    if (checksumEquals(asset.checksum, encoded.sha1Base64)) {
      await finalizeReplaced(task, { strategy, newAssetId: task.replace?.newAssetId || null });
      return;
    }
    const expected = task.analyzedChecksum || task.checksum;
    if (expected && !checksumEquals(asset.checksum, expected)) {
      throw new Error('O arquivo no Immich mudou desde a análise (checksum diferente). Nada foi alterado; refaça a análise.');
    }

    // Backup obrigatório antes de tocar no Immich.
    task.progress = { phase: 'replacing', percent: 8, text: 'Salvando backup do original' };
    await saveSession();
    const backup = await ensureBackup({ task, client, asset });
    checkAbort();
    if (strategy === 'replace') await replaceInPlace({ task, client, asset, backup, version });
    else await replaceByCopy({ task, client, asset, backup, version });
  }

  /* ------------------------------------------------------------ controle das fases */

  function processTask(phase, task) {
    if (phase === 'analyze') return analyzeTask(task);
    if (phase === 'convert') return convertTask(task);
    return replaceTask(task);
  }

  async function executePhase(phase, queue) {
    const ids = queue.map((task) => task.id);
    const concurrency = Math.max(1, Math.min(8, Number(config.options.concurrency) || 1, ids.length));
    let next = 0;
    const worker = async () => {
      while (!run.abort && !run.pauseRequested) {
        const index = next++;
        if (index >= ids.length) break;
        const task = findTask(ids[index]);
        if (!task || !isEligible(task, phase)) continue;
        run.active.set(task.id, phase);
        try {
          await processTask(phase, task);
        } catch (err) {
          if (err instanceof StoppedError || run.abort || run.controller?.signal.aborted) {
            // Cancelado/encerrado: o chamador devolve a tarefa para a fila.
          } else {
            await markFailed(task, phase, err?.message || String(err));
          }
        } finally {
          run.active.delete(task.id);
        }
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    if (run.abort) return;
    run.phase = null;
    if (run.pauseRequested) {
      session.runState = 'paused';
      log('info', `Fase pausada: ${PHASE_LABEL[phase]}. O arquivo em andamento terminou; os próximos continuam ao retomar.`);
    } else {
      session.runState = 'idle';
      session.activePhase = null;
      run.pauseRequested = false;
      log('info', `Fase concluída: ${PHASE_LABEL[phase]}.`);
    }
    await saveSession(true);
  }

  async function start(phase, { reanalyze = false, reanalyzeNoGain = false, vmafTarget = null } = {}) {
    if (!['analyze', 'convert', 'replace'].includes(phase)) throw httpError('Fase inválida.', 400);
    if (run.loop) throw httpError('Já existe uma fase em execução. Aguarde terminar ou cancele.', 409);
    let noGainReset = null;
    if (phase === 'analyze' && reanalyzeNoGain) {
      const plan = planNoGainReanalysis(session.assets, vmafTarget, config.options);
      if (plan.error) throw httpError(plan.error, plan.status || 400);
      noGainReset = plan.tasks;
    }
    const client = makeClient();
    // Confere conexão e versão do servidor antes de começar (define a estratégia).
    await refreshServerInfo(client);
    const p = pathsNow();
    if (phase === 'replace') {
      const problem = validateBackupDir(p.backupDir, p.workDir);
      if (problem) throw httpError(problem, 400);
    }
    try {
      await mkdir(p.originalsDir, { recursive: true });
      await mkdir(p.encodedDir, { recursive: true });
      await mkdir(p.tempDir, { recursive: true });
      if (phase === 'replace') await mkdir(p.backupDir, { recursive: true });
    } catch (err) {
      throw httpError(`Não foi possível preparar as pastas (${p.workDir}): ${err.message}`, 400);
    }
    if (phase === 'analyze' && reanalyze) {
      let marked = 0;
      for (const task of session.assets) {
        if (task.missing) continue;
        if (task.status !== 'analyzed' && task.status !== 'no-gain') continue;
        Object.assign(task, {
          status: 'pending', failedPhase: null, crf: null, vmaf: null, vmafTarget: null, estimatedBytes: null,
          analysis: null, source: null, encoded: null, replace: null, reason: null, error: null,
          progress: null, updatedAt: nowIso(),
        });
        marked++;
      }
      if (marked) log('info', `${marked} vídeo(s) marcados para reanálise.`);
    }
    if (phase === 'analyze' && reanalyzeNoGain && noGainReset) {
      // Só os vídeos "Sem ganho" escolhidos; cada um guarda o VMAF menor para
      // a análise e para a verificação da conversão.
      for (const task of noGainReset) {
        Object.assign(task, {
          status: 'pending', failedPhase: null, crf: null, vmaf: null, vmafTarget: Number(vmafTarget), estimatedBytes: null,
          analysis: null, source: null, encoded: null, replace: null, reason: null, error: null,
          progress: null, updatedAt: nowIso(),
        });
      }
      log('info', `${noGainReset.length} vídeo(s) "sem ganho" marcados para reanálise com VMAF ${Number(vmafTarget)}.`);
    }
    const queue = phase === 'analyze' && reanalyzeNoGain
      ? noGainReset
      : eligibleTasks(phase, { reanalyze: phase === 'analyze' && Boolean(reanalyze) });
    if (!queue.length) {
      throw httpError(
        phase === 'analyze'
          ? (reanalyze
            ? 'Nenhum vídeo analisado para reanalisar.'
            : 'Nenhum vídeo pendente para analisar. Use "Listar vídeos" para buscar novos.')
          : phase === 'convert'
            ? 'Nenhum vídeo analisado aguardando conversão. Rode a fase de análise primeiro.'
            : 'Nenhum vídeo convertido e verificado aguardando substituição. Rode a fase de conversão primeiro.',
        409,
      );
    }
    // Lista da fase (para o donut de progresso): universo inteiro da base
    // que participa da fase (concluídos inclusive), mais a fila. Ao retomar
    // uma fase pausada, mantém os ids já conhecidos para o total não
    // encolher no meio.
    const queueIds = queue.map((task) => task.id);
    const resuming = session.runState === 'paused' && session.activePhase === phase && session.phaseRun?.phase === phase;
    const prevIds = resuming && Array.isArray(session.phaseRun?.ids) ? session.phaseRun.ids : [];
    session.phaseRun = { phase, ids: [...new Set([...prevIds, ...queueIds, ...phaseScopeIds(phase)])] };
    run.abort = false;
    run.pauseRequested = false;
    run.phase = phase;
    run.controller = new AbortController();
    run.active.clear();
    run.encoders.clear();
    run.analyzingLimit = undefined;
    run.analyzeRestarts = 0;
    run.lastAnalyzeRestart = 0;
    startLoadMonitor();
    session.runState = 'running';
    session.activePhase = phase;
    const concurrency = Math.min(8, Math.max(1, Number(config.options.concurrency) || 1));
    const strategyNote = phase === 'replace'
      ? `, estratégia ${resolveStrategy({ preferred: config.options.replaceStrategy, version: session.server?.version })}`
      : '';
    log('info', `Fase iniciada: ${PHASE_LABEL[phase]} — ${queue.length} arquivo(s), paralelismo ${concurrency}${strategyNote}.`);
    await saveSession(true);
    run.loop = (async () => {
      try {
        await executePhase(phase, queue);
      } catch (err) {
        log('error', `Falha inesperada na fase ${PHASE_LABEL[phase]}: ${err?.message || err}`);
      } finally {
        run.loop = null;
      }
    })();
    return overview();
  }

  function pause() {
    if (session.runState !== 'running' || !run.loop) return overview();
    if (!run.pauseRequested) {
      run.pauseRequested = true;
      log('info', 'Pausa pedida: o arquivo em andamento termina e os próximos não iniciam.');
      saveSession();
    }
    return overview();
  }

  async function resume() {
    if (run.loop || session.runState !== 'paused') return overview();
    const phase = session.activePhase;
    if (!phase) {
      session.runState = 'idle';
      await saveSession(true);
      return overview();
    }
    try {
      return await start(phase);
    } catch (err) {
      if (err.status === 409) {
        session.runState = 'idle';
        session.activePhase = null;
        await saveSession(true);
        return overview();
      }
      throw err;
    }
  }

  async function cancel() {
    const phase = run.phase || session.activePhase;
    const loop = run.loop;
    if (loop) {
      run.abort = true;
      run.controller?.abort();
      killChildren();
      await loop.catch(() => {});
    }
    const returned = resetInProgress(phase);
    run.abort = false;
    run.pauseRequested = false;
    run.phase = null;
    run.controller = null;
    run.active.clear();
    session.runState = 'idle';
    session.activePhase = null;
    session.phaseRun = null;
    log('info', phase
      ? `Cancelado: fase ${PHASE_LABEL[phase]} interrompida${returned ? `; ${returned} arquivo(s) voltaram para a fila` : ''}.`
      : 'Nada em execução para cancelar.');
    await cleanupWorkDirs({ keepEncoded: true });
    await saveSession(true);
    return overview();
  }

  async function retryFailed(phase) {
    if (!['analyze', 'convert', 'replace'].includes(phase)) throw httpError('Fase inválida.', 400);
    if (run.loop) throw httpError('Pare a execução antes de reenfileirar falhas.', 409);
    let count = 0;
    for (const task of session.assets) {
      if (task.status !== 'failed' || task.failedPhase !== phase) continue;
      task.status = BACK_TO_QUEUE[phase];
      task.failedPhase = null;
      task.error = null;
      task.reason = null;
      task.progress = null;
      task.updatedAt = nowIso();
      count++;
    }
    if (count) {
      log('info', `${count} falha(s) da fase ${PHASE_LABEL[phase]} voltaram para a fila.`);
      await saveSession(true);
    }
    return { ...overview(), retried: count };
  }

  async function shutdown() {
    const loop = run.loop;
    if (loop) {
      run.abort = true;
      run.controller?.abort();
      killChildren();
      await loop.catch(() => {});
    }
    resetInProgress();
    run.abort = false;
    run.pauseRequested = false;
    run.phase = null;
    run.controller = null;
    run.active.clear();
    run.analyzingLimit = undefined;
    stopLoadMonitor();
    if (session.runState === 'running') {
      session.runState = session.activePhase ? 'paused' : 'idle';
      if (session.runState === 'paused') {
        log('info', `Serviço encerrado durante a fase ${PHASE_LABEL[session.activePhase]}; ao abrir de novo, use Retomar.`);
      }
    }
    await cleanupWorkDirs({ keepEncoded: true });
    await saveSession(true);
  }

  return {
    paths: { dataDir, immichDir, encoderPath: resolvedEncoder, ffmpegPath: resolvedFfmpeg, ffprobePath: resolvedFfprobe },
    init,
    getConfig: publicConfig,
    saveConfig,
    test,
    scan,
    session: overview,
    assets,
    reportJson,
    reportCsv,
    start,
    pause,
    resume,
    cancel,
    retryFailed,
    shutdown,
    hasActive: () => Boolean(run.loop),
  };
}

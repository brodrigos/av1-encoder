/**
 * Codificador AV1 — motor de fila
 *
 * Uma fila sequencial (SVT-AV1 satura a CPU; paralelizar só piora o total)
 * que:
 *   - planeja os arquivos e respeita "pular existentes";
 *   - executa ab-av1 um arquivo por vez, lendo stdout/stderr em tempo real;
 *   - traduz cada linha em evento e atualiza a linha da fila (lib/av1-core.js);
 *   - persiste o trabalho em `.data/jobs/` para o histórico sobreviver a um
 *     reinício do serviço (a interface antiga perdia tudo ao fechar);
 *   - pausa de verdade no Windows: não existe SIGSTOP, então "pausar" significa
 *     terminar o arquivo atual e não começar o próximo. Cancelar encerra a
 *     árvore de processos.
 *
 * Sem dependências externas.
 */
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { lowPriorityCommand } from './priority.mjs';
import { appendFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { preserveMetadata, resolveFfmpeg, resolveFfprobe } from './metadata.mjs';

const require = createRequire(import.meta.url);
const C = require('../lib/av1-core.js');

const ROOT = resolve(import.meta.dirname, '..');
const LOG_RING = 4000;

/* ------------------------------------------------------------------ util */

function timestamp() {
  return Date.now();
}

function safeStat(path) {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

function resolveEncoder(explicit) {
  if (explicit) return explicit;
  if (process.env.AB_AV1_PATH) return process.env.AB_AV1_PATH;
  const name = process.platform === 'win32' ? 'ab-av1.exe' : 'ab-av1';
  for (const candidate of [join(ROOT, 'bin', name), join(ROOT, name)]) {
    if (existsSync(candidate)) return candidate;
  }
  return name; // deixa o PATH resolver
}

/** Mata o processo e os filhos (ffmpeg é neto do ab-av1 no encode final). */
function killTree(child) {
  if (!child || child.killed) return;
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
    } catch {
      /* cai no kill simples */
    }
  }
  try {
    child.kill('SIGTERM');
  } catch {
    /* já morreu */
  }
}

/** Executa um comando e devolve stdout+stderr (para versões e ffprobe). */
export function runCommand(bin, args, { timeoutMs = 15000, input = null } = {}) {
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolvePromise({ ok: false, code: null, stdout: '', stderr: err.message });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    };
    const timer = setTimeout(() => {
      killTree(child);
      finish({ ok: false, code: null, stdout, stderr: `${stderr}\ntempo esgotado`, timeout: true });
    }, timeoutMs);

    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => finish({ ok: false, code: null, stdout, stderr: err.message }));
    child.on('close', (code) => finish({ ok: code === 0, code, stdout, stderr }));
    if (input) child.stdin?.end(input);
  });
}

/* --------------------------------------------------------------- manager */

export function createJobManager({
  dataDir = join(ROOT, '.data'),
  encoderPath = resolveEncoder(),
  ffmpegPath = resolveFfmpeg(),
  ffprobePath = resolveFfprobe(),
  fake = process.env.AV1_ENCODER_FAKE === '1',
  onEvent = () => {},
} = {}) {
  const jobsDir = join(dataDir, 'jobs');
  const indexFile = join(dataDir, 'jobs-index.json');
  const jobs = new Map();      // id -> job
  const runtimes = new Map();  // id -> { child, pause, cancel, stopCurrent, looping, saving }
  const versions = { abAv1: null, checkedAt: 0 };
  let activeJobId = null;      // só um job roda: o SVT-AV1 já usa todos os núcleos

  /* --------------------------------------------------------- persistência */

  async function ensureDirs() {
    await mkdir(jobsDir, { recursive: true });
  }

  function serialize(job) {
    return {
      id: job.id,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      endedAt: job.endedAt,
      status: job.status,
      mode: job.mode,
      inputDir: job.inputDir,
      outputDir: job.outputDir,
      options: job.options,
      warnings: job.warnings,
      rows: job.rows,
      currentIndex: job.currentIndex,
      logSeq: job.logSeq,
      stats: C.aggregate(job.rows),
      error: job.error || null,
    };
  }

  async function saveJob(job, immediate = false) {
    const runtime = runtimes.get(job.id) || {};
    runtimes.set(job.id, runtime);
    if (runtime.saving) {
      runtime.pendingSave = true;
      return;
    }
    const write = async () => {
      runtime.saving = true;
      try {
        const target = join(jobsDir, `${job.id}.json`);
        const tmp = `${target}.tmp`;
        await writeFile(tmp, JSON.stringify(serialize(job), null, 1), 'utf8');
        await rename(tmp, target);
        await writeFile(indexFile, JSON.stringify([...jobs.keys()]), 'utf8');
      } catch (err) {
        /* persistir não pode derrubar o encode */
        console.error('[av1] falha ao salvar job:', err.message);
      } finally {
        runtime.saving = false;
        if (runtime.pendingSave) {
          runtime.pendingSave = false;
          setTimeout(() => saveJob(job), 150);
        }
      }
    };
    if (immediate) return write();
    if (runtime.saveTimer) return;
    runtime.saveTimer = setTimeout(() => {
      runtime.saveTimer = null;
      write();
    }, 400);
  }

  async function persistLog(job, entries) {
    if (!entries.length) return;
    const runtime = runtimes.get(job.id) || {};
    runtime.logBuffer = runtime.logBuffer || [];
    runtime.logBuffer.push(...entries);
    if (runtime.logTimer) return;
    runtime.logTimer = setTimeout(() => {
      runtime.logTimer = null;
      flushLog(job, runtime);
    }, 400);
    runtimes.set(job.id, runtime);
  }

  function flushLog(job, runtime) {
    const buffer = runtime.logBuffer?.splice(0) || [];
    if (!buffer.length) return;
    const text = buffer.map((entry) => JSON.stringify(entry)).join('\n') + '\n';
    appendFile(join(jobsDir, `${job.id}.log.jsonl`), text, 'utf8').catch(() => {});
  }

  /**
   * Encerra os debounces de gravação/log pendentes e grava o estado final.
   * Sem isso, um save agendado podia escrever depois do job terminar — e a
   * limpeza de dados em teste/produção encontrava o diretório "não vazio".
   */
  async function settleJob(job, runtime) {
    if (runtime.saveTimer) {
      clearTimeout(runtime.saveTimer);
      runtime.saveTimer = null;
    }
    await saveJob(job, true);
    if (runtime.logTimer) {
      clearTimeout(runtime.logTimer);
      runtime.logTimer = null;
    }
    flushLog(job, runtime);
  }

  async function loadJobs() {
    await ensureDirs();
    let ids = [];
    try {
      ids = JSON.parse(await readFile(indexFile, 'utf8'));
    } catch {
      try {
        ids = (await readdir(jobsDir)).filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, ''));
      } catch {
        ids = [];
      }
    }
    for (const id of ids) {
      try {
        const raw = JSON.parse(await readFile(join(jobsDir, `${id}.json`), 'utf8'));
        const job = {
          ...raw,
          _log: [],
          _ringStart: raw.logSeq ? raw.logSeq + 1 : 1,
        };
        // Processo morreu junto com o serviço: registra honestamente em vez de
        // deixar a fila "rodando" para sempre.
        if (['running', 'queued', 'paused'].includes(job.status)) {
          job.status = 'interrupted';
          for (const row of job.rows) {
            if (row.status === 'analyzing' || row.status === 'encoding') {
              row.status = 'interrupted';
              row.error = row.error || 'Interrompido (o serviço foi encerrado).';
              row.phase = 'idle';
            }
          }
          await writeFile(join(jobsDir, `${id}.json`), JSON.stringify(serialize(job), null, 1), 'utf8');
        }
        jobs.set(id, job);
      } catch {
        /* job corrompido: ignora, mantém o resto */
      }
    }
  }

  /* ------------------------------------------------------------- eventos */

  function pushLog(job, event) {
    const entry = {
      seq: ++job.logSeq,
      ts: timestamp(),
      level: event.level || 'INFO',
      type: event.type,
      text: event.text || '',
    };
    job._log.push(entry);
    if (job._log.length > LOG_RING) job._log.splice(0, job._log.length - LOG_RING);
    persistLog(job, [entry]);
    onEvent('log', { jobId: job.id, entry });
    return entry;
  }

  /* ---------------------------------------------------------------- fila */

  async function create({ files = [], options: rawOptions = {}, inputDir = '', outputDir = '' } = {}) {
    const { options, warnings } = C.sanitizeOptions({ ...rawOptions, mode: rawOptions.mode || 'encode' });
    const isExisting = (path) => {
      const info = safeStat(path);
      // Saída de 0 byte é resto de execução interrompida: não conta como pronta.
      return Boolean(info && info.isFile() && info.size > 0);
    };
    const plan = C.planBatch({ files, outputDir, options, isExisting });

    // A pasta de saída pode não existir ainda: o ffmpeg não cria diretório e
    // falharia no fim de um crf-search de 40 minutos. Cria antes de começar.
    if (outputDir && options.mode !== 'analyze') {
      try {
        await mkdir(outputDir, { recursive: true });
      } catch (err) {
        const createError = new Error(`Não foi possível criar a pasta de saída "${outputDir}": ${err.message}`);
        createError.status = 400;
        throw createError;
      }
    }

    if (!plan.length) {
      const err = new Error('Nenhum arquivo válido para processar.');
      err.status = 400;
      throw err;
    }

    const rows = plan.map((item) => {
      const row = C.createFileState(item);
      row.outputPath = options.mode === 'analyze' ? null : item.outputPath;
      if (item.action === 'skip') {
        row.status = 'skipped';
        row.reason = 'saída já existe';
        row.outputPath = item.outputPath;
      } else if (item.action === 'invalid') {
        row.status = 'failed';
        row.error = 'Arquivo vazio (0 byte).';
      }
      return row;
    });

    const job = {
      id: C.newId('av1'),
      createdAt: C.nowIso(),
      startedAt: null,
      endedAt: null,
      status: 'queued',
      mode: options.mode,
      inputDir,
      outputDir,
      options,
      warnings,
      rows,
      currentIndex: -1,
      logSeq: 0,
      error: null,
      _log: [],
      _ringStart: 1,
    };

    jobs.set(job.id, job);
    runtimes.set(job.id, {});
    await saveJob(job, true);
    pushLog(job, {
      type: 'job-created',
      level: 'INFO',
      text: `Job criado: ${rows.filter((r) => r.status === 'pending').length} arquivo(s) na fila, modo ${options.mode}.`,
    });

    // Nada a fazer (tudo já existia): fecha na hora em vez de fingir execução.
    if (!rows.some((row) => row.status === 'pending')) {
      job.status = 'done';
      job.startedAt = C.nowIso();
      job.endedAt = job.startedAt;
      await saveJob(job, true);
      return detail(job);
    }

    queueMicrotask(pump);
    return detail(job);
  }

  function summary(job) {
    return {
      id: job.id,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      endedAt: job.endedAt,
      status: job.status,
      mode: job.mode,
      inputDir: job.inputDir,
      outputDir: job.outputDir,
      options: job.options,
      warnings: job.warnings,
      stats: C.aggregate(job.rows),
      currentIndex: job.currentIndex,
      logSeq: job.logSeq,
      error: job.error || null,
    };
  }

  function detail(job, { logSince = 0, logLimit = 800 } = {}) {
    const base = summary(job);
    let lines = job._log.filter((entry) => entry.seq > Number(logSince || 0));
    if (lines.length > logLimit) lines = lines.slice(-logLimit);
    return {
      ...base,
      rows: job.rows,
      log: lines,
      // Se o cliente pediu um ponto anterior ao ring, ele precisa recarregar.
      logReset: Number(logSince || 0) > 0 && job._log.length > 0 && job._log[0].seq > Number(logSince) + 1,
      logFirstSeq: job._log.length ? job._log[0].seq : job.logSeq + 1,
      logLastSeq: job.logSeq,
      progress: C.overallProgress(job.rows),
      eta: C.estimateJob({
        rows: job.rows,
        elapsedSeconds: job.startedAt
          ? (Date.now() - new Date(job.startedAt).getTime()) / 1000
          : 0,
      }),
    };
  }

  function runtimeFor(job) {
    let runtime = runtimes.get(job.id);
    if (!runtime) {
      runtime = {};
      runtimes.set(job.id, runtime);
    }
    return runtime;
  }

  /**
   * Inicia o próximo job da fila se nenhum estiver ativo. Dois encodes ao
   * mesmo tempo brigam pelos mesmos núcleos e o dobro de tempo — pior que
   * serial. O trabalho continua aceitando novos jobs na fila.
   */
  // Serviço sendo encerrado: não começa jobs novos.
  let shuttingDown = false;

  function pump() {
    if (activeJobId || shuttingDown) return;
    const next = [...jobs.values()]
      .filter((job) => job.status === 'queued')
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))[0];
    if (!next) return;
    activeJobId = next.id;
    loop(next)
      .catch((err) => {
        next.status = 'failed';
        next.error = err.message;
        next.endedAt = C.nowIso();
      })
      .finally(() => {
        activeJobId = null;
        pump();
      });
  }

  async function loop(job) {
    const runtime = runtimeFor(job);
    if (runtime.looping) return;
    runtime.looping = true;

    if (!job.startedAt) job.startedAt = C.nowIso();
    if (job.status !== 'paused') job.status = 'running';
    await saveJob(job, true);

    try {
      for (let i = 0; i < job.rows.length; i++) {
        const row = job.rows[i];
        if (row.status !== 'pending') continue;

        if (runtime.cancel || runtime.pause || runtime.shutdown) break;

        job.currentIndex = i;
        await runRow(job, row, runtime);
        await saveJob(job, true);
        flushLog(job, runtime);
      }

      const pending = job.rows.some((row) => row.status === 'pending');
      if (runtime.cancel) {
        for (const row of job.rows) {
          if (row.status === 'pending' || row.status === 'analyzing' || row.status === 'encoding') {
            row.status = 'cancelled';
            row.phase = 'idle';
          }
        }
        job.status = 'cancelled';
        pushLog(job, { type: 'cancelled', level: 'WARN', text: 'Trabalho cancelado.' });
      } else if (runtime.pause || runtime.shutdown || pending) {
        // Encerrar o serviço salva como "pausado"; ao abrir de novo vira
        // "interrompido" (ver loadJobs). Nada é marcado como cancelado.
        job.status = 'paused';
        if (runtime.pause || runtime.shutdown) {
          pushLog(job, {
            type: runtime.shutdown ? 'service-shutdown' : 'paused',
            level: 'WARN',
            text: runtime.shutdown
              ? 'Serviço encerrado durante o encode. Abra o serviço de novo e clique em Retomar.'
              : 'Pausado. O arquivo atual (se havia) terminou.',
          });
        }
      } else {
        job.status = 'done';
        const stats = C.aggregate(job.rows);
        pushLog(job, {
          type: 'job-done',
          level: stats.failed ? 'WARN' : 'INFO',
          text: `Fim: ${stats.done} concluído(s), ${stats.failed} falha(s), ${stats.skipped} pulado(s).`,
        });
      }
      job.endedAt = job.status === 'paused' ? null : C.nowIso();
      await settleJob(job, runtime);
      onEvent('job', { jobId: job.id, status: job.status });
    } catch (err) {
      job.status = 'failed';
      job.error = err.message;
      job.endedAt = C.nowIso();
      pushLog(job, { type: 'job-error', level: 'ERROR', text: `Erro no job: ${err.message}` });
      await settleJob(job, runtime);
    } finally {
      runtime.looping = false;
    }
  }

  async function runRow(job, row, runtime) {
    const startedAt = C.nowIso();
    row.startedAt = startedAt;
    row.status = 'analyzing';
    row.phase = 'analyzing';
    row.progress = 0;
    row.error = null;
    row.suggestion = null;
    job.currentIndex = job.rows.indexOf(row);

    const mode = job.options.mode;
    const output = mode === 'analyze' ? null : row.outputPath;
    const args = C.buildArgs({ mode, input: row.path, output, options: job.options });

    pushLog(job, {
      type: 'file-start',
      level: 'INFO',
      text: `▶ ${row.name} — ${C.displayCommand(args, 'ab-av1')}`,
    });

    // Sobrescrever é explícito: remove antes, para não auditarmos um arquivo
    // novo em cima de um antigo com cara de "pulado".
    if (mode !== 'analyze' && output) {
      try {
        await mkdir(C.dirname(output), { recursive: true });
      } catch {
        /* o ab-av1 devolve o erro real ao gravar */
      }
    }

    if (mode !== 'analyze' && job.options.overwrite && output && existsSync(output)) {
      try {
        await rm(output, { force: true });
        pushLog(job, { type: 'overwrite', level: 'WARN', text: `Saída anterior removida: ${output}` });
      } catch (err) {
        pushLog(job, { type: 'overwrite-error', level: 'WARN', text: `Não foi possível remover ${output}: ${err.message}` });
      }
    }

    // O encode final não imprime progresso (o ffmpeg roda em silêncio), então
    // medimos o tamanho do arquivo de saída contra o previsto pelo crf-search.
    // É o que faz a barra andar de verdade — a interface antiga só conseguia
    // ler os percentuais do VMAF e parecia travada.
    const stopWatch = mode === 'analyze' ? () => {} : startOutputWatch(job, row, output);

    const result = fake
      ? await runFake(job, row, runtime, { mode, output })
      : await runProcess(job, row, runtime, { mode, args });
    stopWatch();

    const endedAt = C.nowIso();
    row.endedAt = endedAt;

    if (result.killedByUser) {
      if (runtime.shutdown) {
        // Encerramento do serviço: "interrompido" dá para retomar; cancelar não.
        C.finishFile(row, { exitCode: 1, mode, interrupted: true, at: endedAt });
        pushLog(job, { type: 'file-interrupted', level: 'WARN', text: `⏸ ${row.name}: interrompido pelo encerramento do serviço.` });
      } else {
        C.finishFile(row, { exitCode: 1, mode, cancelled: true, at: endedAt });
        row.error = 'Interrompido pelo usuário.';
        pushLog(job, { type: 'file-cancelled', level: 'WARN', text: `⏹ ${row.name}: interrompido pelo usuário.` });
      }
      return;
    }
    if (result.interrupted) {
      C.finishFile(row, { exitCode: 1, mode, interrupted: true, at: endedAt });
      pushLog(job, { type: 'file-interrupted', level: 'WARN', text: `⏸ ${row.name}: interrompido.` });
      return;
    }

    // Metadados do original no arquivo gerado: tags (data de criação, GPS,
    // iPhone…), capítulos e datas do arquivo. Em modo fake não há mídia real.
    if (result.code === 0 && mode !== 'analyze' && output && job.options.preserveMetadata !== false && !fake) {
      const metadata = await preserveMetadata({ source: row.path, target: output, ffmpegPath, ffprobePath });
      if (metadata.ok) {
        const applied = C.describeMetadata(metadata);
        pushLog(job, {
          type: 'metadata',
          level: 'INFO',
          text: `🏷 ${row.name}: metadados do original aplicados${applied ? ` (${applied})` : ''}.`,
        });
      } else {
        pushLog(job, {
          type: 'metadata-warning',
          level: 'WARN',
          text: `⚠ ${row.name}: metadados do original não aplicados (${metadata.error}) — o arquivo codificado foi mantido.`,
        });
      }
      if (metadata.warning) {
        pushLog(job, { type: 'metadata-warning', level: 'WARN', text: `⚠ ${row.name}: ${metadata.warning}` });
      }
      row.metadataApplied = Boolean(metadata.ok);
    }

    let outputBytes = null;
    if (result.code === 0 && mode !== 'analyze' && output) {
      const info = safeStat(output);
      // ab-av1 pode gravar em outro nome se o ffmpeg mudou a extensão; confia
      // no caminho pedido e, se não existir, deixa a linha sem bytes.
      outputBytes = info && info.isFile() ? info.size : null;
    }

    C.finishFile(row, {
      exitCode: result.code,
      mode,
      outputBytes,
      error: result.error || null,
      at: endedAt,
    });

    if (row.status === 'done' && job.options.organizeByCrf && row.crf !== null && row.crf !== undefined) {
      await organizeByCrf(job, row, mode);
    }

    if (row.status === 'done') {
      const parts = [];
      if (row.crf !== null) parts.push(`CRF ${C.formatNumber(row.crf, 2)}`);
      if (row.vmaf !== null) parts.push(`VMAF ${C.formatNumber(row.vmaf, 2)}`);
      if (row.predictedPercent !== null) parts.push(`previsto ${C.formatPercent(row.predictedPercent)}`);
      if (outputBytes) parts.push(`saída ${C.formatBytes(outputBytes)}`);
      pushLog(job, {
        type: 'file-done',
        level: 'INFO',
        text: `✓ ${row.name}${parts.length ? ` — ${parts.join(' · ')}` : ''}`,
      });
    } else {
      pushLog(job, {
        type: 'file-failed',
        level: 'ERROR',
        text: `✗ ${row.name}: ${row.error || `código ${result.code}`}${row.suggestion ? ` — ${row.suggestion}` : ''}`,
      });
    }
  }

  function startOutputWatch(job, row, output) {
    if (!output) return () => {};
    const expected = Number(row.predictedBytes)
      || (row.predictedPercent && row.size ? (Number(row.size) * Number(row.predictedPercent)) / 100 : null);
    let lastLog = 0;
    const timer = setInterval(() => {
      if (row.phase !== 'encoding') return;
      let size = 0;
      try {
        size = statSync(output)?.size || 0;
      } catch {
        return;
      }
      if (!size) return;
      row.outputBytesLive = size;
      let percent = null;
      if (expected && expected > 0) percent = Math.min(99, (size / expected) * 100);
      else if (row.predictedSeconds) {
        const elapsed = (Date.now() - new Date(row.startedAt).getTime()) / 1000;
        percent = Math.min(99, (elapsed / row.predictedSeconds) * 100);
      }
      if (percent === null) return;
      row.encodePercent = Math.max(row.encodePercent || 0, percent);
      row.progress = Math.max(row.progress, 22 + row.encodePercent * 0.78);
      const now = Date.now();
      if (now - lastLog > 15000) {
        lastLog = now;
        pushLog(job, {
          type: 'encode-progress',
          level: 'INFO',
          text: `⏳ ${C.formatPercent(row.encodePercent, 0)} — ${C.formatBytes(size)}${expected ? ` de ${C.formatBytes(expected)} previstos` : ''}`,
        });
      }
    }, 1000);
    return () => clearInterval(timer);
  }

  async function runProcess(job, row, runtime, { mode, args }) {
    return new Promise((resolvePromise) => {
      // Serviço já encerrando antes de o processo nascer: nem gasta o encode.
      if (runtime.shutdown) {
        resolvePromise({ code: null, error: null, killedByUser: true });
        return;
      }
      let child;
      try {
        const launch = job.options?.lowPriority === false
          ? { cmd: encoderPath, args }
          : lowPriorityCommand(encoderPath, args);
        child = spawn(launch.cmd, launch.args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err) {
        resolvePromise({ code: null, error: `Não foi possível executar "${encoderPath}": ${err.message}` });
        return;
      }
      runtime.child = child;
      let buffer = '';
      let lastProgress = 0;
      let stderrTail = [];
      let killedByUser = false;

      const handleChunk = (chunk) => {
        buffer += chunk.toString('utf8');
        const parts = buffer.split(/\r\n|\r|\n/);
        buffer = parts.pop() ?? '';
        for (const line of parts) {
          if (!line.trim()) continue;
          const event = C.parseLine(line);
          if (event.type === 'empty') continue;
          C.reduceEvent(row, event);
          // Progresso do ffmpeg pode sair dezenas de vezes por segundo; guarda
          // no log no máximo 2 por segundo para não afogar a interface.
          if (event.type === 'ffmpeg' || event.type === 'sample-progress') {
            const now = Date.now();
            if (now - lastProgress < 500) continue;
            lastProgress = now;
          }
          if (event.type === 'error') stderrTail.push(event.text);
          pushLog(job, event);
        }
      };

      child.stdout.on('data', handleChunk);
      child.stderr.on('data', handleChunk);
      child.on('error', (err) => {
        const message = /ENOENT/.test(err.message)
          ? `ab-av1 não encontrado ("${encoderPath}"). Instale ou defina AB_AV1_PATH.`
          : err.message;
        resolvePromise({ code: null, error: message });
      });

      const onStop = () => {
        killedByUser = true;
        killTree(child);
      };
      runtime.stopCurrent = onStop;

      child.on('close', (code) => {
        if (buffer.trim()) handleChunk('\n');
        runtime.child = null;
        runtime.stopCurrent = null;
        const errorLine = stderrTail.slice(-1)[0] || null;
        resolvePromise({
          code,
          error: code === 0 ? null : errorLine,
          killedByUser,
        });
      });
    });
  }

  /**
   * Encoder de mentira para testes/CI: reaproveita o MESMO caminho de código
   * (eventos, reducer, persistência, relatório) sem tocar em mídia.
   * Nome com "fail" → simula "Failed to find a suitable crf".
   */
  async function runFake(job, row, runtime, { mode, output }) {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const emit = (line) => {
      const event = C.parseLine(line);
      C.reduceEvent(row, event);
      pushLog(job, event);
    };
    const shouldFail = /fail/i.test(row.name);
    const total = 2;

    for (let index = 1; index <= total; index++) {
      if (runtime.stopCurrent === undefined) runtime.stopCurrent = () => {};
      await sleep(40);
      emit(`encoding sample ${index}/${total} crf 32`);
      await sleep(40);
      emit(`sample ${index}/${total} crf 32 VMAF ${(96 + index * 0.3).toFixed(2)} (${40 + index * 4}%)`);
    }
    emit(`crf 32 VMAF 96.20 predicted video stream size 700.00 KiB (62%) taking 5 seconds`);
    if (shouldFail) {
      emit('Error: Failed to find a suitable crf');
      return { code: 1, error: 'Failed to find a suitable crf' };
    }
    emit('crf 32 successful');
    if (mode === 'encode' && output) {
      emit(`encoding ${C.basename(output)}`);
      emit('frame=  100 fps= 50 time=00:00:10.00 bitrate= 500.0kbits/s');
      await sleep(40);
      try {
        await writeFile(output, Buffer.alloc(700 * 1024, 7));
      } catch {
        /* pasta de teste pode não existir */
      }
      emit('Encoded 700.00 KiB (62%)');
    }
    return { code: 0, error: null };
  }

  async function organizeByCrf(job, row, mode) {
    const bucketDir = join(job.outputDir || C.dirname(row.path), `CRF_${Math.round(Number(row.crf))}`);
    const source = mode === 'analyze' ? row.path : row.outputPath;
    if (!source) return;
    try {
      await mkdir(bucketDir, { recursive: true });
      let target = join(bucketDir, C.basename(source));
      if (existsSync(target) && resolve(target) !== resolve(source)) {
        let n = 1;
        const base = C.stem(source);
        const ext = C.extname(source);
        while (existsSync(join(bucketDir, `${base}_${n}${ext}`))) n++;
        target = join(bucketDir, `${base}_${n}${ext}`);
      }
      if (resolve(target) !== resolve(source)) {
        await rename(source, target);
        if (mode === 'analyze') row.path = target;
        else row.outputPath = target;
        pushLog(job, { type: 'organized', level: 'INFO', text: `📁 ${C.basename(source)} → ${bucketDir}` });
      }
    } catch (err) {
      pushLog(job, { type: 'organize-error', level: 'WARN', text: `Falha ao organizar ${C.basename(source)}: ${err.message}` });
    }
  }

  /* ------------------------------------------------------------- controles */

  function getJob(id) {
    const job = jobs.get(id);
    if (!job) {
      const err = new Error('Job não encontrado.');
      err.status = 404;
      throw err;
    }
    return job;
  }

  async function pause(id) {
    const job = getJob(id);
    const runtime = runtimeFor(job);
    if (!['running', 'queued'].includes(job.status)) return summary(job);
    runtime.pause = true;
    pushLog(job, { type: 'pause-requested', level: 'WARN', text: 'Pausa solicitada: termina o arquivo atual e para.' });
    await saveJob(job, true);
    return summary(job);
  }

  async function resume(id) {
    const job = getJob(id);
    const runtime = runtimeFor(job);
    runtime.pause = false;
    runtime.cancel = false;
    if (['paused', 'interrupted', 'queued'].includes(job.status)) {
      job.status = 'queued';
      job.endedAt = null;
      for (const row of job.rows) {
        if (row.status === 'interrupted') {
          row.status = 'pending';
          row.error = null;
          row.phase = 'idle';
          row.progress = 0;
        }
      }
      await saveJob(job, true);
      pump();
    }
    return summary(job);
  }

  async function cancel(id) {
    const job = getJob(id);
    const runtime = runtimeFor(job);
    runtime.cancel = true;
    runtime.pause = false;
    if (runtime.stopCurrent) runtime.stopCurrent();
    if (job.status === 'queued' && !runtime.looping) {
      job.status = 'cancelled';
      job.endedAt = C.nowIso();
      for (const row of job.rows) {
        if (row.status === 'pending') row.status = 'cancelled';
      }
      await settleJob(job, runtime);
    }
    pushLog(job, { type: 'cancel-requested', level: 'WARN', text: 'Cancelamento solicitado.' });
    await saveJob(job, true);
    return summary(job);
  }

  async function stopCurrent(id) {
    const job = getJob(id);
    const runtime = runtimeFor(job);
    if (runtime.stopCurrent) {
      runtime.stopCurrent();
      return { ok: true, stopped: true };
    }
    return { ok: true, stopped: false };
  }

  async function retryFailed(id) {
    const job = getJob(id);
    const runtime = runtimeFor(job);
    let count = 0;
    for (const row of job.rows) {
      if (row.status === 'failed' || row.status === 'interrupted' || row.status === 'cancelled') {
        row.status = 'pending';
        row.error = null;
        row.suggestion = null;
        row.progress = 0;
        row.attempts = [];
        row.crf = null;
        row.vmaf = null;
        row.predictedPercent = null;
        row.predictedBytes = null;
        row.predictedSeconds = null;
        row.phase = 'idle';
        count++;
      }
    }
    if (!count) return { ok: true, retried: 0 };
    runtime.cancel = false;
    runtime.pause = false;
    job.status = 'queued';
    job.endedAt = null;
    pushLog(job, { type: 'retry', level: 'INFO', text: `Reprocessando ${count} arquivo(s).` });
    await saveJob(job, true);
    pump();
    return { ok: true, retried: count };
  }

  async function remove(id) {
    const job = getJob(id);
    const runtime = runtimeFor(job);
    if (runtime.looping) {
      runtime.cancel = true;
      if (runtime.stopCurrent) runtime.stopCurrent();
    }
    if (runtime.saveTimer) clearTimeout(runtime.saveTimer);
    if (runtime.logTimer) clearTimeout(runtime.logTimer);
    jobs.delete(id);
    runtimes.delete(id);
    await rm(join(jobsDir, `${id}.json`), { force: true });
    await rm(join(jobsDir, `${id}.log.jsonl`), { force: true });
    try {
      const ids = [...jobs.keys()];
      await writeFile(indexFile, JSON.stringify(ids), 'utf8');
    } catch {
      /* índice é reconstruível */
    }
    return { ok: true };
  }

  async function logTail(id, since = 0, limit = 800) {
    const job = getJob(id);
    let lines = job._log.filter((entry) => entry.seq > Number(since || 0));
    if (!lines.length && since > 0) {
      // Ring foi reciclado: tenta o arquivo em disco.
      try {
        const raw = await readFile(join(jobsDir, `${id}.log.jsonl`), 'utf8');
        lines = raw
          .split('\n')
          .filter(Boolean)
          .map((line) => {
            try { return JSON.parse(line); } catch { return null; }
          })
          .filter((entry) => entry && entry.seq > Number(since));
      } catch {
        lines = [];
      }
    }
    if (lines.length > limit) lines = lines.slice(-limit);
    return lines;
  }

  /* ---------------------------------------------------------------- probes */

  async function encoderVersion() {
    if (fake) return { ok: true, version: `fake ${C.VERSION}` };
    if (versions.abAv1 && Date.now() - versions.checkedAt < 60000) return versions.abAv1;
    const result = await runCommand(encoderPath, ['--version'], { timeoutMs: 8000 });
    const text = `${result.stdout}\n${result.stderr}`;
    const match = text.match(/ab-av1\s+([\d.]+)/i);
    versions.abAv1 = {
      ok: Boolean(result.ok && match),
      version: match ? match[1] : null,
      path: encoderPath,
      error: result.ok ? null : (text.trim() || 'ab-av1 não executou'),
    };
    versions.checkedAt = Date.now();
    return versions.abAv1;
  }

  async function list() {
    return [...jobs.values()]
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map((job) => summary(job));
  }

  /**
   * Encerra o serviço de forma limpa: não começa jobs novos, interrompe o
   * encode em andamento e espera o laço salvar o estado. O job não vira
   * "cancelado": ao abrir de novo aparece como "interrompido" e Retomar
   * devolve os arquivos pendentes para a fila.
   */
  async function shutdown() {
    shuttingDown = true;
    const waits = [];
    for (const runtime of runtimes.values()) {
      if (!runtime.looping) continue;
      runtime.shutdown = true;
      if (runtime.stopCurrent) runtime.stopCurrent();
      waits.push(new Promise((resolveWait) => {
        const started = Date.now();
        const check = () => {
          if (!runtime.looping || Date.now() - started > 3000) resolveWait();
          else setTimeout(check, 20);
        };
        check();
      }));
    }
    await Promise.all(waits);
  }

  /** Retoma o que ficou "running" após um crash, mas só se o usuário pedir. */
  function hasActive() {
    return Boolean(activeJobId) || [...jobs.values()].some((job) => job.status === 'running' || job.status === 'queued');
  }

  return {
    paths: { dataDir, jobsDir, encoderPath, ffmpegPath, ffprobePath },
    init: loadJobs,
    create,
    list,
    get: (id, options) => detail(getJob(id), options),
    logTail,
    pause,
    resume,
    cancel,
    stopCurrent,
    retryFailed,
    remove,
    encoderVersion,
    shutdown,
    hasActive,
    serializeJob: (job) => serialize(job),
    _jobs: jobs,
  };
}

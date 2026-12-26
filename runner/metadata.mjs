/**
 * Codificador AV1 — metadados do original aplicados no arquivo processado
 *
 * O ab-av1/ffmpeg gera o arquivo novo sem a data de criação do original (um
 * .mov do iPhone vira um MKV com a data de hoje) e sem as tags do aparelho
 * (GPS, modelo, com.apple.quicktime.*). Depois do encode, este módulo:
 *
 *   1. remuxa a saída com `ffmpeg -c copy` (sem reencodar), aplicando as tags
 *      globais, as tags das faixas e os capítulos do original (metadataPlan);
 *   2. copia as datas do sistema de arquivos: modificação e acesso em todos
 *      os sistemas; criação (birthtime) no Windows via PowerShell, porque o
 *      Node não tem chamada para definir a data de criação.
 *
 * Nada disso pode derrubar um encode já pago: falha vira aviso e o arquivo
 * codificado continua no lugar — o remux só substitui a saída no fim, de
 * forma atômica (arquivo temporário + rename).
 */
import { spawn } from 'node:child_process';
import { rename, rm, stat, utimes } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, extname, join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const C = require('../lib/av1-core.js');

/* ------------------------------------------------------------------ binários */

export function resolveFfmpeg(explicit = '') {
  if (explicit) return explicit;
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH;
  return process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
}

export function resolveFfprobe(explicit = '') {
  if (explicit) return explicit;
  if (process.env.FFPROBE_PATH) return process.env.FFPROBE_PATH;
  return process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
}

/* ------------------------------------------------------------------ execução */

const STDOUT_LIMIT = 2 * 1024 * 1024;
const STDERR_LIMIT = 8000;

/** Executa um comando e devolve stdout/stderr (ffprobe, ffmpeg, PowerShell). */
export function runTool(bin, args, { timeoutMs = 30000, env = null } = {}) {
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(bin, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(env ? { env } : {}),
      });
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
      if (timer) clearTimeout(timer);
      resolvePromise(result);
    };
    const timer = timeoutMs > 0
      ? setTimeout(() => {
        try { child.kill(); } catch { /* já morreu */ }
        finish({ ok: false, code: null, stdout, stderr: `${stderr}\ntempo esgotado`, timeout: true });
      }, timeoutMs)
      : null;

    child.stdout.on('data', (chunk) => { stdout = (stdout + chunk.toString('utf8')).slice(-STDOUT_LIMIT); });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_LIMIT); });
    child.on('error', (err) => finish({ ok: false, code: null, stdout, stderr: err.message }));
    child.on('close', (code) => finish({ ok: code === 0, code, stdout, stderr }));
  });
}

/** Lê formato, faixas e capítulos de um arquivo com ffprobe. */
export async function probeMedia(ffprobePath, file, { timeoutMs = 30000, run = runTool } = {}) {
  const result = await run(
    ffprobePath,
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-show_chapters', file],
    { timeoutMs },
  );
  if (!result.ok) throw new Error((result.stderr || '').trim() || `ffprobe terminou com código ${result.code}`);
  try {
    return JSON.parse(result.stdout || '{}');
  } catch (err) {
    throw new Error(`resposta inválida do ffprobe: ${err.message}`);
  }
}

/* ------------------------------------------------------------------ datas do arquivo */

// O Node não expõe SetFileTime/CreationTime; no Windows o PowerShell define a
// data de criação. Variáveis de ambiente evitam problema de aspas com espaços
// ou acentos no caminho.
export const WINDOWS_TIMES_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  '$culture = [Globalization.CultureInfo]::InvariantCulture',
  '$style = [Globalization.DateTimeStyles]::RoundtripKind',
  '$item = Get-Item -LiteralPath $env:AV1_META_PATH',
  '$item.CreationTime = [datetime]::Parse($env:AV1_META_BIRTH, $culture, $style)',
  '$item.LastWriteTime = [datetime]::Parse($env:AV1_META_MTIME, $culture, $style)',
  '$item.LastAccessTime = [datetime]::Parse($env:AV1_META_ATIME, $culture, $style)',
].join('; ');

/**
 * Copia as datas do sistema de arquivos do original para o destino.
 * Modificação e acesso com `utimes` (todos os sistemas). No Windows, também
 * a data de criação, via PowerShell; falha nela vira aviso, não erro.
 */
export async function copyFileTimes(source, target, { platform = process.platform, timeoutMs = 20000, run = runTool } = {}) {
  const info = await stat(source);
  await utimes(target, info.atime, info.mtime);
  const result = {
    mtime: info.mtime.toISOString(),
    atime: info.atime.toISOString(),
    windowsCreation: false,
    warning: null,
  };
  if (platform === 'win32' && info.birthtimeMs > 0) {
    const powershell = await run(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_TIMES_SCRIPT],
      {
        timeoutMs,
        env: {
          ...process.env,
          AV1_META_PATH: resolve(target),
          AV1_META_BIRTH: new Date(info.birthtimeMs).toISOString(),
          AV1_META_MTIME: info.mtime.toISOString(),
          AV1_META_ATIME: info.atime.toISOString(),
        },
      },
    );
    result.windowsCreation = powershell.ok;
    if (!powershell.ok) {
      result.warning = `não foi possível definir a data de criação do Windows: ${(powershell.stderr || '').trim() || `powershell saiu com código ${powershell.code}`}`;
    }
  }
  return result;
}

/* ------------------------------------------------------------------ metadados */

/**
 * Aplica ao arquivo já codificado (`target`) os metadados do original (`source`).
 * Nunca lança: devolve `{ ok, error, warning, tags, streamTags, chapters,
 * timestamps, windowsCreation }`. `ok: false` significa que o remux ou a cópia
 * das datas falhou; o arquivo codificado é preservado nesse caso.
 */
export async function preserveMetadata({
  source,
  target,
  ffmpegPath = resolveFfmpeg(),
  ffprobePath = resolveFfprobe(),
  container = '',
  platform = process.platform,
  run = runTool,
  probe = probeMedia,
} = {}) {
  const summary = {
    ok: true,
    error: null,
    warning: null,
    tags: 0,
    streamTags: 0,
    chapters: 0,
    timestamps: false,
    windowsCreation: false,
  };
  if (!source || !target) {
    summary.ok = false;
    summary.error = 'origem ou destino não informado';
    return summary;
  }

  // 1) tags e capítulos do contêiner (remux sem reencodar)
  try {
    const sourceProbe = await probe(ffprobePath, source, { run });
    const targetProbe = await probe(ffprobePath, target, { run });
    const plan = C.metadataPlan(sourceProbe, targetProbe, { container: container || extname(target) });
    if (plan) {
      // O temporário fica ao lado do destino (rename atômico) e usa a mesma
      // extensão: o ffmpeg escolhe o muxer pela extensão.
      const ext = extname(target);
      const temp = join(dirname(target), `.${C.stem(target)}.av1meta-${process.pid}-${Date.now()}${ext}`);
      const args = [
        '-hide_banner', '-nostdin', '-loglevel', 'error', '-y',
        '-i', target,
        '-i', source,
        '-map', '0', '-c', 'copy',
        ...plan.args,
        temp,
      ];
      try {
        const remux = await run(ffmpegPath, args, { timeoutMs: 0 });
        if (!remux.ok) throw new Error((remux.stderr || '').trim() || `ffmpeg terminou com código ${remux.code}`);
        await rename(temp, target);
      } catch (err) {
        await rm(temp, { force: true }).catch(() => {});
        throw err;
      }
      summary.tags = plan.tags;
      summary.streamTags = plan.streamTagCount;
      summary.chapters = plan.chapters;
    }
  } catch (err) {
    summary.ok = false;
    summary.error = err.message;
  }

  // 2) datas do sistema de arquivos (mesmo se o remux falhou: o arquivo
  // codificado continua sendo o destino válido)
  try {
    const times = await copyFileTimes(source, target, { platform, run });
    summary.timestamps = true;
    summary.windowsCreation = times.windowsCreation;
    if (times.warning) summary.warning = times.warning;
  } catch (err) {
    summary.ok = false;
    const message = `datas do arquivo não copiadas: ${err.message}`;
    summary.error = summary.error ? `${summary.error}; ${message}` : message;
  }

  return summary;
}

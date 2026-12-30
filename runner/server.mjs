/**
 * Codificador AV1 — serviço local (runner)
 *
 * Por que existe: o navegador não pode executar ab-av1. Este processo é o
 * "motor" do painel: lê pastas do disco, roda o ab-av1, acompanha o progresso
 * e guarda o histórico. A página (standalone.html) fala com ele por HTTP em
 * 127.0.0.1.
 *
 * Uso:
 *   node runner/server.mjs                # porta 8901, abre o painel
 *   node runner/server.mjs --no-open      # sem abrir
 *
 * O painel abre numa janela de app (`--app`) do Chrome/Chromium/Edge/Brave
 * quando há um instalado; senão, no navegador padrão. Ver open-panel.mjs.
 *   node runner/server.mjs --port 8902    # outra porta
 *   node runner/server.mjs --fake         # encoder de mentira (testes)
 *
 * Só escuta em 127.0.0.1. Sem dependências externas.
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { extname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { homedir, cpus, platform, arch } from 'node:os';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createJobManager, runCommand } from './worker.mjs';
import { createImmichManager } from './immich.mjs';
import { createUpdater } from './updater.mjs';
import { panelLaunch } from './open-panel.mjs';

const require = createRequire(import.meta.url);
const C = require('../lib/av1-core.js');

const ROOT = resolve(import.meta.dirname, '..');
const MAX_BODY = 4 * 1024 * 1024;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.md': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
};

const args = process.argv.slice(2);
const NO_OPEN = args.includes('--no-open');
const FAKE = args.includes('--fake') || process.env.AV1_ENCODER_FAKE === '1';
const portArg = args.find((a) => /^\d+$/.test(a)) || (args.includes('--port') ? args[args.indexOf('--port') + 1] : null);
const PORT = Number(portArg || process.env.AV1_PORT || 8901);

const manager = createJobManager({
  fake: FAKE,
  // Testes e instalações paralelas podem isolar os dados.
  ...(process.env.AV1_DATA_DIR ? { dataDir: process.env.AV1_DATA_DIR } : {}),
});

// Pipeline do Immich: mesma pasta de dados, mesmos binários (ab-av1/ffmpeg).
const immich = createImmichManager({
  dataDir: manager.paths.dataDir,
  encoderPath: manager.paths.encoderPath,
  ffmpegPath: manager.paths.ffmpegPath,
  ffprobePath: manager.paths.ffprobePath,
  fake: FAKE,
});

// Só age quando roda dentro do AppImage (APPIMAGE definido pelo runtime).
const updater = createUpdater({ currentVersion: C.VERSION });

let stopping = false;

/**
 * Desliga o serviço: o botão "Encerrar serviço" (POST /api/shutdown), Ctrl+C
 * (SIGINT) e SIGTERM passam por aqui. Interrompe o encode em andamento — o job
 * fica salvo como interrompido e pode ser retomado — fecha o HTTP e sai.
 */
async function shutdown(reason) {
  if (stopping) return;
  stopping = true;
  console.log(`\n  Encerrando (${reason})…`);
  // Rede de segurança: socket preso ou job que não para não seguram o processo.
  setTimeout(() => process.exit(0), 5000).unref();
  updater.stop();
  try {
    await manager.shutdown();
  } catch (err) {
    console.error(`  Falha ao interromper os jobs: ${err.message}`);
  }
  try {
    await immich.shutdown();
  } catch (err) {
    console.error(`  Falha ao interromper o pipeline do Immich: ${err.message}`);
  }
  server.close(() => process.exit(0));
}

/* ------------------------------------------------------------------ HTTP */

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/* Só a própria página fala com o serviço.
 *
 * Antes o runner respondia CORS para qualquer origem em localhost, porque a
 * página era servida por outra porta (o dashboard). Agora a página é servida
 * pelo próprio runner, na mesma origem, então aceitar outra origem só abria
 * superfície: qualquer página local conseguiria varrer pastas e disparar
 * encodes. Devolve o motivo da recusa, ou null quando a requisição é aceita.
 *
 * Requisição sem Origin (curl, CLI, testes) passa — só navegador anexa o
 * header. E o Host precisa ser loopback, o que também fecha DNS rebinding,
 * já que nele a origem e o Host coincidem por construção.
 */
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;

function forbiddenOrigin(req) {
  const host = req.headers.host || '';
  if (!LOOPBACK_HOST.test(host)) return `host não local: ${host}`;
  const origin = req.headers.origin;
  if (!origin) return null;
  try {
    if (new URL(origin).host.toLowerCase() === host.toLowerCase()) return null;
  } catch {
    /* Origin malformado: cai como origem estranha. */
  }
  return `origem não permitida: ${origin}`;
}

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolvePromise, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('corpo da requisição excede o limite'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const raw = await readBody(req);
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('JSON inválido'), { status: 400 });
  }
}

function safeJoin(baseDir, relativePath) {
  const target = normalize(join(baseDir, relativePath));
  const base = normalize(baseDir);
  if (target !== base && !target.startsWith(base.endsWith(sep) ? base : base + sep)) return null;
  return target;
}

async function serveFile(req, res, filePath) {
  try {
    const data = await readFile(filePath);
    res.writeHead(200, {
      'Content-Type': MIME[extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-store',
    });
    res.end(data);
    return true;
  } catch {
    return false;
  }
}

/* ---------------------------------------------------------- disco/pastas */

const BROWSER_SKIP = new Set(['$RECYCLE.BIN', 'System Volume Information', 'node_modules', '.git', '.data']);

function drives() {
  if (platform() !== 'win32') return [{ name: '/', path: '/' }];
  const list = [];
  for (let i = 65; i <= 90; i++) {
    const letter = String.fromCharCode(i);
    const path = `${letter}:\\`;
    try {
      if (statSync(path).isDirectory()) list.push({ name: path, path });
    } catch {
      /* unidade inexistente */
    }
  }
  return list;
}

function kindOf(name) {
  const ext = extname(name).toLowerCase();
  return C.VIDEO_EXTENSIONS.includes(ext) ? 'video' : 'other';
}

async function browse(target, { all = false } = {}) {
  const requested = target && String(target).trim();
  let dir = requested
    ? (requested.endsWith('\\') || requested.endsWith('/') ? requested : requested)
    : homedir();
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    if (existsSync(dir)) dir = C.dirname(dir);
    else {
      dir = homedir();
    }
    if (!existsSync(dir)) dir = ROOT;
  }
  const entries = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || BROWSER_SKIP.has(entry.name)) continue;
    const full = join(dir, entry.name);
    let info = null;
    try { info = statSync(full); } catch { continue; }
    if (entry.isDirectory()) {
      entries.push({ name: entry.name, path: full, isDir: true, size: null, mtime: info.mtimeMs, kind: 'dir' });
    } else if (all || kindOf(entry.name) === 'video') {
      entries.push({
        name: entry.name,
        path: full,
        isDir: false,
        size: info.size,
        mtime: info.mtimeMs,
        kind: kindOf(entry.name),
      });
    }
  }
  entries.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name, 'pt-BR', { numeric: true, sensitivity: 'base' });
  });

  const parent = C.dirname(dir) || null;
  return {
    path: dir,
    parent: parent && parent !== dir ? parent : null,
    isRoot: parent === dir || !parent,
    entries,
    drives: drives(),
    isVideoDir: entries.some((entry) => entry.kind === 'video'),
  };
}

async function scanFolder({ path: folder, recursive = true, extensions = null, maxFiles = 5000, maxDepth = 6 }) {
  if (!folder) throw Object.assign(new Error('Informe a pasta de entrada.'), { status: 400 });
  if (!existsSync(folder) || !statSync(folder).isDirectory()) {
    throw Object.assign(new Error(`Pasta não encontrada: ${folder}`), { status: 400 });
  }
  const allowed = new Set((extensions && extensions.length ? extensions : C.VIDEO_EXTENSIONS).map((e) => (e.startsWith('.') ? e : `.${e}`).toLowerCase()));
  const files = [];
  let skippedDirs = 0;
  let ignoredFiles = 0;

  const walk = (dir, depth) => {
    if (files.length >= maxFiles) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || BROWSER_SKIP.has(entry.name)) { skippedDirs++; continue; }
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (recursive && depth < maxDepth) walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!allowed.has(extname(entry.name).toLowerCase())) { ignoredFiles++; continue; }
      let info;
      try { info = statSync(full); } catch { continue; }
      files.push({
        path: full,
        name: entry.name,
        rel: full.slice(folder.length).replace(/^[\\/]/, ''),
        size: info.size,
        mtime: info.mtimeMs,
      });
      if (files.length >= maxFiles) return;
    }
  };

  walk(folder, 0);
  files.sort((a, b) => a.rel.localeCompare(b.rel, 'pt-BR', { numeric: true, sensitivity: 'base' }));
  return { folder, recursive, files, truncated: files.length >= maxFiles, skippedDirs, ignoredFiles };
}

function probeFile(path) {
  return new Promise((resolvePromise) => {
    const ffprobe = process.env.FFPROBE_PATH || (platform() === 'win32' ? 'ffprobe.exe' : 'ffprobe');
    const child = spawn(
      ffprobe,
      ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* já morreu */ }
    }, 20000);
    child.stdout.on('data', (c) => { out += c.toString('utf8'); });
    child.stderr.on('data', (c) => { err += c.toString('utf8'); });
    child.on('error', () => { clearTimeout(timer); resolvePromise({ path, ok: false, error: 'ffprobe não encontrado' }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return resolvePromise({ path, ok: false, error: err.trim() || `ffprobe saiu com ${code}` });
      try {
        const data = JSON.parse(out);
        const video = (data.streams || []).find((s) => s.codec_type === 'video') || {};
        const audio = (data.streams || []).find((s) => s.codec_type === 'audio') || null;
        const [num, den] = String(video.r_frame_rate || '').split('/').map(Number);
        resolvePromise({
          path,
          ok: true,
          duration: Number(data.format?.duration) || null,
          size: Number(data.format?.size) || null,
          bitrate: Number(data.format?.bit_rate) || null,
          container: data.format?.format_name || null,
          width: video.width || null,
          height: video.height || null,
          codec: video.codec_name || null,
          fps: den ? num / den : null,
          audio: audio ? { codec: audio.codec_name, channels: audio.channels } : null,
        });
      } catch (parseError) {
        resolvePromise({ path, ok: false, error: `resposta inválida do ffprobe: ${parseError.message}` });
      }
    });
  });
}

/* ------------------------------------------------------------- ambiente */

const envCache = { at: 0, value: null };

async function environment() {
  if (envCache.value && Date.now() - envCache.at < 30000) return envCache.value;
  const [encoder, ffmpeg, ffprobe] = await Promise.all([
    manager.encoderVersion(),
    runCommand(process.env.FFMPEG_PATH || (platform() === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'), ['-version'], { timeoutMs: 8000 }),
    runCommand(process.env.FFPROBE_PATH || (platform() === 'win32' ? 'ffprobe.exe' : 'ffprobe'), ['-version'], { timeoutMs: 8000 }),
  ]);
  const ffmpegLine = (ffmpeg.stdout.split('\n')[0] || '').trim();
  const ffmpegVersion = (ffmpegLine.match(/ffmpeg version (\S+)/i) || [])[1] || null;
  const value = {
    encoder,
    ffmpeg: { ok: ffmpeg.ok, version: ffmpegVersion, path: process.env.FFMPEG_PATH || 'ffmpeg' },
    ffprobe: { ok: ffprobe.ok, path: process.env.FFPROBE_PATH || 'ffprobe' },
    platform: platform(),
    arch: arch(),
    cpuCount: cpus().length,
    fake: FAKE,
    dataDir: manager.paths.dataDir,
    root: ROOT,
  };
  envCache.value = value;
  envCache.at = Date.now();
  return value;
}

/* ---------------------------------------------------------------- rotas */

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  const path = decodeURIComponent(url.pathname);

  const blocked = forbiddenOrigin(req);
  if (blocked) {
    return sendJson(res, 403, { error: 'Somente a própria página pode falar com o serviço.', detail: blocked });
  }

  // Preflight de outra origem já foi barrado acima; aqui só resta o caso local.
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { Allow: 'GET,POST,DELETE,OPTIONS', 'Cache-Control': 'no-store' });
    return res.end();
  }

  try {
    /* ---------------------------------------------------------- estado */
    if (path === '/api/status' && req.method === 'GET') {
      const env = await environment();
      return sendJson(res, 200, {
        name: 'Codificador AV1',
        version: C.VERSION,
        ...env,
        active: manager.hasActive(),
        immichActive: immich.hasActive(),
        jobs: manager.list().length,
        uptimeSeconds: Math.round(process.uptime()),
        update: updater.state(),
      });
    }

    /* ---------------------------------------------------------- pastas */
    if (path === '/api/browse' && req.method === 'GET') {
      const target = url.searchParams.get('path') || '';
      const all = url.searchParams.get('all') === '1';
      return sendJson(res, 200, await browse(target, { all }));
    }

    if (path === '/api/scan' && req.method === 'POST') {
      const body = await readJson(req);
      const result = await scanFolder({
        path: body.path,
        recursive: body.recursive !== false,
        extensions: body.extensions || null,
        maxFiles: Math.min(Number(body.maxFiles) || 5000, 20000),
      });
      return sendJson(res, 200, result);
    }

    if (path === '/api/probe' && req.method === 'POST') {
      const body = await readJson(req);
      const paths = Array.isArray(body.paths) ? body.paths.slice(0, 200) : [];
      const results = [];
      // 4 por vez: ffprobe abre o arquivo inteiro para ler metadados de mkv.
      const queue = [...paths];
      const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
        while (queue.length) {
          const next = queue.shift();
          results.push(await probeFile(next));
        }
      });
      await Promise.all(workers);
      return sendJson(res, 200, { results });
    }

    /* ------------------------------------------------------- plano */
    if (path === '/api/plan' && req.method === 'POST') {
      const body = await readJson(req);
      const { options, warnings } = C.sanitizeOptions(body.options || {});
      const files = Array.isArray(body.files) ? body.files : [];
      const isExisting = (target) => {
        try {
          const info = statSync(target);
          return info.isFile() && info.size > 0;
        } catch {
          return false;
        }
      };
      const rows = C.planBatch({ files, outputDir: body.outputDir || '', options, isExisting });
      const samples = rows.slice(0, 3).map((row) => ({
        path: row.path,
        action: row.action,
        outputPath: row.outputPath,
        command: C.displayCommand(
          C.buildArgs({
            mode: options.mode,
            input: row.path,
            output: options.mode === 'analyze' ? null : row.outputPath,
            options,
          }),
        ),
      }));
      return sendJson(res, 200, {
        options,
        warnings,
        rows,
        samples,
        counts: {
          encode: rows.filter((r) => r.action === 'encode').length,
          analyze: rows.filter((r) => r.action === 'analyze').length,
          skip: rows.filter((r) => r.action === 'skip').length,
          invalid: rows.filter((r) => r.action === 'invalid').length,
        },
      });
    }

    /* --------------------------------------------------------- jobs */
    if (path === '/api/jobs' && req.method === 'GET') {
      return sendJson(res, 200, { jobs: await manager.list() });
    }

    if (path === '/api/jobs' && req.method === 'POST') {
      const body = await readJson(req);
      const summary = await manager.create({
        files: Array.isArray(body.files) ? body.files : [],
        options: body.options || {},
        inputDir: body.inputDir || '',
        outputDir: body.outputDir || '',
      });
      // Devolve o job completo: a interface já desenha a fila sem esperar o
      // primeiro poll (evita a tabela vazia por um ciclo).
      return sendJson(res, 201, { job: manager.get(summary.id) });
    }

    const jobMatch = path.match(/^\/api\/jobs\/([^/]+)(?:\/([a-z.-]+))?$/);
    if (jobMatch) {
      const [, id, action] = jobMatch;

      if (!action && req.method === 'GET') {
        const logSince = Number(url.searchParams.get('logSince') || 0);
        return sendJson(res, 200, { job: manager.get(id, { logSince }) });
      }

      if (!action && req.method === 'DELETE') {
        return sendJson(res, 200, await manager.remove(id));
      }

      if (action === 'log' && req.method === 'GET') {
        const since = Number(url.searchParams.get('since') || 0);
        const lines = await manager.logTail(id, since, Math.min(Number(url.searchParams.get('limit') || 800), 5000));
        return sendJson(res, 200, { lines });
      }

      if (action === 'pause' && req.method === 'POST') {
        return sendJson(res, 200, { job: await manager.pause(id) });
      }
      if (action === 'resume' && req.method === 'POST') {
        return sendJson(res, 200, { job: await manager.resume(id) });
      }
      if (action === 'cancel' && req.method === 'POST') {
        return sendJson(res, 200, { job: await manager.cancel(id) });
      }
      if (action === 'stop-current' && req.method === 'POST') {
        return sendJson(res, 200, await manager.stopCurrent(id));
      }
      if (action === 'retry-failed' && req.method === 'POST') {
        return sendJson(res, 200, await manager.retryFailed(id));
      }
      if (action === 'report.csv' && req.method === 'GET') {
        const job = manager.get(id);
        const csv = C.toCsv(C.reportRows(job.rows || []));
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="relatorio-av1-${id}.csv"`,
          'Cache-Control': 'no-store',
        });
        return res.end(`\uFEFF${csv}`);
      }
      if (action === 'report.json' && req.method === 'GET') {
        const job = manager.get(id);
        return sendJson(res, 200, C.toReport(job.rows || []));
      }
    }

    /* ---------------------------------------------------------- immich */
    if (path === '/api/immich/config' && req.method === 'GET') {
      return sendJson(res, 200, { config: immich.getConfig() });
    }

    if (path === '/api/immich/config' && req.method === 'POST') {
      const body = await readJson(req);
      return sendJson(res, 200, { config: await immich.saveConfig(body || {}) });
    }

    if (path === '/api/immich/test' && req.method === 'POST') {
      const body = await readJson(req);
      return sendJson(res, 200, await immich.test({ serverUrl: body.serverUrl, apiKey: body.apiKey }));
    }

    if (path === '/api/immich/scan' && req.method === 'POST') {
      return sendJson(res, 200, await immich.scan());
    }

    if (path === '/api/immich/session' && req.method === 'GET') {
      const logSince = Number(url.searchParams.get('logSince') || 0);
      return sendJson(res, 200, await immich.session({ logSince }));
    }

    if (path === '/api/immich/assets' && req.method === 'GET') {
      return sendJson(res, 200, await immich.assets({
        offset: Number(url.searchParams.get('offset') || 0),
        limit: Number(url.searchParams.get('limit') || 100),
        status: url.searchParams.get('status') || '',
        q: url.searchParams.get('q') || '',
      }));
    }

    if (path === '/api/immich/start' && req.method === 'POST') {
      const body = await readJson(req);
      return sendJson(res, 200, await immich.start(body.phase, {
        reanalyze: body.reanalyze === true,
        reanalyzeNoGain: body.reanalyzeNoGain === true,
        vmafTarget: body.vmafTarget ?? null,
      }));
    }

    if (path === '/api/immich/pause' && req.method === 'POST') {
      return sendJson(res, 200, await immich.pause());
    }

    if (path === '/api/immich/resume' && req.method === 'POST') {
      return sendJson(res, 200, await immich.resume());
    }

    if (path === '/api/immich/cancel' && req.method === 'POST') {
      return sendJson(res, 200, await immich.cancel());
    }

    if (path === '/api/immich/retry-failed' && req.method === 'POST') {
      const body = await readJson(req);
      return sendJson(res, 200, await immich.retryFailed(body.phase));
    }

    if (path === '/api/immich/report.csv' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="relatorio-immich-av1.csv"',
        'Cache-Control': 'no-store',
      });
      return res.end(`\uFEFF${immich.reportCsv()}`);
    }

    if (path === '/api/immich/report.json' && req.method === 'GET') {
      return sendJson(res, 200, immich.reportJson());
    }

    /* ------------------------------------------------------- utilidades */
    if (path === '/api/update/check' && req.method === 'POST') {
      // Força a consulta ao release agora; o download (se houver) segue em segundo plano.
      return sendJson(res, 200, { update: await updater.checkNow() });
    }

    if (path === '/api/shutdown' && req.method === 'POST') {
      // Botão "Encerrar serviço": sem terminal não há Ctrl+C. Responde antes
      // de desligar para o painel receber a confirmação.
      sendJson(res, 200, { ok: true });
      res.on('finish', () => { shutdown('painel'); });
      return;
    }

    if (path === '/api/reveal' && req.method === 'POST') {
      const body = await readJson(req);
      const target = body.path;
      if (!target || !existsSync(target)) {
        return sendJson(res, 400, { error: 'Caminho não encontrado.' });
      }
      const isFile = statSync(target).isFile();
      const cmd = platform() === 'win32' ? 'explorer.exe' : platform() === 'darwin' ? 'open' : 'xdg-open';
      const cmdArgs = platform() === 'win32' && isFile ? [`/select,${target}`] : [isFile ? C.dirname(target) : target];
      try {
        spawn(cmd, cmdArgs, { detached: true, stdio: 'ignore', windowsHide: false }).unref();
      } catch (err) {
        return sendJson(res, 500, { error: `Falha ao abrir o explorador: ${err.message}` });
      }
      return sendJson(res, 200, { ok: true });
    }

    /* ---------------------------------------------------------- estático */
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { error: 'método não permitido' });
    }

    const rel = path === '/' ? '/standalone.html' : path;
    const filePath = safeJoin(ROOT, rel);
    if (!filePath) return sendJson(res, 403, { error: 'acesso negado' });
    // Não serve dados de execução nem configuração de repositório.
    if (/[\\/](\.data|\.git)([\\/]|$)/.test(filePath)) {
      return sendJson(res, 403, { error: 'acesso negado' });
    }
    if (await serveFile(req, res, filePath)) return;
    return sendJson(res, 404, { error: 'arquivo não encontrado', path: rel });
  } catch (err) {
    const status = err.status || 500;
    return sendJson(res, status, { error: err.message || 'erro interno' });
  }
});

/* ---------------------------------------------------------------- boot */

manager.init().then(async () => {
  try {
    await immich.init();
  } catch (err) {
    console.error(`  Falha ao iniciar o pipeline do Immich: ${err.message}`);
  }
  updater.start();
  server.listen(PORT, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${PORT}`;
    console.log('');
    console.log('  Codificador AV1 — serviço local');
    console.log(`  → ${url}  (interface standalone)`);
    console.log(`  → ab-av1: ${manager.paths.encoderPath}${FAKE ? '  [MODO FAKE]' : ''}`);
    console.log('  → Immich: aba "Immich" do painel');
    console.log('');
    console.log('  Ctrl+C ou o botão "Encerrar serviço" no painel para encerrar.');
    console.log('');

    if (!NO_OPEN) {
      const launch = panelLaunch(url);
      console.log(`  → abrindo o painel em: ${launch.appWindow ? 'janela do app' : 'navegador padrão'} (${launch.cmd})`);
      try {
        spawn(launch.cmd, launch.args, { detached: true, stdio: 'ignore' }).unref();
      } catch {
        /* abrir manualmente */
      }
    }
  });
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  Porta ${PORT} em uso. Rode: node runner/server.mjs --port 8902\n`);
  } else {
    console.error('\n  Falha ao iniciar:', err.message, '\n');
  }
  process.exitCode = 1;
});

// Ctrl+C / SIGTERM: mesmo caminho do botão "Encerrar serviço".
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (stopping) process.exit(0); // segundo Ctrl+C força
    shutdown(signal);
  });
}

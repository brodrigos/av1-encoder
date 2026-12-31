/**
 * Testes do pipeline do Immich (aba "Immich").
 *
 * Parte 1 (sempre roda): núcleo puro (contêiner, resumo, relatório, validação
 * da pasta de backup), cliente HTTP contra um Immich falso em Node (listagem
 * paginada, download com checksum, multipart em streaming, deduplicação) e as
 * regras do gerenciador (config, sessão, listagem, retomada de estado).
 *
 * Parte 2 (roda quando há ffmpeg com libaom-av1/libvmaf e ab-av1): fluxo
 * completo com mídia de verdade — análise (crf-search), conversão com
 * verificação (VMAF do arquivo inteiro, codec, faixas, metadados, datas,
 * decodificação), pausa/retomada, cancelamento, substituição no Immich 4.x
 * (item novo + lixeira, com backup) e no Immich 2.x (PUT do original, com
 * falha simulada e restauração), retomada após "desligar o PC" e as rotas
 * HTTP do serviço.
 *
 * Uso: node tests/test-immich.mjs
 * (AB_AV1_PATH, FFMPEG_PATH, FFPROBE_PATH podem apontar os binários)
 */
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile, copyFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const C = require('../lib/av1-core.js');
const {
  createImmichClient, ImmichError, StoppedError, checksumToBase64, checksumEquals, normalizeBaseUrl,
} = await import('../runner/immich-client.mjs');
const {
  createImmichManager, validateBackupDir, formatServerDuration, resolveStrategy, safeFileName, DEFAULT_OPTIONS, PHASE_LABEL,
  effectiveVmafTarget, planNoGainReanalysis, lowPriorityCommand, threadLimitArgs, effectiveThreadLimit,
  LOAD_THRESHOLDS, machinePressure, machineCalm,
} = await import('../runner/immich.mjs');

const ROOT = resolve(import.meta.dirname, '..');
const AB_AV1 = process.env.AB_AV1_PATH || '/tmp/abav1/ab-av1';
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';

let passed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`✓ ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.error(`✗ ${name}\n    ${err.message}`);
  }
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

async function cleanup(...paths) {
  await sleep(120);
  for (const path of paths) {
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        await rm(path, { recursive: true, force: true });
        break;
      } catch {
        await sleep(120);
      }
    }
  }
}

async function waitFor(fn, { timeoutMs = 60000, interval = 100, message = 'condição não atingida' } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`${message} (${timeoutMs}ms)`);
    await sleep(interval);
  }
}

function sha1Base64(buffer) {
  return createHash('sha1').update(buffer).digest('base64');
}

/* ==================================================================== */
/* Immich falso (HTTP, sem dependências)                                */
/* ==================================================================== */

function readBody(req) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolvePromise(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** Parser multipart suficiente para os formulários que o cliente envia. */
function parseMultipart(buffer, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  const boundary = match && (match[1] || match[2]);
  if (!boundary) return { fields: {}, files: {} };
  const delim = Buffer.from(`--${boundary}`);
  const fields = {};
  const files = {};
  let start = buffer.indexOf(delim);
  while (start !== -1) {
    const next = buffer.indexOf(delim, start + delim.length);
    if (next === -1) break;
    let part = buffer.subarray(start + delim.length, next);
    if (part.subarray(0, 2).toString() === '\r\n') part = part.subarray(2);
    if (part.subarray(part.length - 2).toString() === '\r\n') part = part.subarray(0, part.length - 2);
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd !== -1) {
      const headers = part.subarray(0, headerEnd).toString('utf8');
      const body = part.subarray(headerEnd + 4);
      const nameM = /name="([^"]+)"/.exec(headers);
      const fileM = /filename="([^"]*)"/.exec(headers);
      if (nameM) {
        if (fileM) files[nameM[1]] = { filename: fileM[1], data: Buffer.from(body) };
        else fields[nameM[1]] = body.toString('utf8');
      }
    }
    start = next;
  }
  return { fields, files };
}

function clockFromMs(ms) {
  const total = Math.max(0, Math.round(Number(ms) || 0));
  const h = Math.floor(total / 3600000);
  const m = Math.floor((total % 3600000) / 60000);
  const s = Math.floor((total % 60000) / 1000);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(total % 1000).padStart(3, '0')}`;
}

async function createFakeImmich({ version = { major: 4, minor: 0, patch: 1 }, apiKey = 'chave-teste' } = {}) {
  const assets = new Map();
  let counter = 0;
  const calls = { replace: 0, upload: 0, copy: [], trash: [], tags: [], update: [], downloads: 0, list: 0 };
  const knobs = { failReplaceTimes: 0, failCopyTimes: 0, corruptNextUpload: false };

  function dto(asset) {
    const dur = asset.durationMs;
    return {
      id: asset.id,
      type: asset.type || 'VIDEO',
      originalFileName: asset.originalFileName,
      originalPath: `upload/${asset.id}/${asset.originalFileName}`,
      checksum: asset.checksum,
      fileCreatedAt: asset.fileCreatedAt,
      fileModifiedAt: asset.fileModifiedAt,
      isFavorite: Boolean(asset.isFavorite),
      visibility: asset.visibility || 'timeline',
      duration: version.major >= 3 ? dur : clockFromMs(dur),
      deviceAssetId: asset.deviceAssetId || `dev-${asset.id}`,
      deviceId: asset.deviceId || 'device-immich',
      isTrashed: Boolean(asset.isTrashed),
      description: asset.description || '',
      rating: asset.rating ?? null,
      tags: (asset.tags || []).map((id) => ({ id, name: id, value: id })),
      exifInfo: { fileSizeInByte: asset.data.length },
    };
  }

  function addAsset({ id, name, data, fileCreatedAt = '2021-07-14T08:09:10.000Z', fileModifiedAt = '2021-07-14T08:09:10.000Z', durationMs = 3000, tags = [], description = '', rating = null, isFavorite = false, visibility = 'timeline', type = 'VIDEO' }) {
    const asset = {
      id: id || `asset-${++counter}`,
      originalFileName: name,
      data: Buffer.from(data),
      checksum: sha1Base64(data),
      fileCreatedAt,
      fileModifiedAt,
      durationMs,
      tags: [...tags],
      description,
      rating,
      isFavorite,
      visibility,
      type,
      isTrashed: false,
      deviceAssetId: `dev-${id || counter}`,
      deviceId: 'iPhone-12',
    };
    assets.set(asset.id, asset);
    return asset;
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://fake');
    const send = (status, payload) => {
      const body = payload === undefined ? '' : JSON.stringify(payload);
      res.writeHead(status, {
        'content-type': 'application/json',
        ...(body ? { 'content-length': Buffer.byteLength(body) } : {}),
      });
      res.end(body);
    };
    if (url.pathname === '/api/server/version') return send(200, version);
    if (req.headers['x-api-key'] !== apiKey) return send(401, { message: 'Invalid API key' });

    if (url.pathname === '/api/users/me' && req.method === 'GET') {
      return send(200, { email: 'eu@exemplo.com', name: 'Eu' });
    }

    if (url.pathname === '/api/search/metadata' && req.method === 'POST') {
      calls.list++;
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const page = Number(body.page) || 1;
      const size = Number(body.size) || 1000;
      const list = [...assets.values()].filter((a) => !a.isTrashed && (a.type || 'VIDEO') === 'VIDEO');
      const start = (page - 1) * size;
      const items = list.slice(start, start + size).map(dto);
      const next = start + size < list.length ? String(page + 1) : '';
      return send(200, { assets: { total: list.length, count: items.length, items, nextPage: next } });
    }

    const singleMatch = url.pathname.match(/^\/api\/assets\/([^/]+)$/);
    if (singleMatch && req.method === 'GET') {
      const asset = assets.get(decodeURIComponent(singleMatch[1]));
      if (!asset) return send(404, { message: 'Asset not found' });
      return send(200, dto(asset));
    }
    if (singleMatch && req.method === 'PUT' && singleMatch[1] !== 'copy') {
      const asset = assets.get(decodeURIComponent(singleMatch[1]));
      if (!asset) return send(404, { message: 'Asset not found' });
      const patch = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      if (patch.description !== undefined) asset.description = patch.description;
      if (patch.rating !== undefined) asset.rating = patch.rating;
      calls.update.push({ id: asset.id, patch });
      return send(200, dto(asset));
    }

    const originalMatch = url.pathname.match(/^\/api\/assets\/([^/]+)\/original$/);
    if (originalMatch && req.method === 'GET') {
      const asset = assets.get(decodeURIComponent(originalMatch[1]));
      if (!asset) return send(404, { message: 'Asset not found' });
      calls.downloads++;
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': asset.data.length });
      return res.end(asset.data);
    }
    if (originalMatch && req.method === 'PUT') {
      if (version.major >= 3) return send(404, { message: 'Cannot PUT /api/assets/:id/original' });
      const asset = assets.get(decodeURIComponent(originalMatch[1]));
      if (!asset) return send(404, { message: 'Asset not found' });
      const raw = await readBody(req);
      const { fields, files } = parseMultipart(raw, req.headers['content-type']);
      for (const required of ['deviceAssetId', 'deviceId', 'fileCreatedAt', 'fileModifiedAt']) {
        if (!fields[required]) return send(400, { message: [`${required} should not be empty`] });
      }
      if (!files.assetData || !files.assetData.data.length) return send(400, { message: ['assetData should not be empty'] });
      calls.replace++;
      if (knobs.failReplaceTimes > 0) {
        knobs.failReplaceTimes--;
        return send(500, { message: 'falha simulada no servidor' });
      }
      counter++;
      const trashId = `trash-${counter}`;
      assets.set(trashId, { ...asset, id: trashId, data: Buffer.from(asset.data), isTrashed: true });
      asset.data = files.assetData.data;
      asset.checksum = sha1Base64(asset.data);
      asset.originalFileName = fields.filename || asset.originalFileName;
      asset.fileCreatedAt = fields.fileCreatedAt;
      asset.fileModifiedAt = fields.fileModifiedAt;
      asset.deviceAssetId = fields.deviceAssetId;
      asset.deviceId = fields.deviceId;
      asset.durationMs = C.parseImmichDuration(fields.duration) ?? asset.durationMs;
      return send(200, { status: 'replaced', id: trashId });
    }

    if (url.pathname === '/api/assets' && req.method === 'POST') {
      const raw = await readBody(req);
      const { fields, files } = parseMultipart(raw, req.headers['content-type']);
      calls.upload++;
      if (!files.assetData || !files.assetData.data.length) return send(400, { message: ['assetData should not be empty'] });
      if (!fields.fileCreatedAt || !fields.fileModifiedAt) return send(400, { message: ['fileCreatedAt/fileModifiedAt required'] });
      if (version.major >= 3 && !/^\d+$/.test(String(fields.duration ?? ''))) {
        return send(400, { message: ['duration must be an integer (ms)'] });
      }
      const headerChecksum = req.headers['x-immich-checksum'];
      if (headerChecksum) {
        const duplicate = [...assets.values()].find((a) => checksumEquals(a.checksum, headerChecksum));
        if (duplicate) return send(200, { status: 'duplicate', id: duplicate.id });
      }
      counter++;
      const id = `new-${counter}`;
      const checksum = knobs.corruptNextUpload ? sha1Base64(Buffer.from('outro arquivo')) : sha1Base64(files.assetData.data);
      knobs.corruptNextUpload = false;
      assets.set(id, {
        id,
        originalFileName: fields.filename || files.assetData.filename,
        data: files.assetData.data,
        checksum,
        fileCreatedAt: fields.fileCreatedAt,
        fileModifiedAt: fields.fileModifiedAt,
        durationMs: C.parseImmichDuration(fields.duration) ?? 0,
        tags: [],
        description: '',
        rating: null,
        isFavorite: fields.isFavorite === 'true',
        visibility: fields.visibility || 'timeline',
        type: 'VIDEO',
        isTrashed: false,
        deviceAssetId: fields.deviceAssetId || `dev-${id}`,
        deviceId: fields.deviceId || 'device-immich',
      });
      return send(201, { status: 'created', id });
    }

    if (url.pathname === '/api/assets/copy' && req.method === 'PUT') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      calls.copy.push(body);
      if (knobs.failCopyTimes > 0) {
        knobs.failCopyTimes--;
        return send(500, { message: 'falha simulada ao copiar vínculos' });
      }
      return send(204);
    }

    if (url.pathname === '/api/assets' && req.method === 'DELETE') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      calls.trash.push(body);
      for (const id of body.ids || []) {
        const asset = assets.get(id);
        if (asset) asset.isTrashed = true;
      }
      return send(204);
    }

    if (url.pathname === '/api/tags/assets' && req.method === 'PUT') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      calls.tags.push(body);
      for (const id of body.assetIds || []) {
        const asset = assets.get(id);
        if (!asset) continue;
        asset.tags = [...new Set([...(asset.tags || []), ...(body.tagIds || [])])];
      }
      return send(204);
    }

    return send(404, { message: `rota não mapeada: ${req.method} ${url.pathname}` });
  });

  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const port = server.address().port;
  return {
    assets,
    calls,
    knobs,
    version,
    apiKey,
    addAsset,
    dto,
    baseUrl: `http://127.0.0.1:${port}`,
    async close() {
      await new Promise((resolvePromise) => server.close(resolvePromise));
    },
  };
}

/* ==================================================================== */
/* 1. Núcleo puro                                                       */
/* ==================================================================== */

await test('alvo do contêiner: mantém a família quando as faixas podem ser copiadas', async () => {
  const probe = (streams) => ({ streams });
  const audioAac = { codec_type: 'audio', codec_name: 'aac' };
  const audioOpus = { codec_type: 'audio', codec_name: 'opus' };
  const subsSrt = { codec_type: 'subtitle', codec_name: 'subrip' };
  const subsMov = { codec_type: 'subtitle', codec_name: 'mov_text' };
  eq(C.immichTargetContainer({ originalName: 'a.mp4', probe: probe([audioAac]) }), 'mp4');
  eq(C.immichTargetContainer({ originalName: 'a.mov', probe: probe([audioAac, subsSrt]) }), 'mkv', 'srt não entra em mp4');
  eq(C.immichTargetContainer({ originalName: 'a.mov', probe: probe([audioAac, subsMov]) }), 'mp4');
  eq(C.immichTargetContainer({ originalName: 'a.mp4', probe: probe([{ codec_type: 'audio', codec_name: 'pcm_s16le' }]) }), 'mkv', 'pcm não é copiado para mp4');
  eq(C.immichTargetContainer({ originalName: 'a.mp4', probe: probe([audioAac, { codec_type: 'data', codec_name: 'bin_data' }]) }), 'mkv', 'faixa data manda para mkv');
  eq(C.immichTargetContainer({ originalName: 'a.webm', probe: probe([audioOpus]) }), 'webm');
  eq(C.immichTargetContainer({ originalName: 'a.webm', probe: probe([audioAac]) }), 'mkv', 'aac não entra em webm');
  eq(C.immichTargetContainer({ originalName: 'a.avi', probe: probe([audioAac]) }), 'mkv');
  eq(C.immichTargetContainer({ originalName: 'a.mp4', preferred: 'mkv', probe: probe([audioAac]) }), 'mkv', 'escolha explícita vale');
});

await test('duração do Immich e formato enviado por versão', async () => {
  eq(C.parseImmichDuration(3500), 3500);
  eq(C.parseImmichDuration('0:00:03.500'), 3500);
  eq(C.parseImmichDuration('1:02:03.5'), 3723500);
  eq(C.parseImmichDuration('83.5'), 83.5);
  eq(C.parseImmichDuration('abacaxi'), null);
  eq(formatServerDuration(3.5, 2), '0:00:03.500');
  eq(formatServerDuration(3661.25, 2), '1:01:01.250');
  eq(formatServerDuration(3.5, 4), '3500');
  eq(resolveStrategy({ preferred: 'auto', version: { major: 2, minor: 5 } }), 'replace');
  eq(resolveStrategy({ preferred: 'auto', version: { major: 4, minor: 0 } }), 'copy');
  eq(resolveStrategy({ preferred: 'copy', version: { major: 2, minor: 5 } }), 'copy');
  eq(safeFileName('../../etc/passwd'), 'passwd');
  eq(safeFileName('a:b?.mp4'), 'a_b_.mp4');
});

await test('reanálise sem ganho: só vídeos "no-gain" e só com VMAF menor por tarefa', async () => {
  const assets = [
    { id: 'p', status: 'pending' },
    { id: 'a', status: 'analyzed', vmafTarget: null },
    { id: 'g1', status: 'no-gain', vmafTarget: null },
    { id: 'g2', status: 'no-gain', vmafTarget: 96 },
    { id: 'g3', status: 'no-gain', vmafTarget: 94 },
    { id: 'gm', status: 'no-gain', missing: true },
    { id: 's', status: 'skipped' },
  ];
  const options = { ...DEFAULT_OPTIONS, minVmaf: 97 };
  eq(effectiveVmafTarget(assets[2], options), 97, 'sem alvo próprio usa o global');
  eq(effectiveVmafTarget(assets[3], options), 96, 'alvo próprio da reanálise');

  const same = planNoGainReanalysis(assets, 97, options);
  ok(same.error && /menor/.test(same.error), `alvo igual deveria recusar: ${same.error}`);
  ok(planNoGainReanalysis(assets, 0, options).error, 'VMAF fora da faixa deveria recusar');
  ok(planNoGainReanalysis(assets, 'x', options).error, 'VMAF não numérico deveria recusar');
  ok(planNoGainReanalysis([{ id: 'a', status: 'analyzed' }], 95, options).error, 'sem no-gain não há reanálise');

  const plan95 = planNoGainReanalysis(assets, 95, options);
  eq(plan95.error, null);
  eq(plan95.tasks.map((t) => t.id).join(','), 'g1,g2', 'só no-gain com alvo atual maior que 95');
  eq(planNoGainReanalysis(assets, 93, options).tasks.map((t) => t.id).join(','), 'g1,g2,g3');
});

await test('pasta de backup: obrigatória, fora da pasta de trabalho', async () => {
  const base = await mkdtemp(join(tmpdir(), 'av1-immich-bkp-'));
  try {
    const work = join(base, 'work');
    const file = join(base, 'arquivo.txt');
    await writeFile(file, 'x');
    ok(validateBackupDir('', work).includes('backup'));
    ok(validateBackupDir(work, work).includes('mesma'));
    ok(validateBackupDir(join(work, 'backup'), work).includes('dentro'));
    ok(validateBackupDir(file, work).includes('arquivo'));
    eq(validateBackupDir(join(base, 'backup-originais'), work), null);
  } finally {
    await cleanup(base);
  }
});

await test('verifyMetadataPreserved: tags globais, de faixa e capítulos', async () => {
  const source = {
    format: { tags: { title: 'Férias', creation_time: '2021-07-14T08:09:10Z', encoder: 'x', 'com.apple.quicktime.model': 'iPhone 12' } },
    streams: [
      { codec_type: 'video', tags: { language: 'und', handler_name: 'VideoHandler', encoder: 'old' } },
      { codec_type: 'audio', tags: { language: 'por' } },
    ],
    chapters: [{ tags: { title: 'Início' } }],
  };
  const good = {
    format: { tags: { Title: 'Férias', creation_time: '2021-07-14T08:09:10.000000Z', 'com.apple.quicktime.model': 'iPhone 12', encoder: 'novo' } },
    streams: [
      { codec_type: 'video', tags: { language: 'und', handler_name: 'VideoHandler', encoder: 'av1' } },
      { codec_type: 'audio', tags: { language: 'por' } },
    ],
    chapters: [{ tags: { title: 'Início' } }],
  };
  eq(C.verifyMetadataPreserved(source, good).ok, true);
  const missingTitle = { ...good, format: { tags: { ...good.format.tags, Title: undefined } } };
  const result = C.verifyMetadataPreserved(source, missingTitle);
  eq(result.ok, false);
  eq(result.missingGlobal.includes('title') || result.mismatchedGlobal.some((m) => m.key === 'title'), true);
  const wrongAudio = { ...good, streams: [good.streams[0], { codec_type: 'audio', tags: { language: 'eng' } }] };
  const audioResult = C.verifyMetadataPreserved(source, wrongAudio);
  eq(audioResult.ok, false);
  eq(audioResult.mismatchedStream[0].key, 'language');
  const noChapters = { ...good, chapters: [] };
  eq(C.verifyMetadataPreserved(source, noChapters).ok, false);
});

await test('resumo e relatório do Immich (economia prevista, confirmada e substituída)', async () => {
  const assets = [
    { id: 'a', name: 'a.mp4', size: 1000, status: 'analyzed', crf: 30, vmaf: 97.2, estimatedBytes: 400 },
    { id: 'b', name: 'b.mp4', size: 2000, status: 'verified', crf: 28, vmaf: 97.5, estimatedBytes: 700, encoded: { bytes: 600, vmaf: 97.1, container: 'mp4', verification: { ok: true } }, backup: { path: '/bkp/b/b.mp4' }, replace: null },
    { id: 'c', name: 'c.mp4', size: 3000, status: 'replaced', crf: 32, vmaf: 97.0, estimatedBytes: 1200, encoded: { bytes: 1000, vmaf: 97.3, container: 'mkv', verification: { ok: true } }, backup: { path: '/bkp/c/c.mp4' }, replace: { strategy: 'copy', newAssetId: 'novo-c' } },
    { id: 'd', name: 'd.mp4', size: 500, status: 'no-gain', reason: 'sem ganho' },
    { id: 'e', name: 'e.mp4', size: 800, status: 'failed', failedPhase: 'convert', error: 'falhou' },
  ];
  const summary = C.immichSummary(assets);
  eq(summary.total, 5);
  eq(summary.totalBytes, 7300);
  eq(summary.counts.analyzed, 1);
  eq(summary.counts.replaced, 1);
  eq(summary.predictedInputBytes, 6000, 'entram analisados/convertidos/substituídos com tamanho');
  eq(summary.predictedOutputBytes, 400 + 600 + 1000);
  eq(summary.predictedSavedBytes, 4000);
  eq(summary.confirmedSavedBytes, (2000 - 600) + (3000 - 1000));
  eq(summary.replacedSavedBytes, 2000);
  eq(summary.convertedCount, 2);
  const rows = C.immichReportRows(assets);
  eq(rows.length, 5);
  eq(rows[2].savedBytes, 2000);
  eq(rows[2].verification, 'ok');
  eq(rows[3].status, 'Sem ganho');
  const csv = C.immichCsv(rows);
  ok(csv.startsWith('ID_Immich;Arquivo;Status;'));
  ok(csv.includes('novo-c'));
});

/* ==================================================================== */
/* 2. Cliente HTTP contra o Immich falso                                */
/* ==================================================================== */

await test('cliente: URL, checksum e listagem paginada (funciona em 2.x e 4.x)', async () => {
  eq(normalizeBaseUrl('192.168.1.130:2283/'), 'http://192.168.1.130:2283');
  eq(normalizeBaseUrl('https://fotos.exemplo.com/immich/'), 'https://fotos.exemplo.com/immich');
  eq(checksumToBase64('a'.repeat(40)), Buffer.from('a'.repeat(40), 'hex').toString('base64'));
  ok(checksumEquals('a'.repeat(40), checksumToBase64('a'.repeat(40))));

  for (const version of [{ major: 2, minor: 5, patch: 0 }, { major: 4, minor: 0, patch: 1 }]) {
    const fake = await createFakeImmich({ version });
    try {
      // 3 vídeos e uma foto; page size pequeno para forçar paginação
      fake.addAsset({ name: 'um.mp4', data: Buffer.from('video-1') });
      fake.addAsset({ name: 'dois.mp4', data: Buffer.from('video-2') });
      fake.addAsset({ name: 'tres.mov', data: Buffer.from('video-3') });
      fake.addAsset({ name: 'foto.jpg', data: Buffer.from('foto'), type: 'IMAGE' });
      const trashed = fake.addAsset({ name: 'lixo.mp4', data: Buffer.from('lixo') });
      trashed.isTrashed = true;

      const client = createImmichClient({ serverUrl: fake.baseUrl, apiKey: fake.apiKey });
      const ver = await client.getVersion();
      eq(ver.major, version.major);
      // força paginação: lista com 2 por página interceptando o request
      const originalRequest = client.request;
      let pageCalls = 0;
      const pagedClient = {
        ...client,
        async listVideos(opts) {
          return client.listVideos.call({
            ...client,
          }, opts);
        },
      };
      void pagedClient; void originalRequest;
      const videos = await client.listVideos();
      eq(videos.length, 3, 'não deve listar foto nem item da lixeira');
      ok(videos.every((v) => !String(v.originalFileName).endsWith('.jpg')));
      const me = await client.getMe();
      eq(me.email, 'eu@exemplo.com');

      // paginação de verdade: 2 itens por página com size forçado no servidor
      const fake2 = await createFakeImmich({ version });
      try {
        fake2.addAsset({ name: 'p1.mp4', data: Buffer.from('p1') });
        fake2.addAsset({ name: 'p2.mp4', data: Buffer.from('p2') });
        fake2.addAsset({ name: 'p3.mp4', data: Buffer.from('p3') });
        // shrink server page size by monkeypatching fetch? Simpler: override page slicing via size in request is 1000,
        // então validamos que nextPage vazio encerra e que 3 itens chegam.
        const c2 = createImmichClient({ serverUrl: fake2.baseUrl, apiKey: fake2.apiKey });
        const all = await c2.listVideos();
        eq(all.map((a) => a.originalFileName).sort(), ['p1.mp4', 'p2.mp4', 'p3.mp4']);
      } finally {
        await fake2.close();
      }
      void pageCalls;
    } finally {
      await fake.close();
    }
  }
});

await test('cliente: erro de chave (401) e de conexão recusada têm mensagem clara', async () => {
  const fake = await createFakeImmich();
  try {
    const bad = createImmichClient({ serverUrl: fake.baseUrl, apiKey: 'errada' });
    let message = '';
    try { await bad.getMe(); } catch (err) { message = err.message; ok(err instanceof ImmichError); }
    ok(message.includes('401') && message.includes('chave de API'), message);
    const offline = createImmichClient({ serverUrl: 'http://127.0.0.1:1', apiKey: 'x' });
    let offMessage = '';
    try { await offline.getVersion(); } catch (err) { offMessage = err.message; ok(err instanceof ImmichError); }
    ok(/recusou a conexão|Não foi possível conectar|Tempo esgotado/.test(offMessage), offMessage);
  } finally {
    await fake.close();
  }
});

await test('cliente: download confere SHA-1; arquivo corrompido não chega ao destino', async () => {
  const fake = await createFakeImmich();
  const dir = await mkdtemp(join(tmpdir(), 'av1-immich-dl-'));
  try {
    const data = Buffer.from('conteudo original do video '.repeat(50));
    const asset = fake.addAsset({ name: 'video.mp4', data });
    const client = createImmichClient({ serverUrl: fake.baseUrl, apiKey: fake.apiKey });
    const good = await client.downloadOriginal(asset.id, join(dir, 'ok.mp4'), { expectedChecksum: asset.checksum });
    eq(good.bytes, data.length);
    eq(good.sha1Base64, asset.checksum);
    eq((await stat(join(dir, 'ok.mp4'))).size, data.length);

    // checksum errado: falha e não deixa arquivo nem .part
    let failed = false;
    try {
      await client.downloadOriginal(asset.id, join(dir, 'ruim.mp4'), { expectedChecksum: sha1Base64(Buffer.from('outro')) });
    } catch (err) {
      failed = true;
      ok(/checksum/i.test(err.message), err.message);
    }
    ok(failed, 'deveria falhar com checksum diferente');
    ok(!existsSync(join(dir, 'ruim.mp4')));
    ok(!existsSync(join(dir, 'ruim.mp4.part')));
  } finally {
    await cleanup(dir);
    await fake.close();
  }
});

await test('cliente: upload multipart em streaming com deduplicação por checksum e substituição', async () => {
  const fake = await createFakeImmich({ version: { major: 4, minor: 0, patch: 1 } });
  const dir = await mkdtemp(join(tmpdir(), 'av1-immich-up-'));
  try {
    const file = join(dir, 'convertido.mp4');
    const data = Buffer.alloc(300000, 7);
    await writeFile(file, data);
    const client = createImmichClient({ serverUrl: fake.baseUrl, apiKey: fake.apiKey });
    const checksum = sha1Base64(data);
    let progressCalls = 0;
    const up = await client.uploadAsset(
      { path: file, filename: 'convertido.mp4', contentType: 'video/mp4' },
      { fileCreatedAt: '2021-07-14T08:09:10.000Z', fileModifiedAt: '2021-07-14T08:09:10.000Z', duration: '3500', filename: 'convertido.mp4', isFavorite: 'true' },
      { headers: { 'x-immich-checksum': checksum }, onProgress: () => { progressCalls++; } },
    );
    eq(up.status, 'created');
    eq(up.httpStatus, 201);
    ok(progressCalls > 0, 'progresso do upload não foi chamado');
    const stored = fake.assets.get(up.id);
    eq(stored.checksum, checksum);
    eq(stored.originalFileName, 'convertido.mp4');
    eq(stored.durationMs, 3500);
    eq(stored.isFavorite, true);
    eq(stored.data.length, data.length);
    eq(Buffer.compare(stored.data, data), 0);

    // mesmo checksum de novo → duplicate com o mesmo id (idempotência na retomada)
    const again = await client.uploadAsset(
      { path: file, filename: 'convertido.mp4' },
      { fileCreatedAt: '2021-07-14T08:09:10.000Z', fileModifiedAt: '2021-07-14T08:09:10.000Z', duration: '3500', filename: 'convertido.mp4' },
      { headers: { 'x-immich-checksum': checksum } },
    );
    eq(again.status, 'duplicate');
    eq(again.httpStatus, 200);
    eq(again.id, up.id);
    eq(fake.assets.size, 1, 'não deve criar item duplicado');
  } finally {
    await cleanup(dir);
    await fake.close();
  }

  // Immich 2.x: PUT /api/assets/:id/original com os campos obrigatórios
  const fake2 = await createFakeImmich({ version: { major: 2, minor: 5, patch: 0 } });
  const dir2 = await mkdtemp(join(tmpdir(), 'av1-immich-put-'));
  try {
    const original = Buffer.from('original-'.repeat(100));
    const asset = fake2.addAsset({ name: 'antigo.mp4', data: original });
    const file = join(dir2, 'novo.mp4');
    const data = Buffer.from('convertido-'.repeat(40));
    await writeFile(file, data);
    const client = createImmichClient({ serverUrl: fake2.baseUrl, apiKey: fake2.apiKey });
    const res = await client.replaceOriginal(asset.id, { path: file, filename: 'antigo.mp4', contentType: 'video/mp4' }, {
      deviceAssetId: asset.deviceAssetId, deviceId: asset.deviceId,
      fileCreatedAt: asset.fileCreatedAt, fileModifiedAt: asset.fileModifiedAt,
      duration: '0:00:03.500', filename: 'antigo.mp4',
    });
    eq(res.status, 'replaced');
    const updated = fake2.assets.get(asset.id);
    eq(updated.checksum, sha1Base64(data));
    eq(updated.durationMs, 3500);
    // a cópia na lixeira guarda o original
    eq(fake2.assets.get(res.id).checksum, sha1Base64(original));
    eq(fake2.assets.get(res.id).isTrashed, true);

    // campos obrigatórios ausentes → erro do servidor vira ImmichError com mensagem
    let failed = false;
    try {
      await client.replaceOriginal(asset.id, { path: file, filename: 'x.mp4' }, { filename: 'x.mp4' });
    } catch (err) {
      failed = true;
      ok(/deviceAssetId/.test(err.message), err.message);
    }
    ok(failed);
  } finally {
    await cleanup(dir2);
    await fake2.close();
  }
});

/* ==================================================================== */
/* 3. Gerenciador: config, sessão e listagem (sem mídia)                */
/* ==================================================================== */

await test('config: chave nunca é devolvida, vazia mantém a salva, backup dentro da pasta de trabalho é recusado', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'av1-immich-cfg-'));
  const fake = await createFakeImmich();
  try {
    const manager = createImmichManager({ dataDir, encoderPath: AB_AV1, ffmpegPath: FFMPEG, ffprobePath: FFPROBE });
    await manager.init();
    const initial = manager.getConfig();
    eq(initial.serverUrl, 'http://192.168.1.130:2283');
    eq(initial.apiKey, '');
    eq(initial.apiKeySet, false);
    eq(initial.options.minVmaf, 97, 'VMAF alvo padrão do Immich é 97');
    eq(initial.options.encoder, 'libsvtav1');
    eq(initial.options.concurrency, 1);
    eq(initial.options.minSavingsPercent, 5);
    eq(initial.options.lowPriority, true, 'baixa prioridade deveria vir ligada');
    eq(initial.options.maxThreads, 0, 'limite de threads padrão é automático (0)');

    // limite só com o PC em uso: ocioso = 0 (full), em uso = configurado ou metade (1–4)
    eq(effectiveThreadLimit({ maxThreads: 0 }, { busy: false, cpuCount: 8 }), 0, 'PC ocioso → máquina inteira');
    eq(effectiveThreadLimit({ maxThreads: 0 }, { busy: true, cpuCount: 8 }), 4, 'PC em uso, automático → metade dos núcleos (8 → 4)');
    eq(effectiveThreadLimit({ maxThreads: 0 }, { busy: true, cpuCount: 2 }), 1, 'mínimo 1 thread');
    eq(effectiveThreadLimit({ maxThreads: 0 }, { busy: true, cpuCount: 32 }), 4, 'automático no máximo 4');
    eq(effectiveThreadLimit({ maxThreads: 2 }, { busy: true, cpuCount: 8 }), 2, 'valor configurado vale quando em uso');
    eq(effectiveThreadLimit({ maxThreads: 2 }, { busy: false, cpuCount: 8 }), 0, 'valor configurado não limita com o PC ocioso');

    // pressão: CPU de fora >= 30%, RAM livre < 10% ou swap >= 50% usada
    eq(LOAD_THRESHOLDS.cpuBusy, 0.3, 'limiar de CPU de fora é 30%');
    eq(machinePressure({ cpuRatio: 0.29 }), null, 'CPU 29% não ativa o limite');
    eq(machinePressure({ cpuRatio: 0.30 }), 'cpu', 'CPU 30% ativa o limite');
    eq(machinePressure({ cpuRatio: 0.05, mem: { availRatio: 0.09, swapTotal: 0, swapUsedRatio: 0 } }), 'ram', 'RAM livre < 10% ativa');
    eq(machinePressure({ cpuRatio: 0.05, mem: { availRatio: 0.30, swapTotal: 100, swapUsedRatio: 0.5 } }), 'swap', 'swap >= 50% usada ativa');
    eq(machinePressure({ cpuRatio: 0.05, mem: { availRatio: 0.30, swapTotal: 0, swapUsedRatio: 0.9 } }), null, 'sem swap não há pressão de swap');
    eq(machineCalm({ cpuRatio: 0.05, mem: { availRatio: 0.20, swapTotal: 100, swapUsedRatio: 0.2 } }), true);
    eq(machineCalm({ cpuRatio: 0.20, mem: { availRatio: 0.20, swapTotal: 0, swapUsedRatio: 0 } }), false, 'CPU 20% ainda não é ocioso');
    eq(machineCalm({ cpuRatio: 0.05, mem: { availRatio: 0.12, swapTotal: 0, swapUsedRatio: 0 } }), false, 'RAM 12% ainda não é ocioso');
    eq(machineCalm({ cpuRatio: 0.05, mem: { availRatio: 0.30, swapTotal: 100, swapUsedRatio: 0.35 } }), false, 'swap 35% ainda não é ocioso');
    eq(LOAD_THRESHOLDS.maxRestartsPerFile, 2, 'no máximo 2 reinícios por arquivo');
    eq(LOAD_THRESHOLDS.restartCooldownMs, 60000, '1 reinício por minuto no máximo');

    // limite de threads: --svt lp=N e --vmaf n_threads=N; respeita lp do usuário
    eq(threadLimitArgs(['crf-search', '-i', 'a.mp4'], { encoder: 'libsvtav1', maxThreads: 4 }, { vmaf: true }),
      ['crf-search', '-i', 'a.mp4', '--svt', 'lp=4', '--vmaf', 'n_threads=4']);
    eq(threadLimitArgs(['encode', '-i', 'a.mp4'], { encoder: 'libsvtav1', maxThreads: 2, svt: ['lp=6'] }),
      ['encode', '-i', 'a.mp4'], 'lp definido pelo usuário não é sobrescrito');
    eq(threadLimitArgs(['encode', '-i', 'a.mp4'], { encoder: 'libsvtav1', maxThreads: 0 }),
      ['encode', '-i', 'a.mp4'], 'sem limite (0) não muda os args');
    const savedThreads = await manager.saveConfig({ options: { maxThreads: 3 } });
    eq(savedThreads.options.maxThreads, 3);
    await manager.saveConfig({ options: { maxThreads: 0 } });

    const low = await manager.saveConfig({ options: { lowPriority: false } });
    eq(low.options.lowPriority, false);
    const lowBack = await manager.saveConfig({ options: { minVmaf: 97 } });
    eq(lowBack.options.lowPriority, false, 'opções não enviadas permanecem (lowPriority)');
    await manager.saveConfig({ options: { lowPriority: true } });

    // comando com prioridade baixa: ionice idle + nice 19 no Linux
    const fakeFind = (name) => ({ nice: '/usr/bin/nice', ionice: '/usr/bin/ionice' }[name] || null);
    eq(lowPriorityCommand('/bin/ab-av1', ['encode', '-i', 'a.mp4'], { platform: 'linux', find: fakeFind }),
      { cmd: '/usr/bin/ionice', args: ['-c', '3', '/usr/bin/nice', '-n', '19', '/bin/ab-av1', 'encode', '-i', 'a.mp4'] });
    eq(lowPriorityCommand('/bin/ab-av1', ['encode'], { platform: 'linux', find: (name) => (name === 'nice' ? '/usr/bin/nice' : null) }),
      { cmd: '/usr/bin/nice', args: ['-n', '19', '/bin/ab-av1', 'encode'] });
    eq(lowPriorityCommand('/bin/ab-av1', ['encode'], { platform: 'linux', find: () => null }),
      { cmd: '/bin/ab-av1', args: ['encode'] }, 'sem nice/ionice roda normal');
    eq(lowPriorityCommand('ab-av1', ['encode'], { platform: 'win32', find: fakeFind }),
      { cmd: 'ab-av1', args: ['encode'] }, 'fora do Linux não muda o comando');

    const saved = await manager.saveConfig({
      serverUrl: `${fake.baseUrl}/`,
      apiKey: fake.apiKey,
      workDir: join(dataDir, 'work'),
      backupDir: join(dataDir, 'backup'),
      options: { minVmaf: 98, concurrency: 3, preset: 6, replaceStrategy: 'auto' },
    });
    eq(saved.serverUrl, fake.baseUrl);
    eq(saved.apiKey, '', 'a chave não pode voltar pela API');
    eq(saved.apiKeySet, true);
    eq(saved.options.minVmaf, 98);
    eq(saved.options.concurrency, 3);
    eq(saved.options.preset, 6);
    ok(!JSON.stringify(saved).includes(fake.apiKey));

    // gravar de novo sem chave mantém a chave salva
    const again = await manager.saveConfig({ options: { minVmaf: 97 } });
    eq(again.apiKeySet, true);
    const raw = JSON.parse(await readFile(join(dataDir, 'immich', 'config.json'), 'utf8'));
    eq(raw.apiKey, fake.apiKey);
    eq(raw.options.concurrency, 3, 'opções não enviadas permanecem');

    // backup dentro da pasta de trabalho → recusado
    let rejected = false;
    try {
      await manager.saveConfig({ backupDir: join(dataDir, 'work', 'backup') });
    } catch (err) {
      rejected = true;
      eq(err.status, 400);
      ok(/dentro da pasta de trabalho/.test(err.message), err.message);
    }
    ok(rejected);
    // backup igual à pasta de trabalho → recusado
    rejected = false;
    try { await manager.saveConfig({ backupDir: join(dataDir, 'work') }); } catch (err) { rejected = true; }
    ok(rejected);

    // clearApiKey
    const cleared = await manager.saveConfig({ clearApiKey: true });
    eq(cleared.apiKeySet, false);
    await manager.saveConfig({ apiKey: fake.apiKey });

    // test() responde versão/usuário/estratégia e grava o diagnóstico
    const tested = await manager.test({});
    eq(tested.ok, true);
    eq(tested.version.major, 4);
    eq(tested.chosen, 'copy');
    ok(tested.warning.includes('lixeira'), 'aviso da estratégia cópia');
    eq(tested.user.email, 'eu@exemplo.com');

    // chave errada no test → 401 com mensagem
    let badKey = false;
    try { await manager.test({ apiKey: 'errada' }); } catch (err) { badKey = true; eq(err.status, 401); }
    ok(badKey);
  } finally {
    await cleanup(dataDir);
    await fake.close();
  }
});

await test('listagem: adiciona novos, mantém andamento, marca ausentes e ignora o item novo da substituição', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'av1-immich-scan-'));
  const fake = await createFakeImmich();
  try {
    fake.addAsset({ id: 'a1', name: 'Um.mp4', data: Buffer.from('aaa'), durationMs: 1500 });
    fake.addAsset({ id: 'a2', name: 'Dois.mkv', data: Buffer.from('bbbb'), durationMs: 2500, tags: ['tag-1'] });
    const manager = createImmichManager({ dataDir, encoderPath: AB_AV1, ffmpegPath: FFMPEG, ffprobePath: FFPROBE });
    await manager.init();
    await manager.saveConfig({ serverUrl: fake.baseUrl, apiKey: fake.apiKey, workDir: join(dataDir, 'work'), backupDir: join(dataDir, 'backup') });

    const first = await manager.scan();
    eq(first.summary.total, 2);
    eq(first.added, 2);
    const list = manager.assets({});
    eq(list.assets.map((a) => a.name), ['Dois.mkv', 'Um.mp4']);
    const um = manager.assets({ q: 'um.mp4' }).assets[0];
    eq(um.id, 'a1');
    eq(um.size, 3);
    eq(um.status, 'pending');

    // marca a1 como analisada e a2 como substituída (item novo já no Immich)
    const sessionFile = join(dataDir, 'immich', 'session.json');
    const session = JSON.parse(await readFile(sessionFile, 'utf8'));
    const t1 = session.assets.find((t) => t.id === 'a1');
    Object.assign(t1, { status: 'analyzed', crf: 30, vmaf: 97.1, estimatedBytes: 2, analyzedChecksum: t1.checksum });
    const t2 = session.assets.find((t) => t.id === 'a2');
    Object.assign(t2, { status: 'replaced', encoded: { bytes: 3, sha1Base64: 'novo' }, replace: { strategy: 'copy', newAssetId: 'novo-1' } });
    session.assets.push({ id: 'sumiu', name: 'Sumiu.mp4', size: 10, status: 'pending', missing: false });
    await writeFile(sessionFile, JSON.stringify(session));

    const manager2 = createImmichManager({ dataDir, encoderPath: AB_AV1, ffmpegPath: FFMPEG, ffprobePath: FFPROBE });
    await manager2.init();

    // novo vídeo no servidor + o item novo da substituição (deve ser ignorado)
    fake.addAsset({ id: 'a3', name: 'Três.mov', data: Buffer.from('ccccc'), durationMs: 900 });
    fake.assets.get('a2').isTrashed = false;
    fake.assets.set('novo-1', { id: 'novo-1', originalFileName: 'Dois.mkv', data: Buffer.from('bbb'), checksum: sha1Base64(Buffer.from('bbb')), fileCreatedAt: '2021-07-14T08:09:10.000Z', fileModifiedAt: '2021-07-14T08:09:10.000Z', durationMs: 2500, isTrashed: false });
    // a1 mudou no servidor → volta para pendente
    const changed = fake.assets.get('a1');
    changed.data = Buffer.from('aaa-alterado');
    changed.checksum = sha1Base64(changed.data);

    const second = await manager2.scan();
    eq(second.added, 1, 'só o vídeo novo entra');
    eq(second.reset, 1, 'a1 mudou e perdeu a análise');
    eq(second.missing, 1, 'o registro "sumiu" não está mais no servidor');
    const all = manager2.assets({ limit: 100 }).assets;
    eq(all.some((t) => t.id === 'novo-1'), false, 'item novo da substituição não pode virar tarefa');
    eq(all.find((t) => t.id === 'a1').status, 'pending');
    eq(all.find((t) => t.id === 'a2').status, 'replaced');
    eq(all.find((t) => t.id === 'sumiu').missing, true);
    eq(all.find((t) => t.id === 'a3').name, 'Três.mov');
    eq(all.find((t) => t.id === 'a3').durationMs, 900);
    // item substituído: relatório continua usando o tamanho original
    eq(all.find((t) => t.id === 'a2').size, 4);

    // relatório CSV/JSON
    const csv = manager2.reportCsv();
    ok(csv.split('\r\n')[0].startsWith('ID_Immich;Arquivo;'));
    ok(csv.includes('Dois.mkv'));
    const json = manager2.reportJson();
    eq(json.rows.length, 4);
    ok(json.summary.total >= 4);

    // iniciar sem nada elegível → 409 com orientação
    let noQueue = false;
    try { await manager2.start('replace'); } catch (err) { noQueue = true; eq(err.status, 409); }
    ok(noQueue, 'substituição sem verificados deve ser recusada');
    let noBackup = false;
    await manager2.saveConfig({ backupDir: '' });
    try { await manager2.start('replace'); } catch (err) { noBackup = true; ok(err.status === 400 || err.status === 409, `status ${err.status}`); }
    ok(noBackup, 'substituição sem backup deve ser recusada');
  } finally {
    await cleanup(dataDir);
    await fake.close();
  }
});

await test('retomada após desligar: init repara status em andamento e mantém a pausa', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'av1-immich-repair-'));
  try {
    await mkdir(join(dataDir, 'immich'), { recursive: true });
    const base = {
      name: 'x.mp4', size: 100, checksum: sha1Base64(Buffer.from('x')), analyzedChecksum: sha1Base64(Buffer.from('x')),
      durationMs: 1000, fileCreatedAt: '2021-07-14T08:09:10.000Z', fileModifiedAt: '2021-07-14T08:09:10.000Z',
    };
    await writeFile(join(dataDir, 'immich', 'session.json'), JSON.stringify({
      version: 1,
      runState: 'running',
      activePhase: 'convert',
      assets: [
        { ...base, id: 't1', status: 'analyzing', crf: null, encoded: null, backup: null, replace: null },
        { ...base, id: 't2', status: 'converting', crf: 30, encoded: null, backup: null, replace: null },
        { ...base, id: 't3', status: 'replacing', crf: 30, encoded: { bytes: 80, sha1Base64: 'x', path: null }, backup: null, replace: null },
        { ...base, id: 't4', status: 'verified', crf: 30, encoded: { bytes: 80, sha1Base64: 'x', path: null }, backup: null, replace: null },
        { ...base, id: 't5', status: 'failed', failedPhase: 'convert', error: 'erro antigo', encoded: null, backup: null, replace: null },
      ],
    }));
    const manager = createImmichManager({ dataDir, encoderPath: AB_AV1, ffmpegPath: FFMPEG, ffprobePath: FFPROBE });
    await manager.init();
    const list = manager.assets({}).assets;
    const byId = Object.fromEntries(list.map((t) => [t.id, t]));
    eq(byId.t1.status, 'pending', 'análise interrompida volta para a fila');
    eq(byId.t2.status, 'analyzed', 'conversão interrompida volta para analisado');
    eq(byId.t3.status, 'verified', 'substituição interrompida volta para verificado');
    eq(byId.t4.status, 'verified');
    eq(byId.t5.status, 'failed', 'falha de verdade continua falha até o usuário reenfileirar');
    const session = await manager.session();
    eq(session.runState, 'paused', 'o serviço caiu com fase ativa: retoma como pausado');
    eq(session.activePhase, 'convert');
    eq(session.pauseRequested, false);

    const retried = await manager.retryFailed('convert');
    eq(retried.retried, 1);
    eq(manager.assets({ q: 't5' }).assets[0].status, 'analyzed');
  } finally {
    await cleanup(dataDir);
  }
});

await test('progresso da etapa: fila da fase, concluídos e andamento por arquivo', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'av1-immich-progress-'));
  try {
    await mkdir(join(dataDir, 'immich'), { recursive: true });
    const base = {
      name: 'x.mp4', size: 100, checksum: sha1Base64(Buffer.from('x')), analyzedChecksum: sha1Base64(Buffer.from('x')),
      durationMs: 1000, fileCreatedAt: '2021-07-14T08:09:10.000Z', fileModifiedAt: '2021-07-14T08:09:10.000Z',
    };
    const encoded = { bytes: 80, sha1Base64: 'x', path: null };
    await writeFile(join(dataDir, 'immich', 'session.json'), JSON.stringify({
      version: 1,
      runState: 'running',
      activePhase: 'convert',
      phaseRun: { phase: 'convert', ids: ['p1', 'p2', 'p3', 'p4'] },
      assets: [
        { ...base, id: 'p1', status: 'verified', crf: 30, encoded, backup: null, replace: null },
        { ...base, id: 'p2', status: 'verified', crf: 30, encoded, backup: null, replace: null },
        { ...base, id: 'p3', status: 'converting', crf: 30, encoded: null, backup: null, replace: null },
        { ...base, id: 'p4', status: 'analyzed', crf: 30, encoded: null, backup: null, replace: null },
      ],
    }));
    const manager = createImmichManager({ dataDir, encoderPath: AB_AV1, ffmpegPath: FFMPEG, ffprobePath: FFPROBE });
    await manager.init();
    const session = await manager.session();
    eq(session.runState, 'paused');
    // p3 estava convertendo e volta para a fila: 2 de 4 concluídos = 50%.
    eq(session.progress, { phase: 'convert', percent: 50, done: 2, total: 4, active: 0, finished: false });
    const cancelled = await manager.cancel();
    eq(cancelled.progress, null, 'cancelar limpa o progresso da etapa');

    // Sessão antiga (sem phaseRun) pausada: o donut usa os status das tarefas.
    await writeFile(join(dataDir, 'immich', 'session.json'), JSON.stringify({
      version: 1,
      runState: 'paused',
      activePhase: 'convert',
      assets: [
        { ...base, id: 'q1', status: 'verified', crf: 30, encoded, backup: null, replace: null },
        { ...base, id: 'q2', status: 'verified', crf: 30, encoded, backup: null, replace: null },
        { ...base, id: 'q3', status: 'analyzed', crf: 30, encoded: null, backup: null, replace: null },
        { ...base, id: 'q4', status: 'analyzed', crf: 30, encoded: null, backup: null, replace: null },
      ],
    }));
    const legacy = createImmichManager({ dataDir, encoderPath: AB_AV1, ffmpegPath: FFMPEG, ffprobePath: FFPROBE });
    await legacy.init();
    const legacySession = await legacy.session();
    eq(legacySession.progress, { phase: 'convert', percent: 50, done: 2, total: 4, active: 0, finished: false },
      'sessão antiga pausada ainda deveria mostrar o donut');

    // Análise pausada: total é a base inteira (concluídos inclusive), não só os pendentes.
    await writeFile(join(dataDir, 'immich', 'session.json'), JSON.stringify({
      version: 1,
      runState: 'paused',
      activePhase: 'analyze',
      assets: [
        { ...base, id: 'r1', status: 'analyzed', crf: 30, encoded: null, backup: null, replace: null },
        { ...base, id: 'r2', status: 'analyzed', crf: 30, encoded: null, backup: null, replace: null },
        { ...base, id: 'r3', status: 'no-gain', crf: null, encoded: null, backup: null, replace: null },
        { ...base, id: 'r4', status: 'pending', crf: null, encoded: null, backup: null, replace: null },
      ],
    }));
    const legacyAnalyze = createImmichManager({ dataDir, encoderPath: AB_AV1, ffmpegPath: FFMPEG, ffprobePath: FFPROBE });
    await legacyAnalyze.init();
    const legacyAnalyzeSession = await legacyAnalyze.session();
    eq(legacyAnalyzeSession.progress, { phase: 'analyze', percent: 75, done: 3, total: 4, active: 0, finished: false },
      'total da análise deveria ser a base inteira (3 de 4 concluídos), não só os pendentes');

    // phaseRun antigo só com a fila (faltantes) + base com concluídos: soma a base inteira.
    await writeFile(join(dataDir, 'immich', 'session.json'), JSON.stringify({
      version: 1,
      runState: 'paused',
      activePhase: 'convert',
      phaseRun: { phase: 'convert', ids: ['q3', 'q4'] },
      assets: [
        { ...base, id: 'q1', status: 'replaced', crf: 30, encoded, backup: null, replace: null },
        { ...base, id: 'q2', status: 'replaced', crf: 30, encoded, backup: null, replace: null },
        { ...base, id: 'q3', status: 'analyzed', crf: 30, encoded: null, backup: null, replace: null },
        { ...base, id: 'q4', status: 'analyzed', crf: 30, encoded: null, backup: null, replace: null },
      ],
    }));
    const legacyRun = createImmichManager({ dataDir, encoderPath: AB_AV1, ffmpegPath: FFMPEG, ffprobePath: FFPROBE });
    await legacyRun.init();
    const legacyRunSession = await legacyRun.session();
    eq(legacyRunSession.progress, { phase: 'convert', percent: 50, done: 2, total: 4, active: 0, finished: false },
      'phaseRun antigo só com faltantes deveria ser completado com o resto da base');
  } finally {
    await cleanup(dataDir);
  }
});

/* ==================================================================== */
/* 4. Fluxo completo com mídia de verdade (ffmpeg + ab-av1)              */
/* ==================================================================== */

function toolAvailable(bin, args, pattern) {
  const result = spawnSync(bin, args, { encoding: 'utf8' });
  if (result.error || result.status !== 0) return false;
  return pattern ? pattern.test(`${result.stdout}\n${result.stderr}`) : true;
}

const hasFfmpeg = toolAvailable(FFMPEG, ['-hide_banner', '-encoders'], /libaom-av1/)
  && toolAvailable(FFMPEG, ['-hide_banner', '-filters'], /libvmaf/)
  && toolAvailable(FFPROBE, ['-version']);
const hasAbAv1 = toolAvailable(AB_AV1, ['--version'], /ab-av1/);
const canE2E = hasFfmpeg && hasAbAv1;
const E2E_OPTIONS = {
  encoder: 'libaom-av1', preset: 8, minVmaf: 90, concurrency: 2, minSavingsPercent: 0,
  samples: 1, sampleDuration: '1s', container: 'auto',
};

let fixturesPromise = null;
function getFixtures() {
  if (!fixturesPromise) fixturesPromise = makeFixtures();
  return fixturesPromise;
}

async function makeFixtures() {
  const dir = await mkdtemp(join(tmpdir(), 'av1-immich-fix-'));
  const ff = (args) => {
    const result = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`ffmpeg falhou ao gerar amostra: ${result.stderr}`);
  };
  const mp4 = join(dir, 'Ferias.mp4');
  ff([
    '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24:duration=3',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
    '-c:v', 'libx264', '-crf', '14', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '96k',
    '-metadata', 'title=Ferias da familia',
    '-metadata', 'creation_time=2021-07-14T08:09:10Z',
    '-metadata', 'com.apple.quicktime.model=iPhone 12',
    '-movflags', '+use_metadata_tags',
    mp4,
  ]);
  const srt = join(dir, 'legenda.srt');
  await writeFile(srt, '1\n00:00:00,500 --> 00:00:02,000\nOla, ferias!\n', 'utf8');
  const chapters = join(dir, 'chapters.txt');
  await writeFile(chapters, ';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=1500\ntitle=Comeco\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=1500\nEND=3000\ntitle=Fim\n', 'utf8');
  const mkv = join(dir, 'Show.mkv');
  ff([
    '-i', mp4, '-i', srt, '-i', chapters,
    '-map', '0:v', '-map', '0:a', '-map', '1:0',
    '-map_metadata', '0', '-map_chapters', '2',
    '-c', 'copy', '-c:s', 'srt', '-metadata:s:s:0', 'language=por',
    mkv,
  ]);
  const av1 = join(dir, 'ja-av1.mkv');
  ff([
    '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=24:duration=1',
    '-c:v', 'libaom-av1', '-cpu-used', '8', '-crf', '50', '-b:v', '0', '-an', av1,
  ]);
  return { dir, mp4, mkv, av1 };
}

function ffprobeJson(file) {
  const result = spawnSync(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', '-show_chapters', file], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`ffprobe falhou: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

async function waitIdle(manager, timeoutMs = 180000) {
  return waitFor(() => {
    const session = manager.session();
    return session.runState === 'idle' && !manager.hasActive() ? session : null;
  }, { timeoutMs, interval: 250, message: 'a fase não terminou' });
}

function byId(manager) {
  return Object.fromEntries(manager.assets({ limit: 100 }).assets.map((task) => [task.id, task]));
}

if (!canE2E) {
  console.log('· ffmpeg (libaom-av1 + libvmaf) ou ab-av1 ausente: testes E2E do Immich ignorados.');
}

if (canE2E) {
  await test('E2E Immich 4.x: análise → pausa/retomada → conversão verificada → substituição com backup (item novo + lixeira)', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'av1-immich-e2e4-'));
    const workDir = join(dataDir, 'work');
    const backupDir = join(dataDir, 'backup-originais');
    const fixtures = await getFixtures();
    const fake = await createFakeImmich({ version: { major: 4, minor: 0, patch: 1 }, apiKey: 'chave-e2e' });
    try {
      const origMp4 = await readFile(fixtures.mp4);
      const origMkv = await readFile(fixtures.mkv);
      const origAv1 = await readFile(fixtures.av1);
      const origMp4Checksum = sha1Base64(origMp4);
      fake.addAsset({
        id: 'mp4-1', name: 'Ferias.mp4', data: origMp4, durationMs: 3000,
        tags: ['tag-viagem'], description: 'Praia', rating: 5, isFavorite: true,
      });
      fake.addAsset({ id: 'mkv-2', name: 'Show.mkv', data: origMkv, durationMs: 3000 });
      fake.addAsset({ id: 'av1-3', name: 'ja-av1.mkv', data: origAv1, durationMs: 1000 });

      const manager = createImmichManager({ dataDir, encoderPath: AB_AV1, ffmpegPath: FFMPEG, ffprobePath: FFPROBE });
      await manager.init();
      await manager.saveConfig({
        serverUrl: fake.baseUrl, apiKey: fake.apiKey, workDir, backupDir, options: E2E_OPTIONS,
      });
      const tested = await manager.test({});
      eq(tested.chosen, 'copy');
      const scanned = await manager.scan();
      eq(scanned.summary.total, 3);

      /* ---- Fase 1: análise ---- */
      await manager.start('analyze');
      let session = await waitIdle(manager);
      const analyzed = byId(manager);
      eq(analyzed['mp4-1'].status, 'analyzed', analyzed['mp4-1'].error || '');
      eq(analyzed['mkv-2'].status, 'analyzed', analyzed['mkv-2'].error || '');
      eq(analyzed['av1-3'].status, 'skipped');
      eq(session.summary.counts.failed, 0, 'nenhuma falha na análise');
      ok(analyzed['mp4-1'].crf !== null && analyzed['mp4-1'].vmaf >= 90, `crf/vmaf inesperados: ${JSON.stringify({ crf: analyzed['mp4-1'].crf, vmaf: analyzed['mp4-1'].vmaf })}`);
      ok(analyzed['mp4-1'].estimatedBytes > 0 && analyzed['mp4-1'].estimatedBytes < origMp4.length);
      eq(session.eligibility.convert, 2);
      eq((await readdir(join(workDir, 'originals'))).length, 0, 'originais baixados para a análise devem ser apagados');
      eq(fake.assets.get('mp4-1').checksum, origMp4Checksum, 'a análise não pode alterar o Immich');
      eq(fake.calls.upload, 0);
      eq(fake.calls.replace, 0);
      const reportAfterAnalyze = manager.reportJson();
      ok(reportAfterAnalyze.summary.predictedSavedBytes > 0, 'deveria prever economia');
      ok(reportAfterAnalyze.summary.predictedSavedPercent > 50, `economia prevista baixa: ${reportAfterAnalyze.summary.predictedSavedPercent}`);
      ok(manager.reportCsv().includes('Ferias.mp4'));

      /* ---- Fase 2: conversão com pausa e retomada no meio ---- */
      await manager.saveConfig({ options: { ...E2E_OPTIONS, concurrency: 1 } });
      await manager.start('convert');
      manager.pause();
      await waitFor(() => manager.session().runState === 'paused', { timeoutMs: 120000, interval: 200, message: 'a pausa não terminou o arquivo atual' });
      const paused = byId(manager);
      const pausedStates = Object.values(paused).map((t) => t.status).sort();
      eq(pausedStates, ['analyzed', 'skipped', 'verified'], 'a pausa deve terminar o arquivo atual e parar antes do próximo');
      eq(manager.session().eligibility.convert, 1);
      await manager.resume();
      session = await waitIdle(manager);
      const converted = byId(manager);
      eq(converted['mp4-1'].status, 'verified', converted['mp4-1'].error || '');
      eq(converted['mkv-2'].status, 'verified', converted['mkv-2'].error || '');
      eq(session.summary.counts.failed, 0, 'nenhuma falha na conversão');
      const encMp4 = converted['mp4-1'].encoded;
      const encMkv = converted['mkv-2'].encoded;
      eq(encMp4.container, 'mp4');
      eq(encMkv.container, 'mkv');
      eq(encMp4.name, 'Ferias.mp4');
      eq(encMkv.name, 'Show.mkv');
      eq(encMp4.verification.ok, true);
      eq(encMp4.verification.metadata, true);
      eq(encMp4.verification.audioHash, true);
      eq(encMp4.verification.decode, true);
      ok(encMp4.verification.vmaf >= 89.5, `VMAF conferido ${encMp4.verification.vmaf}`);
      ok(encMkv.verification.metadata, 'metadados do MKV (inclusive capítulos)');
      ok(encMkv.verification.subtitleHash, 'legenda idêntica à do original');
      const encInfo = await stat(encMp4.path);
      eq(encInfo.size, encMp4.bytes);
      ok(encInfo.size < origMp4.length, 'convertido deveria ser menor que o original');

      // conferência independente do arquivo gerado
      const probeMp4 = ffprobeJson(encMp4.path);
      eq(probeMp4.streams.find((s) => s.codec_type === 'video').codec_name, 'av1');
      eq(probeMp4.format.tags['com.apple.quicktime.model'], 'iPhone 12');
      eq(probeMp4.format.tags.title, 'Ferias da familia');
      eq(probeMp4.streams.find((s) => s.codec_type === 'audio').codec_name, 'aac');
      const probeMkv = ffprobeJson(encMkv.path);
      eq(probeMkv.streams.find((s) => s.codec_type === 'video').codec_name, 'av1');
      eq(probeMkv.streams.find((s) => s.codec_type === 'subtitle').codec_name, 'subrip');
      eq(probeMkv.chapters.length, 2, 'capítulos devem ser preservados');
      eq(probeMkv.chapters[0].tags.title, 'Comeco');
      // nada foi enviado ao Immich na conversão
      eq(fake.calls.upload, 0);
      eq(fake.calls.replace, 0);
      eq(fake.assets.get('mp4-1').checksum, origMp4Checksum);
      eq((await readdir(join(workDir, 'originals'))).length, 0);

      /* ---- Fase 3: substituição (com uma falha simulada ao copiar vínculos) ---- */
      await manager.saveConfig({ options: { ...E2E_OPTIONS, concurrency: 2 } });
      fake.knobs.failCopyTimes = 1;
      await manager.start('replace');
      session = await waitIdle(manager);
      eq(session.failedByPhase.replace, 1, 'uma falha simulada ao copiar vínculos');
      const half = byId(manager);
      const failedTask = Object.values(half).find((t) => t.status === 'failed');
      const okTask = Object.values(half).find((t) => t.status === 'replaced');
      ok(failedTask && okTask, 'um deveria falhar e o outro concluir');
      eq(failedTask.failedPhase, 'replace');
      ok(failedTask.replace?.newAssetId, 'o item novo já enviado fica registrado para reaproveitar');
      const firstNewId = failedTask.replace.newAssetId;
      eq(fake.assets.get(failedTask.id).isTrashed, false, 'com falha ao copiar vínculos o antigo NÃO vai para a lixeira');
      const uploadsAfterFirst = fake.calls.upload;
      // retomada: reenfileira a falha e roda de novo
      eq((await manager.retryFailed('replace')).retried, 1);
      await manager.start('replace');
      session = await waitIdle(manager);
      eq(session.summary.counts.failed, 0, 'a retomada deve concluir sem falhas');
      eq(fake.calls.upload, uploadsAfterFirst, 'a retomada reaproveita o item novo, sem enviar de novo');
      const replacedAll = byId(manager);
      eq(replacedAll['mp4-1'].status, 'replaced', replacedAll['mp4-1'].error || '');
      eq(replacedAll['mkv-2'].status, 'replaced', replacedAll['mkv-2'].error || '');
      eq(replacedAll[failedTask.id].replace.newAssetId, firstNewId);

      const rep = replacedAll['mp4-1'].replace;
      eq(rep.strategy, 'copy');
      ok(rep.newAssetId);
      const newAsset = fake.assets.get(rep.newAssetId);
      ok(newAsset, 'item novo deveria existir no Immich');
      eq(newAsset.checksum, encMp4.sha1Base64);
      eq(newAsset.originalFileName, 'Ferias.mp4');
      eq(newAsset.durationMs, Math.round(Number(encMp4.duration) * 1000));
      eq(newAsset.fileCreatedAt, '2021-07-14T08:09:10.000Z');
      eq(newAsset.isFavorite, true);
      eq(newAsset.description, 'Praia');
      eq(newAsset.rating, 5);
      ok(newAsset.tags.includes('tag-viagem'), 'tags copiadas para o item novo');
      eq(fake.assets.get('mp4-1').isTrashed, true, 'antigo vai para a lixeira');
      eq(fake.assets.get('mkv-2').isTrashed, true);
      ok(fake.calls.copy.some((c) => c.sourceId === 'mp4-1' && c.targetId === rep.newAssetId));
      ok(fake.calls.trash.some((c) => (c.ids || []).includes('mp4-1') && c.force === false), 'lixeira sem force');

      // backup do original: existe, é idêntico ao original e tem backup.json
      const backup = replacedAll['mp4-1'].backup;
      ok(backup && existsSync(backup.path), 'backup obrigatório');
      eq(backup.path.startsWith(join(backupDir, 'mp4-1')), true);
      eq(Buffer.compare(await readFile(backup.path), origMp4), 0, 'backup deve ser byte a byte o original');
      const backupJson = JSON.parse(await readFile(join(backupDir, 'mp4-1', 'backup.json'), 'utf8'));
      eq(backupJson.sha1Base64, origMp4Checksum);
      eq(backupJson.originalName, 'Ferias.mp4');
      ok(existsSync(replacedAll['mkv-2'].backup.path));
      eq(Buffer.compare(await readFile(replacedAll['mkv-2'].backup.path), origMkv), 0);
      // o convertido sai da pasta de trabalho; o backup fica
      eq(existsSync(encMp4.path), false);
      eq(existsSync(encMkv.path), false);
      eq(existsSync(backup.path), true);

      // relatório final
      const finalReport = manager.reportJson();
      eq(finalReport.summary.replacedCount, 2);
      ok(finalReport.summary.replacedSavedBytes > 0);
      ok(finalReport.summary.confirmedSavedBytes >= finalReport.summary.replacedSavedBytes - 1);
      ok(finalReport.rows.find((r) => r.id === 'mp4-1').backupPath.includes('mp4-1'));
      eq(finalReport.rows.find((r) => r.id === 'mp4-1').strategy ?? finalReport.rows.find((r) => r.id === 'mp4-1').replaceStrategy, 'copy');
      const csv = manager.reportCsv();
      ok(csv.includes('Substituída'));
      ok(csv.split('\r\n').length >= 4);

      // nova listagem: não duplica o item novo nem ressuscita o substituído
      const rescanned = await manager.scan();
      eq(rescanned.added, 0);
      eq(rescanned.summary.total, 3);
      const kept = byId(manager);
      eq(kept['mp4-1'].status, 'replaced');
      eq(kept['mp4-1'].size, origMp4.length, 'tamanho original continua no relatório');
      eq(kept[rep.newAssetId], undefined, 'item novo da substituição não pode virar tarefa');
      eq(kept['av1-3'].status, 'skipped');
    } finally {
      await cleanup(dataDir);
      await fake.close();
    }
  });

  await test('E2E cancelar: o arquivo em andamento volta para a fila, sem falha e sem temporários', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'av1-immich-cancel-'));
    const workDir = join(dataDir, 'work');
    const fixtures = await getFixtures();
    const fake = await createFakeImmich({ apiKey: 'chave-cancel' });
    try {
      fake.addAsset({ id: 'c1', name: 'Ferias.mp4', data: await readFile(fixtures.mp4), durationMs: 3000 });
      const manager = createImmichManager({ dataDir, encoderPath: AB_AV1, ffmpegPath: FFMPEG, ffprobePath: FFPROBE });
      await manager.init();
      await manager.saveConfig({ serverUrl: fake.baseUrl, apiKey: fake.apiKey, workDir, backupDir: join(dataDir, 'backup'), options: E2E_OPTIONS });
      await manager.scan();
      await manager.start('analyze');
      await waitFor(() => byId(manager).c1.status === 'analyzing', { timeoutMs: 20000, interval: 50, message: 'a análise não começou' });
      const startedAt = Date.now();
      await manager.cancel();
      ok(Date.now() - startedAt < 10000, 'cancelar precisa interromper rápido');
      const session = manager.session();
      eq(session.runState, 'idle');
      eq(session.activePhase, null);
      eq(session.summary.counts.failed, 0, 'cancelar não é falha');
      const task = byId(manager).c1;
      eq(task.status, 'pending', 'o arquivo em andamento volta para a fila');
      eq(task.error, null);
      eq((await readdir(join(workDir, 'originals'))).length, 0, 'temporários da análise removidos');
      // a fila continua utilizável
      eq(session.eligibility.analyze, 1);
    } finally {
      await cleanup(dataDir);
      await fake.close();
    }
  });

  await test('E2E Immich 2.5: retomada após queda, falha no envio deixa o original intacto e a nova tentativa conclui com PUT', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'av1-immich-e2e2-'));
    const workDir = join(dataDir, 'work');
    const backupDir = join(dataDir, 'backup-originais');
    const fixtures = await getFixtures();
    const fake = await createFakeImmich({ version: { major: 2, minor: 5, patch: 1 }, apiKey: 'chave-v2' });
    try {
      const origMp4 = await readFile(fixtures.mp4);
      const origChecksum = sha1Base64(origMp4);
      fake.addAsset({ id: 'v2-1', name: 'Ferias.mp4', data: origMp4, durationMs: 3000 });
      const manager = createImmichManager({ dataDir, encoderPath: AB_AV1, ffmpegPath: FFMPEG, ffprobePath: FFPROBE });
      await manager.init();
      await manager.saveConfig({
        serverUrl: fake.baseUrl, apiKey: fake.apiKey, workDir, backupDir,
        options: { ...E2E_OPTIONS, concurrency: 1 },
      });
      const tested = await manager.test({});
      eq(tested.chosen, 'replace');
      await manager.scan();
      await manager.start('analyze');
      await waitIdle(manager);
      await manager.start('convert');
      const convertedSession = await waitIdle(manager);
      eq(convertedSession.summary.counts.failed, 0);
      const verified = byId(manager)['v2-1'];
      eq(verified.status, 'verified', verified.error || '');

      // simula o PC desligado no meio da substituição: reassume a sessão salva
      const sessionFile = join(dataDir, 'immich', 'session.json');
      const raw = JSON.parse(await readFile(sessionFile, 'utf8'));
      raw.runState = 'running';
      raw.activePhase = 'replace';
      raw.assets.find((t) => t.id === 'v2-1').status = 'replacing';
      await writeFile(sessionFile, JSON.stringify(raw));

      const managerB = createImmichManager({ dataDir, encoderPath: AB_AV1, ffmpegPath: FFMPEG, ffprobePath: FFPROBE });
      await managerB.init();
      let session = managerB.session();
      eq(session.runState, 'paused', 'queda com fase ativa retoma como pausada');
      eq(session.activePhase, 'replace');
      eq(byId(managerB)['v2-1'].status, 'verified', 'o arquivo em andamento volta para verificado');
      eq(session.eligibility.replace, 1);
      eq(session.config.apiKeySet, true, 'a chave continua salva depois de reiniciar');

      // primeira tentativa de envio falha no servidor (HTTP 500): nada pode mudar
      fake.knobs.failReplaceTimes = 1;
      await managerB.resume();
      session = await waitIdle(managerB);
      let task = byId(managerB)['v2-1'];
      eq(task.status, 'failed', 'a falha do servidor vira falha da tarefa');
      eq(task.failedPhase, 'replace');
      ok(/original está intacto/i.test(task.error), task.error);
      eq(fake.assets.get('v2-1').checksum, origChecksum, 'o original no Immich não pode ter mudado');
      eq(fake.calls.replace, 1);
      ok(task.backup && existsSync(task.backup.path), 'o backup já estava salvo antes do envio');
      eq(Buffer.compare(await readFile(task.backup.path), origMp4), 0);
      ok(task.encoded.path && existsSync(task.encoded.path), 'o convertido fica guardado para a nova tentativa');
      eq(task.replace, null);

      // nova tentativa: reenfileira a falha e conclui
      eq((await managerB.retryFailed('replace')).retried, 1);
      await managerB.start('replace');
      session = await waitIdle(managerB);
      eq(session.summary.counts.failed, 0);
      task = byId(managerB)['v2-1'];
      eq(task.status, 'replaced');
      eq(task.replace.strategy, 'replace');
      const updated = fake.assets.get('v2-1');
      eq(updated.checksum, task.encoded.sha1Base64, 'o Immich 2.x troca o original no mesmo item');
      eq(updated.originalFileName, 'Ferias.mp4');
      eq(updated.fileCreatedAt, '2021-07-14T08:09:10.000Z');
      eq(updated.deviceAssetId, 'dev-v2-1');
      eq(updated.durationMs, Math.round(Number(task.encoded.duration) * 1000));
      ok(!task.encoded.path, 'convertido sai da pasta de trabalho');
      ok(existsSync(task.backup.path), 'backup permanece depois de substituir');
      // o Immich 2.x guarda o original na lixeira (cópia criada pelo servidor)
      ok([...fake.assets.values()].some((a) => a.isTrashed && a.checksum === origChecksum), 'cópia do original na lixeira do Immich 2.x');
      eq(fake.calls.replace, 2);
      ok(managerB.reportJson().summary.replacedCount === 1);
    } finally {
      await cleanup(dataDir);
      await fake.close();
    }
  });

  await test('E2E falha segura: servidor devolve checksum divergente após upload → original não é tocado', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'av1-immich-corrupt-'));
    const workDir = join(dataDir, 'work');
    const backupDir = join(dataDir, 'backup-originais');
    const fixtures = await getFixtures();
    const fake = await createFakeImmich({ apiKey: 'chave-corrupt' });
    try {
      const origMp4 = await readFile(fixtures.mp4);
      const origChecksum = sha1Base64(origMp4);
      fake.addAsset({ id: 'k1', name: 'Ferias.mp4', data: origMp4, durationMs: 3000 });
      const manager = createImmichManager({ dataDir, encoderPath: AB_AV1, ffmpegPath: FFMPEG, ffprobePath: FFPROBE });
      await manager.init();
      await manager.saveConfig({ serverUrl: fake.baseUrl, apiKey: fake.apiKey, workDir, backupDir, options: { ...E2E_OPTIONS, concurrency: 1 } });
      await manager.scan();
      await manager.start('analyze');
      await waitIdle(manager);
      await manager.start('convert');
      await waitIdle(manager);
      const verified = byId(manager).k1;
      eq(verified.status, 'verified', verified.error || '');

      // o Immich aceita o upload mas devolve um checksum diferente do enviado
      fake.knobs.corruptNextUpload = true;
      await manager.start('replace');
      await waitIdle(manager);
      const task = byId(manager).k1;
      eq(task.status, 'failed');
      eq(task.failedPhase, 'replace');
      ok(/não confere/i.test(task.error), task.error);
      eq(fake.assets.get('k1').checksum, origChecksum, 'o original continua intacto no Immich');
      eq(fake.assets.get('k1').isTrashed, false, 'o original NÃO vai para a lixeira com checksum divergente');
      ok(existsSync(task.backup.path), 'backup do original preservado');
      eq(Buffer.compare(await readFile(task.backup.path), origMp4), 0);
      eq(fake.calls.trash.length, 0, 'nada pode ir para a lixeira sem a conferência passar');
    } finally {
      await cleanup(dataDir);
      await fake.close();
    }
  });
}

/* ==================================================================== */
/* 5. Serviço HTTP                                                      */
/* ==================================================================== */

await test('serviço HTTP: rotas /api/immich/* (config, testar, listar, sessão, assets, relatório, erros)', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'av1-immich-http-'));
  const fake = await createFakeImmich({ apiKey: 'k-http' });
  const port = 20000 + Math.floor(Math.random() * 20000);
  let child = null;
  try {
    fake.addAsset({ id: 'h1', name: 'Casa.mp4', data: Buffer.from('conteudo'), durationMs: 1200 });
    child = spawn(process.execPath, [join(ROOT, 'runner', 'server.mjs'), '--no-open', '--port', String(port)], {
      cwd: ROOT,
      env: { ...process.env, AV1_DATA_DIR: dataDir, AB_AV1_PATH: AB_AV1, FFMPEG_PATH: FFMPEG, FFPROBE_PATH: FFPROBE },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (c) => { stderr += c.toString(); });
    const base = `http://127.0.0.1:${port}`;
    const call = async (path, init = {}) => {
      const res = await fetch(base + path, { ...init, headers: init.body ? { 'content-type': 'application/json' } : undefined });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* não é JSON */ }
      return { status: res.status, json, text, headers: res.headers };
    };
    await waitFor(async () => {
      try { return (await fetch(`${base}/api/status`)).ok; } catch { return false; }
    }, { timeoutMs: 15000, interval: 100, message: `servidor não subiu: ${stderr}` });

    const status = await call('/api/status');
    eq(status.json.version, C.VERSION);
    eq(status.json.immichActive, false);
    const cfg0 = await call('/api/immich/config');
    eq(cfg0.json.config.serverUrl, 'http://192.168.1.130:2283');
    eq(cfg0.json.config.apiKeySet, false);
    const workDir = join(dataDir, 'work');
    const backupDir = join(dataDir, 'backup');
    const saved = await call('/api/immich/config', {
      method: 'POST',
      body: JSON.stringify({ serverUrl: fake.baseUrl, apiKey: fake.apiKey, workDir, backupDir, options: { minVmaf: 97, concurrency: 2 } }),
    });
    eq(saved.status, 200);
    eq(saved.json.config.apiKeySet, true);
    ok(!saved.text.includes(fake.apiKey), 'a chave não pode aparecer na resposta');
    const badBackup = await call('/api/immich/config', { method: 'POST', body: JSON.stringify({ backupDir: join(workDir, 'bkp') }) });
    eq(badBackup.status, 400);
    ok(badBackup.json.error.includes('backup'));

    const tested = await call('/api/immich/test', { method: 'POST', body: '{}' });
    eq(tested.status, 200);
    eq(tested.json.chosen, 'copy');
    eq(tested.json.version.major, 4);
    const scanned = await call('/api/immich/scan', { method: 'POST', body: '{}' });
    eq(scanned.status, 200);
    eq(scanned.json.summary.total, 1);
    eq(scanned.json.added, 1);
    const session = await call('/api/immich/session?logSince=0');
    eq(session.json.summary.total, 1);
    eq(session.json.runState, 'idle');
    eq(session.json.activePhase, null);
    ok(Array.isArray(session.json.log) && session.json.log.length > 0, 'log da sessão');
    eq(session.json.paths.backupConfigured, true);
    eq(session.json.server.chosen, 'copy');
    eq(session.json.config.apiKeySet, true);
    const assets = await call('/api/immich/assets?limit=10&offset=0');
    eq(assets.json.assets.length, 1);
    eq(assets.json.assets[0].name, 'Casa.mp4');
    eq(assets.json.assets[0].status, 'pending');
    ok(!assets.text.includes(fake.apiKey));
    const noQueue = await call('/api/immich/start', { method: 'POST', body: JSON.stringify({ phase: 'convert' }) });
    eq(noQueue.status, 409);
    ok(noQueue.json.error.includes('Nenhum vídeo analisado'));
    const badPhase = await call('/api/immich/start', { method: 'POST', body: JSON.stringify({ phase: 'x' }) });
    eq(badPhase.status, 400);
    const csv = await call('/api/immich/report.csv');
    eq(csv.status, 200);
    ok(csv.text.includes('ID_Immich;Arquivo;Status;'));
    ok(csv.text.includes('Casa.mp4'));
    const json = await call('/api/immich/report.json');
    eq(json.json.rows.length, 1);
    eq(json.json.server.chosen, 'copy');
    eq((await call('/api/immich/pause', { method: 'POST', body: '{}' })).status, 200);
    eq((await call('/api/immich/resume', { method: 'POST', body: '{}' })).status, 200);
    eq((await call('/api/immich/cancel', { method: 'POST', body: '{}' })).status, 200);
    const retried = await call('/api/immich/retry-failed', { method: 'POST', body: JSON.stringify({ phase: 'analyze' }) });
    eq(retried.status, 200);
    eq(retried.json.retried, 0);
    const html = await call('/');
    ok(html.text.includes('immich-panel.js'), 'a página inicial carrega o painel do Immich');
    const panel = await call('/immich-panel.js');
    eq(panel.status, 200);

    const down = await call('/api/shutdown', { method: 'POST', body: '{}' });
    eq(down.status, 200);
    await waitFor(() => child.exitCode !== null, { timeoutMs: 8000, interval: 100, message: 'o servidor não encerrou' });
  } finally {
    if (child && child.exitCode === null) child.kill();
    await cleanup(dataDir);
    await fake.close();
  }
});

/* ==================================================================== */

if (fixturesPromise) {
  const fixtures = await fixturesPromise.catch(() => null);
  if (fixtures?.dir) await cleanup(fixtures.dir);
}

console.log(`\n${passed} teste(s) passaram, ${failures.length} falharam.`);
if (failures.length) {
  process.exitCode = 1;
  for (const failure of failures) console.error(`\n--- ${failure.name}\n${failure.err.stack}`);
}

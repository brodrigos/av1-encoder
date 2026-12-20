/**
 * Testes do runner (motor de fila + serviço HTTP).
 *
 * Usa o encoder de mentira (AV1_ENCODER_FAKE=1), que percorre o MESMO caminho
 * de código do ab-av1 real — spawn substituído, eventos, reducer,
 * persistência, relatório — sem depender de mídia nem de GPU. Também sobe o
 * servidor de verdade numa porta aleatória e conversa por HTTP.
 *
 * Uso: node tests/test-runner.mjs
 */
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { request as httpRequest } from 'node:http';

const require = createRequire(import.meta.url);
const C = require('../lib/av1-core.js');
const { createJobManager } = await import('../runner/worker.mjs');

const ROOT = resolve(import.meta.dirname, '..');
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

/** Remove diretórios de teste com tolerância a gravações pendentes. */
async function cleanup(...paths) {
  await sleep(200);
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

async function waitFor(fn, { timeoutMs = 20000, interval = 100, message = 'condição não atingida' } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`${message} (${timeoutMs}ms)`);
    await sleep(interval);
  }
}

function terminal(job) {
  return ['done', 'failed', 'cancelled', 'interrupted'].includes(job.status);
}

async function makeWorkdir() {
  const dir = await mkdtemp(join(tmpdir(), 'av1-test-'));
  return dir;
}

async function makeVideos(dir, names) {
  await mkdir(dir, { recursive: true });
  const files = [];
  for (const name of names) {
    const path = join(dir, name);
    await writeFile(path, Buffer.alloc(4096, 1));
    files.push({ path, name, size: 4096 });
  }
  return files;
}

/* ==================================================================== */
/* Motor de fila                                                        */
/* ==================================================================== */

await test('fila completa: 2 concluem, 1 falha com sugestão e relatório', async () => {
  const dataDir = await makeWorkdir();
  const work = await makeWorkdir();
  const out = join(work, 'saida');
  const files = await makeVideos(work, ['A ok.mp4', 'B fail.mkv', 'C ok.mp4']);
  const manager = createJobManager({ dataDir, fake: true, encoderPath: 'fake-ab-av1' });
  await manager.init();

  const created = await manager.create({ files, outputDir: out, options: { mode: 'encode' } });
  eq(created.warnings.length, 0);

  const job = await waitFor(() => {
    const detail = manager.get(created.id);
    return terminal(detail) ? detail : null;
  }, { message: 'job não terminou' });

  eq(job.status, 'done');
  eq(job.rows.map((row) => row.status), ['done', 'failed', 'done']);
  eq(job.stats.done, 2);
  eq(job.stats.failed, 1);
  eq(job.rows[0].crf, 32);
  eq(job.rows[0].vmaf, 96.2);
  eq(job.rows[0].outputBytes, 700 * 1024);
  eq(job.rows[0].predictedPercent, 62);
  ok(job.rows[1].error.includes('suitable crf'));
  ok(job.rows[1].suggestion.includes('VMAF'));
  ok(job.rows[0].progress === 100);
  ok(job.progress === 100 || job.progress > 60);
  ok(job.log.length > 5, 'log deveria ter linhas');

  ok(existsSync(join(out, 'A ok_av1.mkv')), 'saída A não foi gravada');
  ok(existsSync(join(out, 'C ok_av1.mkv')), 'saída C não foi gravada');

  // Relatório e persistência
  const csv = C.toCsv(C.reportRows(job.rows));
  ok(csv.includes('A ok.mp4;Concluído'), 'CSV sem A');
  ok(csv.includes('B fail.mkv;Falhou'), 'CSV sem B');
  ok(existsSync(join(dataDir, 'jobs', `${created.id}.json`)), 'job não persistiu');

  const reloaded = createJobManager({ dataDir, fake: true, encoderPath: 'fake-ab-av1' });
  await reloaded.init();
  const old = reloaded.get(created.id);
  eq(old.status, 'done');
  eq(old.rows.length, 3);

  await cleanup(dataDir, work);
});

await test('retry-failed recoloca só as falhas na fila', async () => {
  const dataDir = await makeWorkdir();
  const work = await makeWorkdir();
  const files = await makeVideos(work, ['A ok.mp4', 'B fail.mkv']);
  const manager = createJobManager({ dataDir, fake: true });
  await manager.init();

  const created = await manager.create({ files, outputDir: join(work, 'out'), options: { mode: 'encode' } });
  await waitFor(() => terminal(manager.get(created.id)) && manager.get(created.id), { message: 'primeiro job' });

  const retry = await manager.retryFailed(created.id);
  eq(retry.retried, 1);
  const job = await waitFor(() => {
    const detail = manager.get(created.id);
    return terminal(detail) && detail.stats.failed === 1 ? detail : null;
  }, { message: 'retry não terminou' });
  eq(job.rows.filter((row) => row.status === 'done').length, 1);
  eq(job.rows.filter((row) => row.status === 'failed').length, 1);

  await cleanup(dataDir, work);
});

await test('skip-existing evita reprocessar saída válida', async () => {
  const dataDir = await makeWorkdir();
  const work = await makeWorkdir();
  const out = join(work, 'out');
  await mkdir(out, { recursive: true });
  const files = await makeVideos(work, ['Pronto.mp4']);
  await writeFile(join(out, 'Pronto_av1.mkv'), Buffer.alloc(1024));

  const manager = createJobManager({ dataDir, fake: true });
  await manager.init();
  const job = await manager.create({ files, outputDir: out, options: { mode: 'encode' } });
  eq(job.status, 'done');
  eq(job.stats.skipped, 1);
  eq(job.rows[0].status, 'skipped');

  await cleanup(dataDir, work);
});

await test('saída de 0 byte não conta como concluída', async () => {
  const dataDir = await makeWorkdir();
  const work = await makeWorkdir();
  const out = join(work, 'out');
  await mkdir(out, { recursive: true });
  const files = await makeVideos(work, ['Zero.mp4']);
  await writeFile(join(out, 'Zero_av1.mkv'), Buffer.alloc(0));

  const manager = createJobManager({ dataDir, fake: true });
  await manager.init();
  const job = await manager.create({ files, outputDir: out, options: { mode: 'encode' } });
  await waitFor(() => terminal(manager.get(job.id)) && manager.get(job.id), { message: 'job' });
  eq(manager.get(job.id).rows[0].status, 'done');
  ok(manager.get(job.id).rows[0].outputBytes > 0);

  await cleanup(dataDir, work);
});

await test('um job por vez: segundo espera na fila e pode ser cancelado', async () => {
  const dataDir = await makeWorkdir();
  const work = await makeWorkdir();
  const filesA = await makeVideos(work, ['A1 ok.mp4', 'A2 ok.mp4', 'A3 ok.mp4']);
  const filesB = await makeVideos(work, ['B1 ok.mp4']);
  const manager = createJobManager({ dataDir, fake: true });
  await manager.init();

  const jobA = await manager.create({ files: filesA, outputDir: join(work, 'outA'), options: { mode: 'encode' } });
  const jobB = await manager.create({ files: filesB, outputDir: join(work, 'outB'), options: { mode: 'encode' } });

  eq(manager.get(jobA.id).status === 'running' || manager.get(jobA.id).status === 'queued', true);
  ok(['queued', 'running'].includes(manager.get(jobB.id).status), 'B deveria aguardar');

  await manager.cancel(jobB.id);
  eq(manager.get(jobB.id).status, 'cancelled');

  const finishedA = await waitFor(() => {
    const detail = manager.get(jobA.id);
    return terminal(detail) ? detail : null;
  }, { message: 'A não terminou', timeoutMs: 30000 });
  eq(finishedA.status, 'done');
  eq(finishedA.stats.done, 3);
  eq(manager.get(jobB.id).status, 'cancelled');

  await cleanup(dataDir, work);
});

await test('cancelar durante a execução encerra sem deixar pendentes', async () => {
  const dataDir = await makeWorkdir();
  const work = await makeWorkdir();
  const files = await makeVideos(work, ['1 ok.mp4', '2 ok.mp4', '3 ok.mp4', '4 ok.mp4', '5 ok.mp4']);
  const manager = createJobManager({ dataDir, fake: true });
  await manager.init();

  const job = await manager.create({ files, outputDir: join(work, 'out'), options: { mode: 'encode' } });
  await sleep(120);
  await manager.cancel(job.id);

  const finished = await waitFor(() => {
    const detail = manager.get(job.id);
    return terminal(detail) ? detail : null;
  }, { message: 'cancelamento não terminou', timeoutMs: 30000 });

  eq(finished.status, 'cancelled');
  eq(finished.rows.filter((row) => row.status === 'pending').length, 0);
  ok(finished.rows.some((row) => row.status === 'cancelled'), 'deveria marcar cancelados');

  await cleanup(dataDir, work);
});

await test('modo analisar não escreve arquivo e guarda o CRF', async () => {
  const dataDir = await makeWorkdir();
  const work = await makeWorkdir();
  const files = await makeVideos(work, ['Analisar.mp4']);
  const manager = createJobManager({ dataDir, fake: true });
  await manager.init();

  const job = await manager.create({ files, outputDir: join(work, 'out'), options: { mode: 'analyze' } });
  const finished = await waitFor(() => {
    const detail = manager.get(job.id);
    return terminal(detail) ? detail : null;
  });
  eq(finished.rows[0].status, 'done');
  eq(finished.rows[0].crf, 32);
  eq(finished.rows[0].outputBytes, null);
  ok(!existsSync(join(work, 'out', 'Analisar_av1.mkv')), 'analisar não deve gravar arquivo');

  await cleanup(dataDir, work);
});

/* ==================================================================== */
/* Servidor HTTP                                                        */
/* ==================================================================== */

function freePort() {
  return 9000 + Math.floor(Math.random() * 900);
}

function rawRequest(port, path, { method = 'GET', body = null, headers = {} } = {}) {
  return new Promise((resolvePromise, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path,
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}), ...headers },
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk.toString('utf8'); });
      res.on('end', () => resolvePromise({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

await test('servidor HTTP: status, estático, varredura, job, CSV e origem', async () => {
  const port = freePort();
  const dataDir = await makeWorkdir();
  const work = await makeWorkdir();
  await makeVideos(work, ['Servidor ok.mp4', 'Servidor fail.mkv']);

  const child = spawn(process.execPath, [join(ROOT, 'runner', 'server.mjs'), '--port', String(port), '--fake', '--no-open'], {
    env: { ...process.env, AV1_DATA_DIR: dataDir, AV1_ENCODER_FAKE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  child.stdout.on('data', (chunk) => { serverLog += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk) => { serverLog += chunk.toString('utf8'); });

  try {
    const status = await waitFor(async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/status`);
        return response.ok ? response.json() : null;
      } catch {
        return null;
      }
    }, { timeoutMs: 15000, message: `servidor não subiu: ${serverLog.slice(-400)}` });

    eq(status.name, 'Codificador AV1');
    eq(status.fake, true);
    eq(status.encoder.ok, true);
    ok(status.cpuCount >= 1);

    // Só a própria página fala com o serviço: nada de CORS, outra origem leva 403.
    const mesmaOrigem = await rawRequest(port, '/api/status', { headers: { Origin: `http://127.0.0.1:${port}` } });
    eq(mesmaOrigem.status, 200);
    eq(mesmaOrigem.headers['access-control-allow-origin'], undefined);

    const outraPorta = await rawRequest(port, '/api/status', { headers: { Origin: 'http://127.0.0.1:8899' } });
    eq(outraPorta.status, 403);
    eq(outraPorta.headers['access-control-allow-origin'], undefined);

    const estranha = await rawRequest(port, '/api/status', { headers: { Origin: 'http://evil.example' } });
    eq(estranha.status, 403);

    // É isso que impede uma página qualquer de disparar um encode.
    const postFora = await rawRequest(port, '/api/scan', {
      method: 'POST',
      body: JSON.stringify({ path: work }),
      headers: { Origin: 'http://127.0.0.1:8899' },
    });
    eq(postFora.status, 403);

    // Preflight segue a mesma regra e não devolve permissão de origem.
    const preflight = await rawRequest(port, '/api/scan', { method: 'OPTIONS', headers: { Origin: 'http://127.0.0.1:8899' } });
    eq(preflight.status, 403);
    eq(preflight.headers['access-control-allow-origin'], undefined);

    // Host que não é loopback é recusado (DNS rebinding).
    const rebind = await rawRequest(port, '/api/status', { headers: { Host: 'evil.example' } });
    eq(rebind.status, 403);

    // Estático
    const page = await rawRequest(port, '/');
    eq(page.status, 200);
    ok(page.body.includes('Codificador AV1'));
    const tool = await rawRequest(port, '/tool.js');
    eq(tool.status, 200);
    ok(tool.body.includes("id: 'av1-encoder'"));

    // Ícone do app servido pela própria página (aba do navegador, Linux e Windows).
    ok(page.body.includes('href="favicon.ico"'), 'página sem link para o favicon');
    const ico = await rawRequest(port, '/favicon.ico');
    eq(ico.status, 200);
    eq(ico.headers['content-type'], 'image/x-icon');
    const svg = await rawRequest(port, '/icon.svg');
    eq(svg.status, 200);
    eq(svg.headers['content-type'], 'image/svg+xml');

    // Traversal não escapa da raiz
    const traversal = await rawRequest(port, '/../package.json');
    ok([403, 404].includes(traversal.status), `traversal status ${traversal.status}`);

    // Varredura e plano
    const scan = JSON.parse((await rawRequest(port, '/api/scan', {
      method: 'POST',
      body: JSON.stringify({ path: work }),
    })).body);
    eq(scan.files.length, 2);

    const plan = JSON.parse((await rawRequest(port, '/api/plan', {
      method: 'POST',
      body: JSON.stringify({ files: scan.files, outputDir: join(work, 'out'), options: { mode: 'encode', preset: 6 } }),
    })).body);
    eq(plan.counts.encode, 2);
    ok(plan.samples[0].command.includes('--preset 6'));

    // Job via HTTP
    const created = JSON.parse((await rawRequest(port, '/api/jobs', {
      method: 'POST',
      body: JSON.stringify({ files: scan.files, outputDir: join(work, 'out'), options: { mode: 'encode' } }),
    })).body);
    ok(created.job?.id, 'job sem id');
    eq(created.job.rows.length, 2);

    const finished = await waitFor(async () => {
      const response = await fetch(`http://127.0.0.1:${port}/api/jobs/${created.job.id}`);
      const payload = await response.json();
      return terminal(payload.job) ? payload.job : null;
    }, { timeoutMs: 30000, message: 'job HTTP não terminou' });
    eq(finished.status, 'done');
    eq(finished.stats.done, 1);
    eq(finished.stats.failed, 1);

    const csv = await fetch(`http://127.0.0.1:${port}/api/jobs/${created.job.id}/report.csv`);
    eq(csv.status, 200);
    const csvText = await csv.text();
    ok(csvText.includes('Servidor ok.mp4'));
    ok(csvText.includes('Servidor fail.mkv'));

    const badJson = await rawRequest(port, '/api/scan', { method: 'POST', body: '{quebrado' });
    eq(badJson.status, 400);

    const missing = await rawRequest(port, '/api/jobs/nao-existe');
    eq(missing.status, 404);
  } finally {
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
      } else {
        child.kill('SIGKILL');
      }
    } catch { /* já morreu */ }
    await sleep(300);
    await cleanup(dataDir, work);
  }
});

/* ==================================================================== */

console.log(`\n${passed} teste(s) de runner passaram, ${failures.length} falharam.`);
if (failures.length) {
  process.exitCode = 1;
  for (const failure of failures) console.error(`\n--- ${failure.name}\n${failure.err.stack}`);
}

/**
 * Testes do atualizador do AppImage (runner/updater.mjs).
 *
 * Um "GitHub" de mentira em 127.0.0.1 serve o JSON do release e o arquivo do
 * AppImage. O teste confere o que o atualizador faz com o AppImage em uso:
 * baixa, valida o SHA256, substitui o arquivo e marca como pronto. Cobre
 * também versão igual, release prévia, digest errado, erro do GitHub e o modo
 * desligado. Não toca na rede nem em arquivos fora da pasta temporária.
 */
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assetDigest, compareVersions, createUpdater, parseVersion, pickAsset } from '../runner/updater.mjs';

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

const NEW_BYTES = Buffer.from('#!/bin/sh\necho AppImage novo\n');
const NEW_SHA = createHash('sha256').update(NEW_BYTES).digest('hex');

/** GitHub falso: GET /latest devolve o release; GET /asset devolve o AppImage. */
function startGithub({ tag = 'v1.2.0', digest = `sha256:${NEW_SHA}`, body = NEW_BYTES, prerelease = false, size = NEW_BYTES.length, status = 200 } = {}) {
  const hits = { latest: 0, asset: 0 };
  return new Promise((resolvePromise) => {
    const server = createServer((req, res) => {
      if (req.url === '/latest') {
        hits.latest++;
        if (status !== 200) {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end('{}');
          return;
        }
        const port = server.address().port;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          tag_name: tag,
          draft: false,
          prerelease,
          html_url: 'https://example.test/release',
          assets: [
            { name: 'Codificador_AV1-0.0.1-aarch64.AppImage', size: 1, digest: 'sha256:' + '0'.repeat(64), browser_download_url: `http://127.0.0.1:${port}/asset` },
            { name: `Codificador_AV1-${tag.replace(/^v/, '')}-x86_64.AppImage`, size, digest, browser_download_url: `http://127.0.0.1:${port}/asset` },
            { name: 'outro-arquivo.zip', size: 1, digest: null, browser_download_url: `http://127.0.0.1:${port}/asset` },
          ],
        }));
        return;
      }
      if (req.url === '/asset') {
        hits.asset++;
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length });
        res.end(body);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, '127.0.0.1', () => {
      resolvePromise({ server, hits, url: `http://127.0.0.1:${server.address().port}/latest` });
    });
  });
}

async function fakeAppImage(dir, content = '#!/bin/sh\necho AppImage antigo\n') {
  const target = join(dir, 'Codificador_AV1-x86_64.AppImage');
  await writeFile(target, content, { mode: 0o755 });
  return target;
}

/* ==================================================================== */

await test('versões: compara x.y.z e ignora o que não é versão', async () => {
  eq(parseVersion('v1.2.3'), [1, 2, 3]);
  eq(parseVersion('1.2'), null);
  eq(compareVersions('v1.1.0', '1.0.0'), 1);
  eq(compareVersions('1.0.0', 'v1.0.0'), 0);
  eq(compareVersions('1.0.0', '1.1.0'), -1);
  eq(compareVersions('1.10.0', '1.9.0'), 1);
  eq(compareVersions('latest', '1.0.0'), null);
});

await test('release: escolhe o AppImage x86_64 e lê o digest sha256', async () => {
  const release = {
    assets: [
      { name: 'Codificador_AV1-1.2.0-aarch64.AppImage', digest: 'sha256:' + '0'.repeat(64) },
      { name: 'Codificador_AV1-1.2.0-x86_64.AppImage', digest: `sha256:${NEW_SHA}` },
    ],
  };
  eq(pickAsset(release).name, 'Codificador_AV1-1.2.0-x86_64.AppImage');
  eq(assetDigest(pickAsset(release)), NEW_SHA);
  eq(assetDigest({ digest: 'md5:abc' }), null);
  eq(pickAsset({ assets: [{ name: 'notas.txt' }] }), null);
});

await test('release novo: baixa, confere o SHA256 e substitui o AppImage', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'av1-upd-'));
  const github = await startGithub({ tag: 'v1.2.0' });
  try {
    const target = await fakeAppImage(dir);
    const updater = createUpdater({ currentVersion: '1.1.0', targetFile: target, apiUrl: github.url });
    const state = await updater.check();
    eq(state.status, 'ready');
    eq(state.latest, '1.2.0');
    eq(state.available, true);
    eq(state.progress, 100);
    eq(state.error, null);
    ok(Buffer.from(await readFile(target)).equals(NEW_BYTES), 'o AppImage em uso não foi substituído');
    const info = await stat(target);
    ok((info.mode & 0o111) !== 0, 'o AppImage novo precisa ficar executável');
    eq(await readdir(dir), ['Codificador_AV1-x86_64.AppImage'], 'não pode sobrar arquivo temporário');
    // Depois de pronto, uma nova checagem não baixa de novo.
    await updater.check();
    eq(github.hits.asset, 1);
    updater.stop();
  } finally {
    github.server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

await test('mesma versão: não baixa nada e não toca no arquivo', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'av1-upd-'));
  const github = await startGithub({ tag: 'v1.1.0' });
  try {
    const old = '#!/bin/sh\necho AppImage atual\n';
    const target = await fakeAppImage(dir, old);
    const updater = createUpdater({ currentVersion: '1.1.0', targetFile: target, apiUrl: github.url });
    const state = await updater.check();
    eq(state.status, 'up-to-date');
    eq(state.available, false);
    eq(github.hits.asset, 0);
    eq(await readFile(target, 'utf8'), old);
    updater.stop();
  } finally {
    github.server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

await test('release prévia é ignorada', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'av1-upd-'));
  const github = await startGithub({ tag: 'v2.0.0', prerelease: true });
  try {
    const target = await fakeAppImage(dir);
    const updater = createUpdater({ currentVersion: '1.1.0', targetFile: target, apiUrl: github.url });
    const state = await updater.check();
    eq(state.status, 'up-to-date');
    eq(state.available, false);
    eq(github.hits.asset, 0);
    updater.stop();
  } finally {
    github.server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

await test('SHA256 divergente: erro, arquivo antigo intacto e temporário removido', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'av1-upd-'));
  const wrong = 'sha256:' + 'f'.repeat(64);
  const github = await startGithub({ tag: 'v1.2.0', digest: wrong });
  try {
    const old = '#!/bin/sh\necho AppImage antigo\n';
    const target = await fakeAppImage(dir, old);
    const updater = createUpdater({ currentVersion: '1.1.0', targetFile: target, apiUrl: github.url });
    const state = await updater.check();
    eq(state.status, 'error');
    ok(/SHA256/.test(state.error), `mensagem deveria falar de SHA256: ${state.error}`);
    eq(state.available, true);
    eq(state.latest, '1.2.0');
    eq(await readFile(target, 'utf8'), old);
    eq(await readdir(dir), ['Codificador_AV1-x86_64.AppImage']);
    updater.stop();
  } finally {
    github.server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

await test('GitHub responde erro: estado error, sem marcar versão e sem tocar no arquivo', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'av1-upd-'));
  const github = await startGithub({ status: 500 });
  try {
    const old = '#!/bin/sh\necho AppImage antigo\n';
    const target = await fakeAppImage(dir, old);
    const updater = createUpdater({ currentVersion: '1.1.0', targetFile: target, apiUrl: github.url });
    const state = await updater.check();
    eq(state.status, 'error');
    ok(/HTTP 500/.test(state.error), `mensagem deveria citar HTTP 500: ${state.error}`);
    eq(state.available, false);
    eq(await readFile(target, 'utf8'), old);
    updater.stop();
  } finally {
    github.server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

await test('fora do AppImage ou com AV1_NO_UPDATE=1 fica desligado', async () => {
  const semArquivo = createUpdater({ currentVersion: '1.1.0', targetFile: '' });
  eq(semArquivo.state().enabled, false);
  eq(semArquivo.state().status, 'disabled');
  eq((await semArquivo.check()).status, 'disabled');

  const desligado = createUpdater({ currentVersion: '1.1.0', targetFile: '/tmp/av1-x86_64.AppImage', enabled: false });
  eq(desligado.state().enabled, false);
  eq(desligado.state().status, 'disabled');
  eq((await desligado.check()).status, 'disabled');
});

await test('checkNow: já na última versão, força a consulta e responde na hora', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'av1-upd-'));
  const github = await startGithub({ tag: 'v1.1.0' });
  try {
    const target = await fakeAppImage(dir);
    const updater = createUpdater({ currentVersion: '1.1.0', targetFile: target, apiUrl: github.url });
    const first = await updater.checkNow();
    eq(first.status, 'up-to-date');
    eq(first.current, '1.1.0');
    eq(github.hits.latest, 1);
    eq(github.hits.asset, 0);
    // Uma segunda checagem forçada precisa consultar o GitHub de novo.
    const second = await updater.checkNow();
    eq(second.status, 'up-to-date');
    eq(github.hits.latest, 2);
    eq(github.hits.asset, 0);
    updater.stop();
  } finally {
    github.server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

await test('checkNow: versão nova devolve "downloading" na hora e troca o arquivo em segundo plano', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'av1-upd-'));
  const github = await startGithub({ tag: 'v1.2.0' });
  try {
    const target = await fakeAppImage(dir);
    const updater = createUpdater({ currentVersion: '1.1.0', targetFile: target, apiUrl: github.url });
    const state = await updater.checkNow();
    eq(state.status, 'downloading');
    eq(state.latest, '1.2.0');
    eq(state.available, true);
    // O download segue em segundo plano até o arquivo ser substituído.
    for (let i = 0; i < 100 && updater.state().status !== 'ready'; i++) await new Promise((r) => setTimeout(r, 20));
    eq(updater.state().status, 'ready');
    eq(updater.state().progress, 100);
    ok(Buffer.from(await readFile(target)).equals(NEW_BYTES), 'o AppImage não foi trocado');
    eq(await readdir(dir), ['Codificador_AV1-x86_64.AppImage']);
    updater.stop();
  } finally {
    github.server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

/* ==================================================================== */

console.log(`\n${passed} teste(s) do atualizador passaram, ${failures.length} falharam.`);
if (failures.length) {
  process.exitCode = 1;
  for (const failure of failures) console.error(`\n--- ${failure.name}\n${failure.err.stack}`);
}

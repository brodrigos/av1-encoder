/**
 * Testes de metadados: datas do arquivo, aplicação real com ffmpeg/ffprobe e o
 * caminho completo do runner e do CLI (encoder de mentira que imita o ab-av1 e
 * "codifica" copiando um MKV/MP4 preparado, sem metadados).
 *
 * A parte de integração só roda quando ffmpeg e ffprobe estão disponíveis
 * (PATH, FFMPEG_PATH/FFPROBE_PATH); o resto roda sempre.
 *
 * Uso: node tests/test-metadata.mjs
 */
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const C = require('../lib/av1-core.js');
const {
  preserveMetadata, probeMedia, runTool, copyFileTimes,
  resolveFfmpeg, resolveFfprobe, WINDOWS_TIMES_SCRIPT,
} = await import('../runner/metadata.mjs');
const { createJobManager } = await import('../runner/worker.mjs');

const ROOT = resolve(import.meta.dirname, '..');
const FFMPEG = resolveFfmpeg();
const FFPROBE = resolveFfprobe();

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
  await sleep(150);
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

async function waitFor(fn, { timeoutMs = 30000, interval = 100, message = 'condição não atingida' } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`${message} (${timeoutMs}ms)`);
    await sleep(interval);
  }
}

/** Tag por nome sem diferenciar maiúsculas (MKV grava HANDLER_NAME, MP4 handler_name). */
function tagValue(tags, key) {
  if (!tags) return undefined;
  const found = Object.keys(tags).find((name) => name.toLowerCase() === key.toLowerCase());
  return found ? tags[found] : undefined;
}

/* ==================================================================== */
/* Datas do arquivo (sem ffmpeg)                                        */
/* ==================================================================== */

await test('copyFileTimes: Windows define CreationTime via PowerShell; falha vira aviso', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'av1-meta-times-'));
  try {
    const source = join(dir, 'origem.bin');
    const target = join(dir, 'destino.bin');
    await writeFile(source, 'a');
    await writeFile(target, 'b');
    const when = new Date('2019-07-14T08:09:10.000Z');
    await utimes(source, when, when);

    const calls = [];
    const fakeRun = async (bin, args, options) => {
      calls.push({ bin, args, options });
      return { ok: true, code: 0, stdout: '', stderr: '' };
    };

    const result = await copyFileTimes(source, target, { platform: 'win32', run: fakeRun });
    eq(calls.length, 1, 'deveria chamar o PowerShell uma vez');
    eq(calls[0].bin, 'powershell.exe');
    ok(calls[0].args.includes('-Command') && calls[0].args.includes(WINDOWS_TIMES_SCRIPT));
    const sourceInfo = await stat(source);
    eq(calls[0].options.env.AV1_META_PATH, resolve(target));
    eq(calls[0].options.env.AV1_META_BIRTH, sourceInfo.birthtime.toISOString());
    eq(calls[0].options.env.AV1_META_MTIME, when.toISOString());
    eq(calls[0].options.env.AV1_META_ATIME, when.toISOString());
    eq(result.windowsCreation, true);
    eq((await stat(target)).mtime.toISOString(), when.toISOString());

    const failed = await copyFileTimes(source, target, {
      platform: 'win32',
      run: async () => ({ ok: false, code: 1, stdout: '', stderr: 'sem permissão' }),
    });
    eq(failed.windowsCreation, false);
    ok(String(failed.warning).includes('sem permissão'));

    const linux = await copyFileTimes(source, target, { platform: 'linux', run: fakeRun });
    eq(linux.windowsCreation, false);
    eq(linux.warning, null);
    eq(calls.length, 1, 'fora do Windows não chama o PowerShell');
    eq((await stat(target)).mtime.toISOString(), when.toISOString());
  } finally {
    await cleanup(dir);
  }
});

/* ==================================================================== */
/* Integração com ffmpeg/ffprobe de verdade                             */
/* ==================================================================== */

const ffOk = (await runTool(FFMPEG, ['-version'], { timeoutMs: 8000 })).ok;
const probeOk = (await runTool(FFPROBE, ['-version'], { timeoutMs: 8000 })).ok;

async function ff(args) {
  const result = await runTool(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { timeoutMs: 60000 });
  if (!result.ok) throw new Error(`ffmpeg falhou: ${(result.stderr || '').trim() || result.code}`);
}

/** Cria um "ab-av1" de mentira (script Node) que copia AV1_FAKE_OUTPUT para o -o. */
async function makeFakeEncoder(dir) {
  await mkdir(dir, { recursive: true });
  const script = join(dir, 'fake-ab-av1.mjs');
  await writeFile(script, `#!/usr/bin/env node
import { copyFileSync } from 'node:fs';
import { basename } from 'node:path';
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('ab-av1 0.11.5'); process.exit(0); }
const out = argv[argv.indexOf('-o') + 1];
const payload = process.env.AV1_FAKE_OUTPUT;
if (!out || !payload) { console.error('fake ab-av1: falta -o ou AV1_FAKE_OUTPUT'); process.exit(2); }
console.log('encoding sample 1/1 crf 32');
console.log('sample 1/1 crf 32 VMAF 96.20 (62%)');
console.log('crf 32 VMAF 96.20 predicted video stream size 5.00 KiB (62%) taking 1 second');
console.log('crf 32 successful');
console.log('encoding ' + basename(out));
copyFileSync(payload, out);
console.log('Encoded 5.00 KiB (62%)');
`);
  if (process.platform === 'win32') {
    const cmd = join(dir, 'fake-ab-av1.cmd');
    await writeFile(cmd, `@"${process.execPath}" "${script}" %*\r\n`);
    return cmd;
  }
  const bin = join(dir, 'fake-ab-av1');
  await writeFile(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  await chmod(bin, 0o755);
  return bin;
}

if (!ffOk || !probeOk) {
  console.log('ffmpeg/ffprobe não encontrados — testes de integração de metadados pulados.');
} else {
  const work = await mkdtemp(join(tmpdir(), 'av1-meta-'));
  try {
    // Original com cara de .mov de iPhone: data antiga, GPS, aparelho, título e faixas.
    const source = join(work, 'iPhone.mov');
    await ff([
      '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-c:v', 'mpeg4', '-q:v', '5', '-c:a', 'aac',
      '-metadata', 'creation_time=2019-07-14T08:09:10Z',
      '-metadata', 'com.apple.quicktime.creationdate=2019-07-14T10:09:10+0200',
      '-metadata', 'com.apple.quicktime.make=Apple',
      '-metadata', 'com.apple.quicktime.model=iPhone 11',
      '-metadata', 'com.apple.quicktime.location.ISO6709=+38.1234-009.1234+132.456/',
      '-metadata', 'title=Viagem',
      '-metadata:s:v:0', 'creation_time=2019-07-14T08:09:10Z',
      '-metadata:s:v:0', 'handler_name=Core Media Video',
      '-metadata:s:a:0', 'creation_time=2019-07-14T08:09:10Z',
      '-metadata:s:a:0', 'handler_name=Core Media Audio',
      '-movflags', 'use_metadata_tags',
      source,
    ]);
    const when = new Date('2019-07-14T08:09:10.000Z');
    await utimes(source, when, when);

    // "Saída do ab-av1": mesma mídia, sem nenhuma tag, sem capítulos, data de hoje.
    const bareMkv = join(work, 'bare.mkv');
    const bareMp4 = join(work, 'bare.mp4');
    await ff(['-i', source, '-map', '0', '-c', 'copy', '-map_metadata', '-1', bareMkv]);
    await ff(['-i', source, '-map', '0', '-c', 'copy', '-map_metadata', '-1', '-movflags', '+use_metadata_tags', bareMp4]);
    const bareProbe = await probeMedia(FFPROBE, bareMkv);
    eq(tagValue(bareProbe.format.tags, 'creation_time'), undefined, 'alvo deve começar sem creation_time');

    await test('preserveMetadata aplica tags, faixas e datas do original no MKV', async () => {
      const target = join(work, 'alvo.mkv');
      await copyFile(bareMkv, target);
      await utimes(target, new Date(), new Date());

      const result = await preserveMetadata({ source, target });
      eq(result.ok, true, `erro: ${result.error}`);
      eq(result.tags, 6);
      eq(result.streamTags, 6);
      eq(result.chapters, 0);
      eq(result.timestamps, true);

      const probe = await probeMedia(FFPROBE, target);
      ok(String(tagValue(probe.format.tags, 'creation_time')).startsWith('2019-07-14T08:09:10'), 'creation_time do original');
      eq(tagValue(probe.format.tags, 'title'), 'Viagem');
      eq(tagValue(probe.format.tags, 'com.apple.quicktime.creationdate'), '2019-07-14T10:09:10+0200');
      eq(tagValue(probe.format.tags, 'com.apple.quicktime.make'), 'Apple');
      eq(tagValue(probe.format.tags, 'com.apple.quicktime.model'), 'iPhone 11');
      eq(tagValue(probe.format.tags, 'com.apple.quicktime.location.ISO6709'), '+38.1234-009.1234+132.456/');
      eq(tagValue(probe.format.tags, 'major_brand'), undefined, 'marca do contêiner antigo não entra');
      eq(tagValue(probe.format.tags, 'compatible_brands'), undefined);
      const video = probe.streams.find((s) => s.codec_type === 'video');
      const audio = probe.streams.find((s) => s.codec_type === 'audio');
      eq(tagValue(video.tags, 'handler_name'), 'Core Media Video');
      eq(tagValue(audio.tags, 'handler_name'), 'Core Media Audio');
      eq((await stat(target)).mtime.getTime(), when.getTime(), 'data de modificação');
      eq((await readdir(work)).filter((name) => name.includes('.av1meta-')).length, 0, 'temporário removido');
    });

    await test('preserveMetadata mantém com.apple.quicktime.* e creation_time nas faixas em MP4', async () => {
      const target = join(work, 'alvo.mp4');
      await copyFile(bareMp4, target);
      await utimes(target, new Date(), new Date());

      const result = await preserveMetadata({ source, target });
      eq(result.ok, true, `erro: ${result.error}`);
      const probe = await probeMedia(FFPROBE, target);
      ok(String(tagValue(probe.format.tags, 'creation_time')).startsWith('2019-07-14T08:09:10'));
      eq(tagValue(probe.format.tags, 'com.apple.quicktime.model'), 'iPhone 11');
      eq(tagValue(probe.format.tags, 'com.apple.quicktime.creationdate'), '2019-07-14T10:09:10+0200');
      eq(tagValue(probe.format.tags, 'major_brand'), 'isom');
      const video = probe.streams.find((s) => s.codec_type === 'video');
      eq(tagValue(video.tags, 'handler_name'), 'Core Media Video');
      ok(String(tagValue(video.tags, 'creation_time') || '').startsWith('2019-07-14T08:09:10'), 'creation_time da faixa de vídeo');
      eq((await stat(target)).mtime.getTime(), when.getTime());
    });

    await test('preserveMetadata leva capítulos (com títulos) e tags do MKV original', async () => {
      const metaFile = join(work, 'capitulos.txt');
      await writeFile(metaFile, [
        ';FFMETADATA1',
        'title=Com capítulos',
        '',
        '[CHAPTER]',
        'TIMEBASE=1/1000',
        'START=0',
        'END=1000',
        'title=Primeiro',
        '',
        '[CHAPTER]',
        'TIMEBASE=1/1000',
        'START=1000',
        'END=2000',
        'title=Segundo',
        '',
      ].join('\n'));
      const base = join(work, 'base.mkv');
      await ff(['-f', 'lavfi', '-i', 'testsrc=duration=2:size=160x120:rate=10', '-c:v', 'mpeg4', '-q:v', '5', base]);
      const chaptered = join(work, 'chaptered.mkv');
      await ff([
        '-i', base, '-i', metaFile, '-map', '0:v', '-map_metadata', '1', '-map_chapters', '1',
        '-c', 'copy', '-metadata', 'creation_time=2018-01-02T03:04:05Z', chaptered,
      ]);
      const bare = join(work, 'bare-chap.mkv');
      await ff(['-i', chaptered, '-map', '0:v', '-c', 'copy', '-map_metadata', '-1', '-map_chapters', '-1', bare]);
      const target = join(work, 'alvo-chap.mkv');
      await copyFile(bare, target);

      const result = await preserveMetadata({ source: chaptered, target });
      eq(result.ok, true, `erro: ${result.error}`);
      eq(result.chapters, 2);
      const probe = await probeMedia(FFPROBE, target);
      eq(probe.chapters.length, 2);
      eq(tagValue(probe.chapters[0].tags, 'title'), 'Primeiro');
      eq(tagValue(probe.chapters[1].tags, 'title'), 'Segundo');
      eq(tagValue(probe.format.tags, 'title'), 'Com capítulos');
      ok(String(tagValue(probe.format.tags, 'creation_time')).startsWith('2018-01-02T03:04:05'));
    });

    await test('falha no remux não altera o arquivo codificado e ainda copia as datas', async () => {
      const corrupt = join(work, 'corrompido.mkv');
      await writeFile(corrupt, 'isto não é um vídeo');
      const broken = await preserveMetadata({ source, target: corrupt });
      eq(broken.ok, false);
      ok(broken.error && broken.error.length > 0, 'deveria explicar a falha');
      eq(broken.timestamps, true);
      eq(await readFile(corrupt, 'utf8'), 'isto não é um vídeo');
      eq((await stat(corrupt)).mtime.getTime(), when.getTime(), 'datas copiadas mesmo sem remux');

      const intact = join(work, 'intacto.mkv');
      await copyFile(bareMkv, intact);
      const before = await readFile(intact);
      const noFfmpeg = await preserveMetadata({ source, target: intact, ffmpegPath: join(work, 'nao-existe-ffmpeg') });
      eq(noFfmpeg.ok, false);
      ok(noFfmpeg.error && noFfmpeg.error.length > 0);
      ok(before.equals(await readFile(intact)), 'arquivo codificado não pode ser alterado');
      eq((await readdir(work)).filter((name) => name.includes('.av1meta-')).length, 0, 'temporário removido');
    });

    await test('runner: aplica metadados no fim do encode e respeita preserveMetadata=false', async () => {
      const dataDir = join(work, 'dados');
      const encoder = await makeFakeEncoder(join(work, 'fakebin'));
      const previous = process.env.AV1_FAKE_OUTPUT;
      process.env.AV1_FAKE_OUTPUT = bareMkv;
      try {
        const manager = createJobManager({ dataDir, fake: false, encoderPath: encoder, ffmpegPath: FFMPEG, ffprobePath: FFPROBE });
        await manager.init();
        const files = [{ path: source, name: C.basename(source), size: (await stat(source)).size }];
        const terminal = (detail) => ['done', 'failed', 'cancelled', 'interrupted'].includes(detail.status) ? detail : null;

        const job = await manager.create({ files, outputDir: join(work, 'saida-runner'), options: { mode: 'encode' } });
        const done = await waitFor(() => terminal(manager.get(job.id)) && manager.get(job.id), { message: 'job não terminou' });
        eq(done.status, 'done');
        eq(done.rows[0].status, 'done');
        eq(done.rows[0].metadataApplied, true);
        ok(done.log.some((entry) => entry.type === 'metadata'), 'log deveria registrar os metadados');
        const output = done.rows[0].outputPath;
        const probe = await probeMedia(FFPROBE, output);
        ok(String(tagValue(probe.format.tags, 'creation_time')).startsWith('2019-07-14T08:09:10'));
        eq(tagValue(probe.format.tags, 'com.apple.quicktime.make'), 'Apple');
        eq((await stat(output)).mtime.getTime(), when.getTime());

        const job2 = await manager.create({ files, outputDir: join(work, 'saida-runner-sem'), options: { mode: 'encode', preserveMetadata: false } });
        const done2 = await waitFor(() => terminal(manager.get(job2.id)) && manager.get(job2.id), { message: 'job 2 não terminou' });
        eq(done2.rows[0].status, 'done');
        eq(done2.rows[0].metadataApplied, null);
        ok(!done2.log.some((entry) => entry.type === 'metadata'), 'desligado não deveria registrar metadados');
        const probe2 = await probeMedia(FFPROBE, done2.rows[0].outputPath);
        eq(tagValue(probe2.format.tags, 'creation_time'), undefined);
        ok(Math.abs((await stat(done2.rows[0].outputPath)).mtime.getTime() - Date.now()) < 60000, 'data de hoje quando desligado');
      } finally {
        if (previous === undefined) delete process.env.AV1_FAKE_OUTPUT;
        else process.env.AV1_FAKE_OUTPUT = previous;
      }
    });

    await test('CLI: aplica metadados do original no arquivo processado', async () => {
      const encoder = await makeFakeEncoder(join(work, 'fakeclibin'));
      const outDir = join(work, 'saida-cli');
      const result = await new Promise((resolvePromise) => {
        const child = spawn(process.execPath, [join(ROOT, 'cli', 'av1-batch.mjs'), source, '--output', outDir, '--ab-av1', encoder, '--json'], {
          env: { ...process.env, AV1_FAKE_OUTPUT: bareMkv },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
        child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
        child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
      });
      eq(result.code, 0, `cli saiu com ${result.code}: ${result.stderr.slice(-300)}`);
      const report = JSON.parse(result.stdout);
      eq(report.rows.length, 1);
      eq(report.rows[0].status, 'done');
      const output = report.rows[0].outputPath;
      const probe = await probeMedia(FFPROBE, output);
      ok(String(tagValue(probe.format.tags, 'creation_time')).startsWith('2019-07-14T08:09:10'));
      eq(tagValue(probe.format.tags, 'title'), 'Viagem');
      eq((await stat(output)).mtime.getTime(), when.getTime());
    });
  } finally {
    await cleanup(work);
  }
}

/* ==================================================================== */

console.log(`\n${passed} teste(s) passaram, ${failures.length} falharam.`);
if (failures.length) {
  process.exitCode = 1;
  for (const failure of failures) console.error(`\n--- ${failure.name}\n${failure.err.stack}`);
}

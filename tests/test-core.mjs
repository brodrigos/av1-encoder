/**
 * Testes do núcleo puro (sem DOM, sem disco).
 *
 * Cobre exatamente o que quebrava na interface antiga: leitura da saída do
 * ab-av1, decisão de caminho de saída, opções fora de faixa, planejamento da
 * fila e cálculo de economia/ETA.
 *
 * Uso: node tests/test-core.mjs
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const C = require('../lib/av1-core.js');
const ROOT = resolve(import.meta.dirname, '..');

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed++;
  } catch (err) {
    failures.push({ name, err });
    console.error(`✗ ${name}\n  ${err.message}`);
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

function near(actual, expected, tolerance = 0.01, message = '') {
  if (Math.abs(actual - expected) > tolerance) {
    throw new Error(`${message} esperado ~${expected}, recebido ${actual}`);
  }
}

function parseFixture(name) {
  const state = C.createFileState({ path: `D:/videos/${name}.mkv`, size: 1_000_000_000, duration: 6000 });
  const lines = readFileSync(join(ROOT, 'fixtures', name), 'utf8').split(/\r?\n/);
  const events = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const event = C.parseLine(line);
    events.push(event);
    C.reduceEvent(state, event);
  }
  return { state, events };
}

/* ==================================================================== */
/* Formatação                                                           */
/* ==================================================================== */

test('formatBytes usa base 1024 e vírgula decimal', () => {
  eq(C.formatBytes(0), '0 B');
  eq(C.formatBytes(1024), '1,00 KiB');
  eq(C.formatBytes(1536), '1,50 KiB');
  eq(C.formatBytes(1181116006), '1,10 GiB');
  eq(C.formatBytes(null), '—');
});

test('parseSize entende o tamanho previsto do ab-av1', () => {
  eq(C.parseSize('443.25 KiB'), Math.round(443.25 * 1024));
  eq(C.parseSize('1.19 GiB'), Math.round(1.19 * 1024 ** 3));
  eq(C.parseSize('texto'), null);
});

test('formatDuration/formatEta', () => {
  eq(C.formatDuration(8), '8s');
  eq(C.formatDuration(95), '1m 35s');
  eq(C.formatDuration(3725), '1h 02m');
  eq(C.formatEta(0), '—');
  eq(C.formatEta(95), '~1m 35s');
});

test('parseClock e parseEtaText (plural importa)', () => {
  eq(C.parseClock('00:01:23.50'), 83.5);
  eq(C.parseEtaText('1 second'), 1);
  eq(C.parseEtaText('88 minutes'), 5280);
  eq(C.parseEtaText('4 hours'), 14400);
  eq(C.parseEtaText('2 hours 30 minutes'), 9000);
  eq(C.parseEtaText('sem previsão'), null);
});

test('formatPercent/number em pt-BR', () => {
  eq(C.formatPercent(45.25), '45,3%');
  eq(C.formatNumber(31.75, 2), '31,75');
  eq(C.formatNumber(null), '—');
});

test('caminhos e extensões', () => {
  eq(C.basename('D:\\a\\b\\filme.mkv'), 'filme.mkv');
  eq(C.dirname('D:\\a\\b\\filme.mkv'), 'D:\\a\\b');
  eq(C.dirname('/home/x/filme.mp4'), '/home/x');
  eq(C.extname('D:\\a\\FILME.MKV'), '.mkv');
  eq(C.stem('D:\\a\\filme.pt.mkv'), 'filme.pt');
  ok(C.isVideoFile('a.MP4'));
  ok(!C.isVideoFile('a.srt'));
});

/* ==================================================================== */
/* Opções                                                               */
/* ==================================================================== */

test('sanitizeOptions aplica padrões', () => {
  const { options, warnings } = C.sanitizeOptions({});
  eq(options.mode, 'encode');
  eq(options.encoder, 'libsvtav1');
  eq(options.preset, 8);
  eq(options.minVmaf, 95);
  eq(options.maxEncodedPercent, 80);
  eq(options.container, 'mkv');
  eq(options.outputSuffix, '_av1');
  eq(options.audio, 'copy');
  eq(options.preserveMetadata, true);
  eq(options.lowPriority, true, 'baixa prioridade deveria vir ligada');
  eq(C.sanitizeOptions({ preserveMetadata: false }).options.preserveMetadata, false);
  eq(C.sanitizeOptions({ lowPriority: false }).options.lowPriority, false);
  eq(warnings.length, 0);
});

test('sanitizeOptions avisa e corrige valores fora da faixa', () => {
  const { options, warnings } = C.sanitizeOptions({
    mode: 'inventado',
    encoder: 'h264_ovo',
    preset: 20,
    minVmaf: 120,
    maxEncodedPercent: 0,
    container: 'avi',
    audio: 'mp3',
  });
  eq(options.mode, 'encode');
  eq(options.encoder, 'libsvtav1');
  eq(options.preset, 13);
  eq(options.minVmaf, 100);
  eq(options.maxEncodedPercent, 1);
  eq(options.container, 'mkv');
  eq(options.audio, 'copy');
  ok(warnings.length >= 5, 'deveria avisar cada ajuste');
});

test('sanitizeOptions limpa sufixo e aceita preset por palavra', () => {
  const { options, warnings } = C.sanitizeOptions({ outputSuffix: 'a/b:c*', preset: 'fast' });
  eq(options.outputSuffix, 'abc');
  eq(options.preset, 'fast');
  ok(warnings.some((w) => w.includes('sufixo')));
});

test('sanitizeOptions normaliza listas e intervalo de CRF', () => {
  const { options, warnings } = C.sanitizeOptions({
    svt: 'film-grain=8, mbr=2000',
    enc: ['x265-params=lossless=1'],
    minCrf: 40,
    maxCrf: 30,
    sampleDuration: '20s',
  });
  eq(options.svt, ['film-grain=8', 'mbr=2000']);
  eq(options.enc, ['x265-params=lossless=1']);
  eq(options.minCrf, null);
  eq(options.maxCrf, null);
  eq(options.sampleDuration, '20s');
  ok(warnings.some((w) => w.includes('CRF')));
});

test('presetLabel descreve a faixa', () => {
  eq(C.presetLabel(1), 'Mais lento · menor tamanho');
  eq(C.presetLabel(7), 'Equilibrado');
  eq(C.presetLabel(13), 'Muito rápido · maior tamanho');
});

/* ==================================================================== */
/* Saída e comandos                                                     */
/* ==================================================================== */

test('outputName e outputPathFor', () => {
  const { options } = C.sanitizeOptions({ outputSuffix: '_av1', container: 'mkv' });
  eq(C.outputName('D:\\v\\filme.mp4', options), 'filme_av1.mkv');
  eq(C.outputPathFor('D:\\v\\filme.mp4', 'D:\\saida', options), 'D:\\saida\\filme_av1.mkv');
  eq(C.outputPathFor('D:\\v\\filme.mp4', 'D:\\saida\\', options), 'D:\\saida\\filme_av1.mkv');
  eq(C.outputPathFor('D:\\v\\filme.mp4', '', options), 'D:\\v\\filme_av1.mkv');
});

test('organizar por CRF põe a pasta CRF_xx no caminho', () => {
  const { options } = C.sanitizeOptions({ organizeByCrf: true });
  eq(C.outputPathFor('D:\\v\\filme.mp4', 'D:\\saida', options, 31.75), 'D:\\saida\\CRF_32\\filme_av1.mkv');
});

test('caminhos funcionam no Linux (separador inferido, não fixo)', () => {
  const { options } = C.sanitizeOptions({});
  eq(C.outputPathFor('/home/x/filme.mp4', '/home/x/saida', options), '/home/x/saida/filme_av1.mkv');
  eq(C.outputPathFor('/home/x/filme.mp4', '', options), '/home/x/filme_av1.mkv');
  eq(C.outputPathFor('/home/x/filme.mp4', '/home/x/saida/', options), '/home/x/saida/filme_av1.mkv');
  eq(C.joinPath('C:\\saida', 'a.mkv'), 'C:\\saida\\a.mkv');
  eq(C.joinPath('/srv/saida/', 'a.mkv'), '/srv/saida/a.mkv');
});

test('buildArgs: encode completo', () => {
  const { options } = C.sanitizeOptions({
    preset: 6,
    minVmaf: 94.5,
    maxEncodedPercent: 75,
    svt: ['film-grain=8', 'mbr=2000'],
    sampleDuration: '20s',
    pixFormat: 'yuv420p10le',
    keyint: '10s',
    downmix: true,
  });
  const args = C.buildArgs({ mode: 'encode', input: 'D:\\a b\\filme.mp4', output: 'D:\\out\\filme_av1.mkv', options });
  eq(args[0], 'auto-encode');
  ok(args.includes('-i'));
  ok(args.includes('--preset') && args.includes('6'));
  ok(args.includes('--min-vmaf') && args.includes('94.5'));
  ok(args.includes('--max-encoded-percent') && args.includes('75'));
  eq(args.filter((a) => a === '--svt').length, 2);
  ok(args.includes('--downmix-to-stereo'));
  ok(args.includes('-o'));
  const display = C.displayCommand(args);
  ok(display.includes('"D:\\a b\\filme.mp4"'), 'caminho com espaço precisa de aspas');
  ok(display.startsWith('ab-av1 auto-encode'));
});

test('buildArgs: analisar não gera arquivo; áudio none vira --video-only', () => {
  const { options } = C.sanitizeOptions({ mode: 'analyze', audio: 'none' });
  const args = C.buildArgs({ mode: 'analyze', input: 'D:\\v\\a.mkv', output: 'ignorado.mkv', options });
  eq(args[0], 'crf-search');
  ok(!args.includes('-o'));
  ok(!args.includes('--acodec'));
  ok(!args.includes('--video-only'), 'analyze não codifica, então não precisa de --video-only');

  const encodeArgs = C.buildArgs({ mode: 'encode', input: 'a.mkv', output: 'b.mkv', options });
  ok(encodeArgs.includes('--video-only'));
});

test('buildArgs: cache desligado e verbosidade', () => {
  const { options } = C.sanitizeOptions({ cache: false, verbose: 2 });
  const args = C.buildArgs({ mode: 'encode', input: 'a.mkv', output: 'b.mkv', options });
  ok(args.includes('--cache') && args.includes('false'));
  eq(args.filter((a) => a === '-v').length, 2);
});

/* ==================================================================== */
/* Metadados do original                                                */
/* ==================================================================== */

test('metadataPlan copia tags, faixas e capítulos do original (MKV)', () => {
  const sourceProbe = {
    format: {
      tags: {
        major_brand: 'qt  ',
        minor_version: '512',
        compatible_brands: 'qt  ',
        creation_time: '2021-03-04T05:06:07Z',
        'com.apple.quicktime.creationdate': '2021-03-04T07:06:07+0100',
        'com.apple.quicktime.model': 'iPhone 12',
        title: 'Meu clipe',
        encoder: 'Lavf58.76.100',
      },
    },
    streams: [
      { codec_type: 'video', tags: { creation_time: '2021-03-04T05:06:07Z', handler_name: 'Core Media Video', vendor_id: 'appl', encoder: 'H.264', DURATION: '00:00:02.000000000' } },
      { codec_type: 'audio', tags: { handler_name: 'Core Media Audio', DURATION: '00:00:02.000000000', BPS: '128000' } },
    ],
    chapters: [{}, {}],
  };
  const targetProbe = { streams: [{ index: 0, codec_type: 'video' }, { index: 1, codec_type: 'audio' }] };
  const plan = C.metadataPlan(sourceProbe, targetProbe, { container: '.mkv' });
  ok(plan, 'deveria planejar');
  eq(plan.tags, 4);
  eq(plan.chapters, 2);
  eq(plan.streamTagCount, 4);
  eq(plan.globalTags.encoder, undefined);
  eq(plan.globalTags.creation_time, '2021-03-04T05:06:07Z');
  eq(plan.removedTags.slice().sort(), ['compatible_brands', 'encoder', 'major_brand', 'minor_version']);
  eq(plan.args.slice(0, 4), ['-map_metadata', '1', '-map_chapters', '1']);
  ok(plan.args.includes('major_brand=') && plan.args.includes('encoder='));
  ok(plan.args.includes('-metadata:s:0') && plan.args.includes('handler_name=Core Media Video'));
  ok(plan.args.includes('handler_name=Core Media Audio'));
  ok(!plan.args.some((a) => /^(DURATION|BPS|ENCODER)=/.test(a)), 'estatísticas e encoder antigo não entram');
  ok(!plan.args.includes('-movflags'), 'MKV não leva movflags');
});

test('metadataPlan: MP4/MOV usa use_metadata_tags e casa faixas por tipo e ordinal', () => {
  const sourceProbe = {
    format: { tags: { creation_time: '2020-01-02T03:04:05Z', 'com.apple.quicktime.make': 'Apple' } },
    streams: [
      { codec_type: 'audio', tags: { handler_name: 'Core Media Audio' } },
      { codec_type: 'video', tags: { handler_name: 'Core Media Video', ENCODER: 'libx264' } },
    ],
  };
  // Resultado fora de ordem (legenda, vídeo) e sem áudio: áudio 0 não tem par; vídeo 0 → índice 1.
  const targetProbe = { streams: [{ index: 0, codec_type: 'subtitle' }, { index: 1, codec_type: 'video' }] };
  const plan = C.metadataPlan(sourceProbe, targetProbe, { container: '.MP4' });
  ok(plan.args.includes('-movflags') && plan.args.includes('+use_metadata_tags'));
  ok(plan.args.includes('-metadata:s:1') && plan.args.includes('handler_name=Core Media Video'));
  ok(!plan.args.includes('-metadata:s:0'), 'faixa sem par no original não recebe tags');
  ok(!plan.args.some((a) => a === 'ENCODER=libx264'));
  eq(plan.streamTagCount, 1);
});

test('metadataPlan sem nada para copiar devolve null; describeMetadata resume', () => {
  const bare = {
    format: { tags: { ENCODER: 'Lavf61', MAJOR_BRAND: 'isom' } },
    streams: [{ codec_type: 'video', tags: { ENCODER: 'libsvtav1', DURATION: '00:00:01', NUMBER_OF_FRAMES: '30', _STATISTICS_WRITING_APP: 'mkvmerge' } }],
  };
  eq(C.metadataPlan(bare, { streams: [{ index: 0, codec_type: 'video' }] }, { container: '.mkv' }), null);
  eq(C.metadataPlan({}, { streams: [] }), null);
  eq(C.describeMetadata({ tags: 4, streamTags: 4, chapters: 2, timestamps: true }), '4 tag(s), 4 tag(s) de faixa, 2 capítulo(s), datas do arquivo');
  eq(C.describeMetadata({}), '');
});

/* ==================================================================== */
/* Leitura da saída                                                     */
/* ==================================================================== */

test('parseLine: início de amostra não é início de encode', () => {
  const start = C.parseLine('[2026-08-09T23:07:48Z INFO  ab_av1::command::sample_encode] encoding sample 1/11 crf 37.5');
  eq(start.type, 'sample-start');
  eq(start.index, 1);
  eq(start.total, 11);
  eq(start.crf, 37.5);
  const encode = C.parseLine('[2026-10-25T19:27:34Z INFO  ab_av1::command::encode] encoding out1.mkv');
  eq(encode.type, 'encode-start');
  eq(encode.output, 'out1.mkv');
});

test('parseLine: resultado de amostra com e sem cache', () => {
  const cached = C.parseLine('[2026-10-16T23:48:45Z INFO  ab_av1::command::sample_encode] sample 1/14 crf 37.5 VMAF 95.62 (112%) (cache)');
  eq(cached.type, 'sample-result');
  eq(cached.vmaf, 95.62);
  eq(cached.percent, 112);
  eq(cached.cached, true);

  const plain = C.parseLine('sample 3/11 crf 31.75 VMAF 94.03 (43%)');
  eq(plain.percent, 43);
  eq(plain.cached, false);
});

test('parseLine: previsão final com GiB e tempo', () => {
  const event = C.parseLine('crf 31.75 VMAF 95.15 predicted video stream size 1.19 GiB (45%) taking 87 minutes');
  eq(event.type, 'crf-result');
  eq(event.crf, 31.75);
  eq(event.vmaf, 95.15);
  eq(event.percent, 45);
  eq(event.predictedSeconds, 87 * 60);
  eq(event.predictedBytes, Math.round(1.19 * 1024 ** 3));
});

test('parseLine: sucesso, falha de busca e progresso', () => {
  eq(C.parseLine('[2026-08-09T23:22:02Z INFO  ab_av1::command::crf_search] crf 31.75 successful').type, 'crf-search-result');
  const failed = C.parseLine('[2026-10-16T23:49:42Z ERROR ab_av1] Error: Failed to find a suitable crf');
  eq(failed.type, 'no-crf');
  const progress = C.parseLine('[2026-08-09T23:09:39Z INFO  ab_av1::command::sample_encode] 93%, 28 fps, eta 1 second');
  eq(progress.type, 'sample-progress');
  eq(progress.percent, 93);
  eq(progress.etaSeconds, 1);
});

test('parseLine: ffmpeg, Encoded e linha desconhecida', () => {
  const ffmpeg = C.parseLine('frame=  120 fps= 45 q=30.0 size=  512kB time=00:00:05.00 bitrate=838.9kbits/s speed=1.88x');
  eq(ffmpeg.type, 'ffmpeg');
  eq(ffmpeg.seconds, 5);
  eq(ffmpeg.fps, 45);
  const encoded = C.parseLine('Encoded 502.78 KiB (45%)');
  eq(encoded.type, 'encoded');
  eq(encoded.bytes, Math.round(502.78 * 1024));
  const unknown = C.parseLine('[qualquer] mensagem qualquer');
  eq(unknown.type, 'log');
});

test('fixture: crf-search bem-sucedido', () => {
  const { state } = parseFixture('crf-search-success.log');
  eq(state.crf, 31.75);
  near(state.vmaf, 95.15);
  eq(state.predictedPercent, 45);
  eq(state.predictedSeconds, 87 * 60);
  eq(state.attempts.length, 2);
  eq(state.error, null);
});

test('fixture: crf-search sem CRF viável', () => {
  const { state } = parseFixture('crf-search-fail.log');
  ok(state.error && state.error.includes('CRF'));
  eq(state.crf, 34.25);
  const finished = C.finishFile(state, { exitCode: 1, mode: 'analyze' });
  eq(finished.status, 'failed');
  ok(finished.suggestion.includes('Tamanho máximo'));
});

test('fixture: auto-encode com progresso e tamanho final', () => {
  const { state } = parseFixture('auto-encode.log');
  eq(state.crf, 18);
  eq(state.encodePercent, 45);
  eq(state.outputBytes, Math.round(502.78 * 1024));
  eq(state.phase, 'encoding');
  near(state.progress, 100);
});

/* ==================================================================== */
/* Reducer e conclusão                                                  */
/* ==================================================================== */

test('reduceEvent mantém progresso monotônico e tentativas ordenadas', () => {
  const state = C.createFileState({ path: 'D:\\v\\a.mkv' });
  C.reduceEvent(state, { type: 'sample-start', index: 1, total: 2, crf: 30 });
  const first = state.progress;
  C.reduceEvent(state, { type: 'sample-result', index: 1, total: 2, crf: 35, vmaf: 94, percent: 60 });
  C.reduceEvent(state, { type: 'sample-result', index: 2, total: 2, crf: 30, vmaf: 96, percent: 45 });
  C.reduceEvent(state, { type: 'sample-result', index: 2, total: 2, crf: 32, vmaf: 95, percent: 52 });
  ok(state.progress >= first);
  eq(state.attempts.map((a) => a.crf), [30, 32, 35]);
  eq(state.attempts.find((a) => a.crf === 35).vmaf, 94);
});

test('finishFile: sucesso, falha, cancelado e interrompido', () => {
  const done = C.finishFile(C.createFileState({ path: 'a.mkv' }), { exitCode: 0, mode: 'encode', outputBytes: 1000, at: new Date().toISOString() });
  eq(done.status, 'done');
  eq(done.progress, 100);
  eq(done.outputBytes, 1000);

  const failed = C.finishFile(C.createFileState({ path: 'b.mkv' }), { exitCode: 1, error: 'boom', at: new Date().toISOString() });
  eq(failed.status, 'failed');
  eq(failed.error, 'boom');

  const cancelled = C.finishFile(C.createFileState({ path: 'c.mkv' }), { exitCode: 1, cancelled: true });
  eq(cancelled.status, 'cancelled');

  const interrupted = C.finishFile(C.createFileState({ path: 'd.mkv' }), { exitCode: 1, interrupted: true });
  eq(interrupted.status, 'interrupted');
});

test('suggestionFor aponta a causa real da falha', () => {
  const state = C.createFileState({ path: 'x' });
  state.status = 'failed';
  state.error = 'Failed to find a suitable crf';
  ok(C.suggestionFor(state).includes('VMAF'));
  state.error = 'No such file or directory';
  ok(C.suggestionFor(state).includes('não encontrado'));
});

test('suggestionForOptions mantém limites válidos', () => {
  const { options } = C.sanitizeOptions({ minVmaf: 95, maxEncodedPercent: 80 });
  const relaxed = C.suggestionForOptions(options).relaxed;
  eq(relaxed.minVmaf, 93);
  eq(relaxed.maxEncodedPercent, 120);
  eq(relaxed.outputSuffix, options.outputSuffix);
});

/* ==================================================================== */
/* Planejamento                                                         */
/* ==================================================================== */

test('planBatch pula existente, marca vazio e não repete caminho', () => {
  const { options } = C.sanitizeOptions({});
  const rows = C.planBatch({
    files: [
      { path: 'D:\\v\\a.mkv', size: 100, name: 'a.mkv' },
      { path: 'D:\\V\\A.MKV', size: 100, name: 'a.mkv' },
      { path: 'D:\\v\\b.mkv', size: 0, name: 'b.mkv' },
      { path: 'D:\\v\\c.mkv', size: 200, name: 'c.mkv' },
    ],
    outputDir: 'D:\\out',
    options,
    isExisting: (path) => path.endsWith('a_av1.mkv'),
  });
  eq(rows.length, 3);
  eq(rows[0].action, 'skip');
  eq(rows[0].outputPath, 'D:\\out\\a_av1.mkv');
  eq(rows[1].action, 'invalid');
  eq(rows[2].action, 'encode');
});

test('planBatch no modo analisar nunca pula', () => {
  const { options } = C.sanitizeOptions({ mode: 'analyze' });
  const rows = C.planBatch({ files: [{ path: 'D:\\v\\a.mkv', size: 10 }], options, isExisting: () => true });
  eq(rows[0].action, 'analyze');
});

/* ==================================================================== */
/* Progresso, economia e relatório                                      */
/* ==================================================================== */

test('overallProgress pondera por tamanho', () => {
  const rows = [
    { size: 900, status: 'done', progress: 100 },
    { size: 100, status: 'pending', progress: 0 },
  ];
  near(C.overallProgress(rows), 90, 0.001);
  eq(C.overallProgress([]), 0);
});

test('estimateJob usa a previsão do ab-av1', () => {
  const eta = C.estimateJob({
    rows: [
      { size: 1000, status: 'done', elapsedSeconds: 60, progress: 100 },
      { size: 1000, status: 'encoding', progress: 50, predictedSeconds: 600 },
    ],
    elapsedSeconds: 60,
  });
  near(eta.remainingSeconds, 300, 1);
  eq(eta.source, 'previsão do ab-av1');
  ok(eta.totalSeconds >= 360);
});

test('aggregate calcula economia, médias e contagens', () => {
  const rows = [
    { status: 'done', size: 1000, outputBytes: 400, vmaf: 95, crf: 30, elapsedSeconds: 10 },
    { status: 'done', size: 2000, outputBytes: 1200, vmaf: 97, crf: 32, elapsedSeconds: 20 },
    { status: 'skipped', size: 500 },
    { status: 'failed', size: 700 },
    { status: 'pending', size: 100 },
  ];
  const stats = C.aggregate(rows);
  eq(stats.files, 5);
  eq(stats.done, 2);
  eq(stats.skipped, 1);
  eq(stats.failed, 1);
  eq(stats.pending, 1);
  eq(stats.inputBytes, 3000);
  eq(stats.outputBytes, 1600);
  eq(stats.savedBytes, 1400);
  near(stats.savedPercent, 46.6667, 0.01);
  eq(stats.avgVmaf, 96);
  eq(stats.avgCrf, 31);
  eq(stats.elapsedSeconds, 30);
});

test('csvEscape só abriga o necessário para separador ";"', () => {
  eq(C.csvEscape('simples'), 'simples');
  eq(C.csvEscape('com; ponto e vírgula'), '"com; ponto e vírgula"');
  eq(C.csvEscape('aspas "aqui"'), '"aspas ""aqui"""');
  eq(C.csvEscape('32,5'), '32,5');
  eq(C.csvEscape(null), '');
});

test('toCsv gera cabeçalho e uma linha por arquivo', () => {
  const rows = [
    C.createFileState({ path: 'D:\\v\\A.mkv', size: 1000, outputBytes: 400, duration: 10 }),
    C.createFileState({ path: 'D:\\v\\B.mkv', size: 2000 }),
  ];
  rows[0].status = 'done';
  rows[0].crf = 30;
  rows[0].vmaf = 95.5;
  rows[1].status = 'failed';
  rows[1].error = 'falhou; de propósito';
  const csv = C.toCsv(C.reportRows(rows));
  const lines = csv.split('\r\n');
  eq(lines.length, 3);
  ok(lines[0].startsWith('Arquivo;Status;CRF;VMAF'));
  ok(lines[1].includes('A.mkv;Concluído;30,00;95,50'));
  ok(lines[2].includes('"falhou; de propósito"'));
});

test('toReport devolve estatísticas e tentativas', () => {
  const row = C.createFileState({ path: 'D:\\v\\A.mkv', size: 1000 });
  row.status = 'done';
  row.crf = 30;
  row.vmaf = 95;
  row.outputBytes = 400;
  row.attempts = [{ crf: 30, vmaf: 95, percent: 40, bytes: 400, cached: false }];
  const report = C.toReport([row]);
  eq(report.rows.length, 1);
  eq(report.rows[0].savedPercent, 60);
  eq(report.rows[0].attempts.length, 1);
  eq(report.stats.done, 1);
});

/* ==================================================================== */
/* Constantes                                                           */
/* ==================================================================== */

test('constantes coerentes', () => {
  ok(C.VIDEO_EXTENSIONS.includes('.mkv'));
  ok(C.ENCODERS.length >= 5);
  eq(C.MODES.length, 2);
  eq(C.STATUS.done, 'Concluído');
  ok(C.VERSION.match(/^\d+\.\d+\.\d+$/));
});

/* ==================================================================== */

console.log(`\n${passed} teste(s) passaram, ${failures.length} falharam.`);
if (failures.length) {
  process.exitCode = 1;
  for (const failure of failures) console.error(`\n--- ${failure.name}\n${failure.err.stack}`);
}

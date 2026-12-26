#!/usr/bin/env node
/**
 * Codificador AV1 — linha de comando
 *
 * Usa exatamente o mesmo núcleo do painel (lib/av1-core.js): mesmos argumentos
 * do ab-av1, mesmo planejamento, mesmo relatório. Serve para agendar, rodar em
 * servidor ou automatizar sem a interface.
 *
 * Exemplos:
 *   node cli/av1-batch.mjs "D:\Videos" --output "D:\Videos\AV1"
 *   node cli/av1-batch.mjs filme.mkv --mode analyze
 *   node cli/av1-batch.mjs "D:\Videos" -o out --dry-run
 *   node cli/av1-batch.mjs "D:\Videos" -o out --csv relatorio.csv --json
 */
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { platform } from 'node:os';
import { preserveMetadata } from '../runner/metadata.mjs';

const require = createRequire(import.meta.url);
const C = require('../lib/av1-core.js');

const ROOT = resolve(import.meta.dirname, '..');

/* --------------------------------------------------------------- argumentos */

function parseArgs(argv) {
  const args = {
    files: [],
    options: {},
    output: '',
    dryRun: false,
    json: false,
    csv: '',
    abAv1: process.env.AB_AV1_PATH || '',
    maxFiles: 0,
    quiet: false,
    help: false,
  };
  const value = (index) => {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) return null;
    return next;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--help': case '-h': args.help = true; break;
      case '--output': case '-o': args.output = value(i) || ''; i++; break;
      case '--mode': args.options.mode = value(i); i++; break;
      case '--encoder': args.options.encoder = value(i); i++; break;
      case '--preset': args.options.preset = value(i); i++; break;
      case '--min-vmaf': args.options.minVmaf = value(i); i++; break;
      case '--max-encoded-percent': args.options.maxEncodedPercent = value(i); i++; break;
      case '--min-crf': args.options.minCrf = value(i); i++; break;
      case '--max-crf': args.options.maxCrf = value(i); i++; break;
      case '--samples': args.options.samples = value(i); i++; break;
      case '--sample-duration': args.options.sampleDuration = value(i); i++; break;
      case '--pix-format': args.options.pixFormat = value(i); i++; break;
      case '--keyint': args.options.keyint = value(i); i++; break;
      case '--svt': (args.options.svt ||= []).push(value(i)); i++; break;
      case '--enc': (args.options.enc ||= []).push(value(i)); i++; break;
      case '--vfilter': args.options.vfilter = value(i); i++; break;
      case '--suffix': args.options.outputSuffix = value(i); i++; break;
      case '--container': args.options.container = value(i); i++; break;
      case '--audio': args.options.audio = value(i); i++; break;
      case '--downmix': args.options.downmix = true; break;
      case '--video-only': args.options.videoOnly = true; break;
      case '--overwrite': args.options.overwrite = true; break;
      case '--organize-by-crf': args.options.organizeByCrf = true; break;
      case '--no-metadata': args.options.preserveMetadata = false; break;
      case '--thorough': args.options.thorough = true; break;
      case '--no-cache': args.options.cache = false; break;
      case '--no-skip-existing': args.options.skipExisting = false; break;
      case '--no-recursive': args.options.recursive = false; break;
      case '--dry-run': case '--plan': args.dryRun = true; break;
      case '--json': args.json = true; break;
      case '--csv': args.csv = value(i) || 'relatorio-av1.csv'; i++; break;
      case '--ab-av1': args.abAv1 = value(i) || ''; i++; break;
      case '--max-files': args.maxFiles = Number(value(i)) || 0; i++; break;
      case '--quiet': args.quiet = true; break;
      default:
        if (arg.startsWith('-')) {
          console.error(`Opção desconhecida: ${arg}`);
          process.exitCode = 2;
        } else {
          args.files.push(arg);
        }
    }
  }
  return args;
}

function help() {
  console.log(`
Codificador AV1 — lote com ab-av1

Uso:
  node cli/av1-batch.mjs <pastas ou arquivos...> [opções]

Entrada/saída:
  -o, --output <pasta>          pasta de saída (vazio = ao lado do original)
      --suffix <texto>          sufixo do nome (padrão _av1)
      --container <mkv|mp4|webm>
      --no-recursive            não entra em subpastas
      --no-skip-existing        reprocessa mesmo se a saída já existir
      --overwrite               apaga a saída antes de codificar
      --no-metadata             não copia metadados/datas do original para a saída
      --organize-by-crf         move o resultado para CRF_xx/ (no modo analyze,
                                move o ORIGINAL — cuidado)

Qualidade:
      --mode encode|analyze     codificar (padrão) ou apenas descobrir o CRF
      --encoder <id>            libsvtav1 (padrão), libaom-av1, av1_nvenc...
      --preset <0-13>           maior = mais rápido (padrão 8)
      --min-vmaf <n>            VMAF mínimo desejado (padrão 95)
      --max-encoded-percent <n> tamanho máximo em % do original (padrão 80)
      --min-crf / --max-crf     limitam a busca de CRF
      --samples <n>             nº de amostras analisadas
      --sample-duration <20s>   duração de cada amostra
      --pix-format <fmt>        yuv420p, yuv420p10le, yuv422p10le, yuv444p10le
      --keyint <n|10s>          intervalo de keyframes
      --svt <arg>               repetível: --svt film-grain=8
      --enc <arg>               repetível: argumentos extras do encoder
      --vfilter <filtro>        ex.: "scale=1280:-1,fps=24"
      --audio <copy|libopus|aac|none>
      --downmix / --video-only  ajustes de áudio/faixas
      --thorough                busca de CRF mais minuciosa
      --no-cache                ignora o cache de amostras

Execução:
      --dry-run                 só mostra os comandos, não executa
      --csv <arquivo>           grava o relatório CSV
      --json                    imprime o resultado em JSON
      --ab-av1 <caminho>        executável do ab-av1 (ou AB_AV1_PATH)
      --max-files <n>           limita a quantidade de arquivos
      --quiet                   menos saída
  -h, --help                    esta ajuda

Saída por arquivo: "+" concluído, "-" pulado, "!" falha.
`);
}

/* ------------------------------------------------------------------ disco */

function collectFiles(inputs, recursive, maxFiles) {
  const files = [];
  for (const input of inputs) {
    const full = resolve(input);
    let info;
    try { info = statSync(full); } catch {
      console.error(`! não encontrado: ${input}`);
      continue;
    }
    if (info.isFile()) {
      if (C.isVideoFile(full)) files.push({ path: full, size: info.size, name: C.basename(full) });
      continue;
    }
    const walk = (dir) => {
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        const child = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (recursive) walk(child);
          continue;
        }
        if (!C.isVideoFile(entry.name)) continue;
        const childInfo = statSync(child);
        files.push({
          path: child,
          size: childInfo.size,
          name: entry.name,
          rel: child.slice(full.length).replace(/^[\\/]/, ''),
        });
        if (maxFiles && files.length >= maxFiles) return;
      }
    };
    walk(full);
    if (maxFiles && files.length >= maxFiles) break;
  }
  return maxFiles ? files.slice(0, maxFiles) : files;
}

function resolveEncoder(explicit) {
  if (explicit) return explicit;
  const name = platform() === 'win32' ? 'ab-av1.exe' : 'ab-av1';
  const local = join(ROOT, 'bin', name);
  if (existsSync(local)) return local;
  return name;
}

function runCommand(bin, args) {
  return new Promise((resolvePromise) => {
    const child = spawn(bin, args, { windowsHide: true });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { out += chunk.toString('utf8'); });
    child.on('error', (err) => resolvePromise({ ok: false, code: null, out: err.message }));
    child.on('close', (code) => resolvePromise({ ok: code === 0, code, out }));
  });
}

function statSize(path) {
  try { return statSync(path).size; } catch { return null; }
}

/* --------------------------------------------------------------- execução */

async function runFile(bin, row, options, state) {
  const mode = options.mode;
  const args = C.buildArgs({ mode, input: row.path, output: mode === 'analyze' ? null : row.outputPath, options });
  const startedAt = Date.now();
  row.startedAt = new Date(startedAt).toISOString();
  row.status = 'analyzing';

  if (!state.quiet) {
    process.stderr.write(`\n▶ ${row.rel || row.name}\n  ${C.displayCommand(args, 'ab-av1')}\n`);
  }

  if (mode !== 'analyze' && row.outputPath) {
    try { mkdirSync(C.dirname(row.outputPath), { recursive: true }); } catch { /* o ab-av1 devolve o erro real */ }
    if (options.overwrite && existsSync(row.outputPath)) {
      try { unlinkSync(row.outputPath); } catch { /* segue */ }
    }
  }

  const result = await new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolvePromise({ code: null, error: err.message });
      return;
    }
    state.child = child;
    let buffer = '';
    let lastRender = 0;
    let errorLine = null;

    const handle = (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r\n|\r|\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = C.parseLine(line);
        C.reduceEvent(row, event);

        if (event.type === 'error') errorLine = event.text;
        if (state.quiet) continue;

        if (event.type === 'sample-result') {
          const ok = event.vmaf !== null && event.vmaf >= options.minVmaf ? '✓' : ' ';
          process.stderr.write(`\r  ${ok} amostra ${event.index}/${event.total} · CRF ${event.crf} · VMAF ${event.vmaf}\n`);
        } else if (event.type === 'crf-result' && event.percent !== null) {
          process.stderr.write(`  → CRF ${event.crf} · VMAF ${event.vmaf} · ${event.percent}% do original\n`);
        } else if (event.type === 'encode-start') {
          process.stderr.write(`  ⚙ codificando…\n`);
        } else if (event.type === 'encoded') {
          process.stderr.write(`  embalado: ${C.formatBytes(event.bytes)} (${event.percent}%)\n`);
        } else if (event.type === 'error') {
          process.stderr.write(`  ! ${event.text}\n`);
        }

        // Barra curta de tempo decorrido no encode (o ab-av1 não imprime %).
        if (!state.quiet && event.type === 'ffmpeg' && Date.now() - lastRender > 2000) {
          lastRender = Date.now();
          process.stderr.write(`\r  ${C.formatDuration((Date.now() - startedAt) / 1000)} decorridos…`);
        }
      }
    };

    child.stdout.on('data', handle);
    child.stderr.on('data', handle);
    child.on('error', (err) => resolvePromise({ code: null, error: err.message }));
    child.on('close', (code) => {
      state.child = null;
      resolvePromise({ code, error: errorLine });
    });
  });

  // Metadados do original no arquivo gerado (tags, capítulos e datas).
  if (result.code === 0 && mode !== 'analyze' && row.outputPath && options.preserveMetadata !== false) {
    const metadata = await preserveMetadata({ source: row.path, target: row.outputPath });
    if (!state.quiet) {
      if (metadata.ok) {
        const applied = C.describeMetadata(metadata);
        process.stderr.write(`  🏷 metadados do original aplicados${applied ? ` (${applied})` : ''}\n`);
      } else {
        process.stderr.write(`  ⚠ metadados do original não aplicados: ${metadata.error}\n`);
      }
      if (metadata.warning) process.stderr.write(`  ⚠ ${metadata.warning}\n`);
    }
  }

  const outputBytes = result.code === 0 && mode !== 'analyze' ? statSize(row.outputPath) : null;
  C.finishFile(row, {
    exitCode: result.code,
    mode,
    outputBytes,
    error: result.error,
    cancelled: state.cancelled,
  });

  if (!state.quiet) {
    if (row.status === 'done') {
      const bits = [];
      if (row.crf !== null) bits.push(`CRF ${C.formatNumber(row.crf, 2)}`);
      if (row.vmaf !== null) bits.push(`VMAF ${C.formatNumber(row.vmaf, 2)}`);
      if (row.predictedPercent !== null) bits.push(`previsto ${C.formatPercent(row.predictedPercent)}`);
      if (outputBytes) bits.push(`saída ${C.formatBytes(outputBytes)}`);
      process.stderr.write(`+ ${row.name}${bits.length ? ` — ${bits.join(' · ')}` : ''}\n`);
    } else {
      process.stderr.write(`! ${row.name}: ${row.error || `código ${result.code}`}${row.suggestion ? `\n    → ${row.suggestion}` : ''}\n`);
    }
  }
  return row;
}

function printSummary(rows) {
  const stats = C.aggregate(rows);
  console.log('');
  console.log(`Concluídos: ${stats.done}   Falhas: ${stats.failed}   Pulados: ${stats.skipped}`);
  if (stats.done) {
    console.log(`Entrada: ${C.formatBytes(stats.inputBytes)}   Saída: ${C.formatBytes(stats.outputBytes)}`);
    if (stats.savedPercent !== null) {
      console.log(`Economia: ${C.formatPercent(stats.savedPercent)} (${C.formatBytes(stats.savedBytes)})`);
    }
    if (stats.avgVmaf !== null) console.log(`VMAF médio: ${C.formatNumber(stats.avgVmaf, 2)}   CRF médio: ${C.formatNumber(stats.avgCrf, 2)}`);
    console.log(`Tempo: ${C.formatDuration(stats.elapsedSeconds)}`);
  }
}

/* ------------------------------------------------------------------- main */

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { help(); return; }

  if (!args.files.length) {
    help();
    process.exitCode = 2;
    return;
  }

  const { options, warnings } = C.sanitizeOptions(args.options);
  if (warnings.length) {
    for (const warning of warnings) console.error(`aviso: ${warning}`);
  }

  const files = collectFiles(args.files, options.recursive, args.maxFiles);
  if (!files.length) {
    console.error('Nenhum vídeo encontrado.');
    process.exitCode = 1;
    return;
  }

  const outputDir = args.output ? resolve(args.output) : '';
  const plan = C.planBatch({
    files,
    outputDir,
    options,
    isExisting: (path) => {
      const size = statSize(path);
      return Boolean(size && size > 0);
    },
  });

  if (args.dryRun) {
    console.log(`Modo seco: ${plan.length} arquivo(s), ${options.mode === 'analyze' ? 'análise' : 'codificação'}.\n`);
    for (const row of plan) {
      const argsLine = C.buildArgs({
        mode: options.mode,
        input: row.path,
        output: options.mode === 'analyze' ? null : row.outputPath,
        options,
      });
      console.log(`${row.action === 'skip' ? '=' : row.action === 'invalid' ? '!' : '+'} ${row.rel || row.name}`);
      console.log(`  ${C.displayCommand(argsLine, 'ab-av1')}`);
    }
    return;
  }

  const bin = resolveEncoder(args.abAv1);
  const version = await runCommand(bin, ['--version']);
  if (!version.ok) {
    console.error(`ab-av1 não executou (${bin}).\nInstale com "cargo install ab-av1" ou use --ab-av1 / AB_AV1_PATH.`);
    process.exitCode = 1;
    return;
  }
  const versionMatch = version.out.match(/ab-av1\s+([\d.]+)/i);
  // Com --json, stdout fica só com o JSON (automação); o resto vai por stderr.
  const human = !args.quiet && !args.json;
  if (human) console.log(`ab-av1 ${versionMatch ? versionMatch[1] : '?'} · ${plan.length} arquivo(s)\n`);

  const state = { child: null, cancelled: false, quiet: args.quiet };
  const rows = [];

  const onInterrupt = () => {
    state.cancelled = true;
    const child = state.child;
    if (child?.pid) {
      if (process.platform === 'win32') {
        // O ab-av1 abre o ffmpeg como filho: matar só o pai deixa o encode vivo.
        try { spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' }); } catch { /* segue */ }
      }
      try { child.kill('SIGTERM'); } catch { /* já morreu */ }
    }
    console.error('\nInterrompido pelo usuário.');
    process.exitCode = 130;
  };
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onInterrupt);

  for (const row of plan) {
    if (state.cancelled) break;
    const fileRow = C.createFileState(row);
    fileRow.outputPath = options.mode === 'analyze' ? null : row.outputPath;

    if (row.action === 'skip') {
      fileRow.status = 'skipped';
      rows.push(fileRow);
      if (!args.quiet) console.log(`= ${row.rel || row.name} — saída já existe`);
      continue;
    }
    if (row.action === 'invalid') {
      fileRow.status = 'failed';
      fileRow.error = 'Arquivo vazio (0 byte).';
      rows.push(fileRow);
      if (!args.quiet) console.log(`! ${row.rel || row.name} — arquivo vazio`);
      continue;
    }
    rows.push(await runFile(bin, fileRow, options, state));
  }

  if (state.cancelled) process.exitCode = 130;

  const report = C.toReport(rows);
  if (args.csv) {
    writeFileSync(resolve(args.csv), `\uFEFF${C.toCsv(C.reportRows(rows))}`, 'utf8');
    if (human) console.log(`\nRelatório CSV: ${resolve(args.csv)}`);
  }
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printSummary(rows);
  }

  if (rows.some((row) => row.status === 'failed')) process.exitCode = 1;
}

main().catch((err) => {
  console.error(`Erro inesperado: ${err.stack || err.message}`);
  process.exitCode = 1;
});

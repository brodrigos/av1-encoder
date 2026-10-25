/**
 * Verifica que todos os arquivos de texto deste projeto são UTF-8 válido,
 * sem caracteres de substituição nem sinais de dupla codificação.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const EXT = new Set(['.js', '.mjs', '.css', '.json', '.md', '.html', '.cmd', '.yml']);
const SKIP = new Set(['node_modules', '.git', '.data']);
const SELF = 'check-encoding.mjs';

const DOUBLE_ENCODED = /Ã[\u0080-\u00BF]|â€|Ã¢/;
let checked = 0;
let problems = 0;

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (SKIP.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) { walk(full); continue; }
    if (!EXT.has(extname(full).toLowerCase()) || entry === SELF) continue;

    checked++;
    const buffer = readFileSync(full);
    const text = buffer.toString('utf8');
    const issues = [];
    if (text.includes('\uFFFD')) issues.push('caractere de substituição (U+FFFD)');
    if (DOUBLE_ENCODED.test(text)) issues.push('indício de dupla codificação');
    if (!Buffer.from(text, 'utf8').equals(buffer)) issues.push('bytes não são UTF-8 válido');
    if (buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF) issues.push('BOM inesperado');

    if (issues.length) {
      problems++;
      console.log(`FALHA ${relative(ROOT, full)}: ${issues.join(', ')}`);
    }
  }
}

walk(ROOT);
console.log(`${checked} arquivo(s) verificado(s), ${problems} com problema.`);
if (problems) process.exitCode = 1;

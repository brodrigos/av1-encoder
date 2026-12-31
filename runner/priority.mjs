/**
 * Codificador AV1 — prioridade baixa dos processos de codificação.
 *
 * No Linux, roda ab-av1/ffmpeg com `ionice -c 3` (disco só com sobra) e
 * `nice -n 19` (CPU só com sobra). Os filhos (ffmpeg do ab-av1) herdam as
 * duas prioridades, então um jogo ou o uso normal do PC passa na frente.
 * Com o PC parado, o encode usa a máquina inteira. Sem nice/ionice no
 * sistema, roda normal; fora do Linux não muda nada.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const HOST_TOOL_DIRS = ['/usr/bin', '/bin', '/usr/local/bin'];

function findHostTool(name) {
  for (const dir of HOST_TOOL_DIRS) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function lowPriorityCommand(bin, args, { platform = process.platform, find = findHostTool } = {}) {
  if (platform !== 'linux') return { cmd: bin, args };
  const nice = find('nice');
  const ionice = find('ionice');
  if (!nice && !ionice) return { cmd: bin, args };
  let cmd = bin;
  let out = [...args];
  if (nice) {
    out = ['-n', '19', cmd, ...out];
    cmd = nice;
  }
  if (ionice) {
    out = ['-c', '3', cmd, ...out];
    cmd = ionice;
  }
  return { cmd, args: out };
}

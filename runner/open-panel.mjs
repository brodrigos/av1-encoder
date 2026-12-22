/**
 * Codificador AV1 — abrir o painel numa janela de app.
 *
 * Chrome, Chromium, Edge e Brave têm o modo `--app`: abrem a página numa janela
 * própria, sem abas nem barra de endereço, com perfil separado para não mexer
 * no navegador do dia a dia. Sem nenhum deles, cai no navegador padrão do
 * sistema (xdg-open / open / start).
 *
 * AV1_BROWSER=/caminho/ou-nome força qual navegador usar.
 */
import { existsSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';

// Ordem de preferência: o primeiro que existir vence.
const LINUX_NAMES = [
  'google-chrome-stable', 'google-chrome', 'chromium',
  'chromium-browser', 'microsoft-edge-stable', 'brave-browser',
];
const WIN_PARTS = [
  ['Google', 'Chrome', 'Application', 'chrome.exe'],
  ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
  ['BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'],
];

function findInPath(names, env, exists) {
  const pathVar = env.PATH || env.Path || '';
  for (const name of names) {
    for (const dir of pathVar.split(delimiter)) {
      if (dir && exists(join(dir, name))) return join(dir, name);
    }
  }
  return null;
}

/** Caminho do navegador Chromium a usar, ou null se não houver nenhum. */
function findBrowser({ platform, env, exists }) {
  const custom = String(env.AV1_BROWSER || '').trim();
  if (custom) return exists(custom) ? custom : findInPath([custom], env, exists);
  if (platform === 'linux') return findInPath(LINUX_NAMES, env, exists);
  if (platform === 'win32') {
    const roots = [env.LOCALAPPDATA, env.PROGRAMFILES, env['PROGRAMFILES(X86)']].filter(Boolean);
    for (const root of roots) {
      for (const parts of WIN_PARTS) {
        const candidate = join(root, ...parts);
        if (exists(candidate)) return candidate;
      }
    }
  }
  return null;
}

/**
 * Monta o comando para abrir o painel na `url`.
 * Devolve `{ cmd, args, appWindow }`; `appWindow` é true quando abre na janela
 * própria do Chromium (`--app`).
 */
export function panelLaunch(url, { platform = process.platform, env = process.env, exists = existsSync } = {}) {
  const browser = findBrowser({ platform, env, exists });
  if (!browser) {
    if (platform === 'win32') return { cmd: 'cmd', args: ['/c', 'start', '', url], appWindow: false };
    if (platform === 'darwin') return { cmd: 'open', args: [url], appWindow: false };
    return { cmd: 'xdg-open', args: [url], appWindow: false };
  }

  // Perfil próprio dentro do diretório de dados do app.
  const profileDir = platform === 'win32'
    ? join(env.LOCALAPPDATA || env.USERPROFILE || '.', 'av1-encoder', 'app-window')
    : resolve(env.AV1_DATA_DIR || join(env.XDG_DATA_HOME || join(env.HOME || '.', '.local', 'share'), 'av1-encoder'), 'app-window');

  const args = [
    `--app=${url}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=1360,900',
  ];
  // No Linux, --class dá nome à janela (WM_CLASS), que o ambiente usa para o ícone.
  if (platform === 'linux') args.push('--class=av1-encoder');
  return { cmd: browser, args, appWindow: true };
}

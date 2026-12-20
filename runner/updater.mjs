/**
 * Codificador AV1 — atualizador automático do AppImage
 *
 * Quando o app roda dentro do AppImage (o runtime define a variável APPIMAGE),
 * este módulo consulta o último release do repositório no GitHub. Se o release
 * for mais novo que C.VERSION, baixa o AppImage de lá, confere o SHA256 que o
 * GitHub publicou para o asset e substitui o arquivo em uso — o próximo início
 * já abre a versão nova. Nada é reiniciado no meio de um encode.
 *
 * - Só fala com https://api.github.com e com o link https do asset (http só em
 *   loopback, para os testes).
 * - É um GET no release: nenhum dado local sai da máquina.
 * - `AV1_NO_UPDATE=1` desliga. Fora do AppImage (rodando do código) fica
 *   desligado, porque não há arquivo para substituir.
 */
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { chmod, rename, rm } from 'node:fs/promises';
import { once } from 'node:events';

export const RELEASES_URL = 'https://api.github.com/repos/brodrigos/av1-encoder/releases/latest';
const HOUR_MS = 60 * 60 * 1000;
const CHECK_INTERVAL_MS = 6 * HOUR_MS;
const FIRST_CHECK_DELAY_MS = 3000;

/** 'v1.2.3' ou '1.2.3' → [1, 2, 3]; qualquer outra coisa → null. */
export function parseVersion(value) {
  const match = String(value ?? '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)$/);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** -1, 0 ou 1; null quando alguma das versões não é x.y.z. */
export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

/** HTTPS em qualquer lugar; HTTP só em loopback (testes). */
function allowedUrl(value) {
  const text = String(value || '');
  return /^https:\/\//i.test(text) || /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//i.test(text);
}

/** O AppImage x86_64 do release (prefere o nome que o build gera). */
export function pickAsset(release) {
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const apps = assets.filter((asset) => typeof asset?.name === 'string'
    && /\.AppImage$/i.test(asset.name)
    && /(x86_64|x86-64|amd64)/i.test(asset.name));
  return apps.find((asset) => /^Codificador_AV1-/i.test(asset.name)) || apps[0] || null;
}

/** 'sha256:<hex>' do GitHub → hex minúsculo; ausente ou malformado → null. */
export function assetDigest(asset) {
  const match = String(asset?.digest || '').match(/^sha256:([0-9a-f]{64})$/i);
  return match ? match[1].toLowerCase() : null;
}

export function createUpdater({
  currentVersion,
  targetFile = process.env.APPIMAGE || '',
  enabled = process.env.AV1_NO_UPDATE !== '1',
  apiUrl = RELEASES_URL,
  fetchImpl = (...args) => fetch(...args),
  checkIntervalMs = CHECK_INTERVAL_MS,
  firstCheckDelayMs = FIRST_CHECK_DELAY_MS,
  log = () => {},
} = {}) {
  const supported = Boolean(targetFile);
  const active = Boolean(enabled && supported);
  const state = {
    supported,
    enabled: active,
    current: currentVersion,
    latest: null,
    available: false,
    status: active ? 'idle' : 'disabled',
    progress: 0,
    error: null,
    releaseUrl: null,
    checkedAt: null,
  };
  let timer = null;
  let inFlight = false;
  let stopped = false;

  const snapshot = () => ({ ...state });

  function schedule(delay) {
    if (stopped || !active) return;
    clearTimeout(timer);
    timer = setTimeout(() => { check().catch(() => {}); }, delay);
    if (typeof timer.unref === 'function') timer.unref();
  }

  async function check({ waitDownload = true } = {}) {
    if (stopped || !active || inFlight || state.status === 'downloading' || state.status === 'ready') return snapshot();
    inFlight = true;
    state.status = 'checking';
    state.error = null;
    try {
      if (!allowedUrl(apiUrl)) throw new Error('endereço de releases precisa ser https');
      const response = await fetchImpl(apiUrl, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': `av1-encoder/${currentVersion}` },
      });
      if (!response.ok) throw new Error(`GitHub respondeu HTTP ${response.status}`);
      const release = await response.json();
      state.checkedAt = new Date().toISOString();
      const usable = release && !release.draft && !release.prerelease;
      const order = usable ? compareVersions(release.tag_name, currentVersion) : null;
      if (order !== null && order > 0) {
        state.latest = String(release.tag_name).replace(/^v/i, '');
        state.releaseUrl = release.html_url || null;
        state.available = true;
        const job = download(release);
        if (waitDownload) {
          await job;
        } else {
          // O download segue em segundo plano: o estado vira "ready" ou "error" no fim.
          job.catch((err) => {
            state.status = 'error';
            state.error = err?.message || String(err);
          });
        }
      } else {
        state.latest = null;
        state.available = false;
        state.progress = 0;
        state.status = 'up-to-date';
      }
    } catch (err) {
      state.status = 'error';
      state.error = err?.message || String(err);
    } finally {
      inFlight = false;
      if (state.status !== 'ready') schedule(checkIntervalMs);
    }
    return snapshot();
  }

  async function download(release) {
    const asset = pickAsset(release);
    if (!asset || !asset.browser_download_url) throw new Error('o release não tem AppImage x86_64');
    if (!allowedUrl(asset.browser_download_url)) throw new Error('link do AppImage não é https');
    const expected = assetDigest(asset);
    if (!expected) throw new Error('o release não publicou o SHA256 do AppImage');
    const tmp = `${targetFile}.update-${state.latest}`;
    state.status = 'downloading';
    state.progress = 0;
    try {
      const response = await fetchImpl(asset.browser_download_url, {
        headers: { Accept: 'application/octet-stream', 'User-Agent': `av1-encoder/${currentVersion}` },
        redirect: 'follow',
      });
      if (!response.ok || !response.body) throw new Error(`download falhou: HTTP ${response.status}`);
      const total = Number(asset.size) || 0;
      const hash = createHash('sha256');
      const out = createWriteStream(tmp, { mode: 0o755 });
      let streamError = null;
      out.on('error', (err) => { streamError = err; });
      let received = 0;
      try {
        for await (const chunk of response.body) {
          if (streamError) throw streamError;
          const buffer = Buffer.from(chunk);
          hash.update(buffer);
          received += buffer.length;
          if (!out.write(buffer)) await once(out, 'drain');
          if (total > 0) state.progress = Math.min(99, Math.round((received / total) * 100));
        }
        if (streamError) throw streamError;
        await new Promise((resolvePromise, reject) => {
          out.once('error', reject);
          out.end(() => resolvePromise());
        });
      } catch (err) {
        out.destroy();
        throw err;
      }
      if (hash.digest('hex') !== expected) throw new Error('o SHA256 do download não confere com o do release');
      if (total > 0 && received !== total) throw new Error(`o download veio com ${received} bytes; o release diz ${total}`);
      try {
        await chmod(tmp, 0o755);
        await rename(tmp, targetFile);
      } catch (err) {
        throw new Error(`não foi possível substituir ${targetFile} (${err.code || err.message}); deixe o AppImage numa pasta com permissão de escrita`);
      }
      state.progress = 100;
      state.status = 'ready';
      log(`atualização ${state.latest} baixada; reinicie o serviço para usá-la`);
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  /**
   * Checagem forçada (botão "Verificar atualização"): consulta o GitHub agora e
   * devolve o resultado assim que ele é conhecido — "última versão", erro, ou
   * o começo do download (que continua em segundo plano).
   */
  async function checkNow() {
    for (let waited = 0; inFlight && waited < 100; waited++) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
    }
    return check({ waitDownload: false });
  }

  return {
    state: snapshot,
    check,
    checkNow,
    start() { if (active && !stopped) schedule(firstCheckDelayMs); },
    stop() { stopped = true; clearTimeout(timer); timer = null; },
  };
}

/**
 * Codificador AV1 — cliente HTTP do Immich (sem dependências)
 *
 * Fala com o servidor Immich do usuário usando a chave de API (header
 * x-api-key). Cobre o que o pipeline precisa:
 *   - listar os vídeos (busca paginada);
 *   - baixar o original e conferir o SHA-1 contra o checksum do Immich;
 *   - enviar arquivos grandes por multipart em streaming (sem carregar o
 *     vídeo na memória);
 *   - substituir o original (Immich ≤ 2.x: PUT /api/assets/:id/original) ou
 *     criar um item novo, copiar vínculos e mandar o antigo para a lixeira
 *     (Immich ≥ 3.x, que removeu a API de substituição).
 *
 * O checksum do Immich é o SHA-1 em base64 (28 caracteres).
 */
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { basename, dirname } from 'node:path';
import { pipeline } from 'node:stream/promises';

export class ImmichError extends Error {
  constructor(message, { status = null, body = null } = {}) {
    super(message);
    this.name = 'ImmichError';
    this.status = status;
    this.body = body;
  }
}

/** Pedido de parada do usuário (pausa/cancelamento/encerramento). */
export class StoppedError extends Error {
  constructor() {
    super('Interrompido');
    this.name = 'StoppedError';
    this.stopped = true;
  }
}

export function checksumToBase64(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (/^[0-9a-f]{40}$/i.test(text)) return Buffer.from(text, 'hex').toString('base64');
  return text;
}

export function checksumEquals(a, b) {
  const left = checksumToBase64(a);
  const right = checksumToBase64(b);
  return Boolean(left && right && left === right);
}

/** Aceita "192.168.1.130:2283", "http://host:2283/" etc.; tira barras finais. */
export function normalizeBaseUrl(raw) {
  let text = String(raw ?? '').trim();
  if (!text) return '';
  if (!/^https?:\/\//i.test(text)) text = `http://${text}`;
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new ImmichError(`URL do Immich inválida: ${raw}`);
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new ImmichError('A URL do Immich precisa começar com http:// ou https://.');
  }
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
}

function errorText(data, fallback = '') {
  if (!data) return fallback;
  if (typeof data === 'string') return data || fallback;
  const message = data.message;
  if (Array.isArray(message)) return message.join('; ');
  if (typeof message === 'string' && message) return message;
  if (typeof data.error === 'string' && data.error) return data.error;
  return fallback;
}

async function readText(res, limit = 65536) {
  let text = '';
  try {
    for await (const chunk of res) {
      text += chunk.toString('utf8');
      if (text.length > limit) {
        res.destroy();
        break;
      }
    }
  } catch {
    /* corpo de erro truncado: fica o que já veio */
  }
  return text;
}

function parseJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function createImmichClient({ serverUrl, apiKey, fetchImpl = globalThis.fetch } = {}) {
  const baseUrl = normalizeBaseUrl(serverUrl);
  if (!baseUrl) throw new ImmichError('Informe a URL do Immich.');
  if (typeof fetchImpl !== 'function') throw new ImmichError('Este Node não tem fetch global (precisa do Node 18+).');
  const key = String(apiKey ?? '').trim();

  function connectionError(err) {
    const code = err?.cause?.code || err?.code || '';
    if (code === 'ECONNREFUSED') {
      return new ImmichError(`O Immich recusou a conexão em ${baseUrl}. Confira se o servidor está ligado e a URL está certa.`);
    }
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
      return new ImmichError(`Endereço do Immich não encontrado: ${baseUrl}.`);
    }
    if (code === 'ETIMEDOUT' || /timeout/i.test(String(err?.cause?.message || err?.message || ''))) {
      return new ImmichError(`Tempo esgotado ao falar com ${baseUrl}.`);
    }
    return new ImmichError(`Não foi possível conectar ao Immich em ${baseUrl}: ${err?.cause?.message || err?.message || err}`);
  }

  function authErrorMessage(status, detail) {
    if (status === 401) return `O Immich recusou a chave de API (HTTP 401: ${detail || 'não autorizado'}). Confira a chave em Account Settings → API Keys.`;
    if (status === 403) return `A chave de API não tem permissão para esta ação (HTTP 403: ${detail || 'proibido'}).`;
    return `Immich respondeu HTTP ${status}: ${detail || 'erro'}`;
  }

  async function request(method, apiPath, { body, headers = {}, signal = null, timeoutMs = 30000 } = {}) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    const onAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    let response;
    let raw = '';
    try {
      response = await fetchImpl(`${baseUrl}${apiPath}`, {
        method,
        headers: { 'x-api-key': key, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      raw = await response.text().catch(() => '');
    } catch (err) {
      if (timedOut) throw new ImmichError(`Tempo esgotado (${Math.round(timeoutMs / 1000)}s) ao falar com ${baseUrl}.`);
      if (signal?.aborted || err?.name === 'AbortError') throw new StoppedError();
      throw connectionError(err);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    const data = parseJson(raw);
    if (!response.ok) {
      throw new ImmichError(authErrorMessage(response.status, errorText(data, raw.slice(0, 300))), { status: response.status, body: data });
    }
    return data;
  }

  /** GET/POST/PUT/DELETE JSON (para testes e rotas simples). */
  const json = (method, apiPath, options) => request(method, apiPath, options);

  async function getVersion({ signal } = {}) {
    const data = await request('GET', '/api/server/version', { signal, timeoutMs: 10000 });
    const major = Number(data?.major);
    const minor = Number(data?.minor);
    const patch = Number(data?.patch);
    if (!Number.isFinite(major)) return null;
    return { major, minor: Number.isFinite(minor) ? minor : 0, patch: Number.isFinite(patch) ? patch : 0 };
  }

  async function getMe({ signal } = {}) {
    const data = await request('GET', '/api/users/me', { signal });
    return { email: data?.email || null, name: data?.name || null };
  }

  /** Todos os vídeos (paginado por page/nextPage; funciona do Immich 1.x ao 4.x). */
  async function listVideos({ signal } = {}) {
    const all = [];
    const seen = new Set();
    let page = 1;
    for (let guard = 0; guard < 5000; guard++) {
      const data = await request('POST', '/api/search/metadata', {
        body: { page, size: 1000, type: 'VIDEO', withStacked: true },
        signal,
      });
      const assets = data?.assets ?? data;
      const items = Array.isArray(assets?.items) ? assets.items : Array.isArray(assets) ? assets : [];
      for (const item of items) {
        if (!item || !item.id || seen.has(item.id)) continue;
        seen.add(item.id);
        all.push(item);
      }
      const next = assets?.nextPage ?? data?.nextPage ?? null;
      if (!items.length || next === null || next === undefined || next === '') break;
      const nextNumber = Number(next);
      if (!Number.isFinite(nextNumber) || nextNumber <= page) break;
      page = nextNumber;
    }
    return all.filter((item) => (item.type ? item.type === 'VIDEO' : true) && item.isTrashed !== true);
  }

  async function getAsset(id, { signal } = {}) {
    try {
      return await request('GET', `/api/assets/${encodeURIComponent(id)}`, { signal });
    } catch (err) {
      if (err instanceof ImmichError && err.status === 404) return null;
      throw err;
    }
  }

  async function copyAsset({ sourceId, targetId, albums = true, favorite = true, sharedLinks = true, sidecar = true, stack = true, signal } = {}) {
    return request('PUT', '/api/assets/copy', {
      body: { sourceId, targetId, albums, favorite, sharedLinks, sidecar, stack },
      signal,
    });
  }

  async function trashAssets(ids, { signal } = {}) {
    return request('DELETE', '/api/assets', { body: { ids: [...ids], force: false }, signal });
  }

  async function deleteAssets(ids, { force = true, signal } = {}) {
    return request('DELETE', '/api/assets', { body: { ids: [...ids], force: Boolean(force) }, signal });
  }

  async function addTags(tagIds, assetIds, { signal } = {}) {
    return request('PUT', '/api/tags/assets', { body: { tagIds: [...tagIds], assetIds: [...assetIds] }, signal });
  }

  async function updateAsset(id, patch, { signal } = {}) {
    return request('PUT', `/api/assets/${encodeURIComponent(id)}`, { body: patch, signal });
  }

  function openStream(url, { method = 'GET', headers = {}, signal = null } = {}) {
    return new Promise((resolve, reject) => {
      let target;
      try {
        target = new URL(url);
      } catch (err) {
        reject(new ImmichError(`URL inválida: ${url}`));
        return;
      }
      const fn = target.protocol === 'https:' ? httpsRequest : httpRequest;
      let req;
      try {
        req = fn(target, { method, headers }, (res) => resolve({ req, res }));
      } catch (err) {
        reject(err);
        return;
      }
      req.on('error', (err) => reject(signal?.aborted ? new StoppedError() : err));
      req.end();
      if (signal) {
        if (signal.aborted) {
          req.destroy();
          reject(new StoppedError());
          return;
        }
        signal.addEventListener('abort', () => req.destroy(), { once: true });
      }
    });
  }

  /**
   * Baixa o original de `id` para `destPath`, sem passar pela memória, e
   * confere o SHA-1 contra `expectedChecksum` (base64 ou hex). O arquivo só
   * aparece no destino depois de conferido; em falha o `.part` é apagado.
   */
  async function downloadOriginal(id, destPath, { expectedChecksum = null, onProgress = null, signal = null } = {}) {
    await mkdir(dirname(destPath), { recursive: true });
    const part = `${destPath}.part`;
    let currentUrl = `${baseUrl}/api/assets/${encodeURIComponent(id)}/original`;
    let res = null;
    try {
      for (let redirects = 0; redirects <= 5; redirects++) {
        let opened;
        try {
          opened = await openStream(currentUrl, { method: 'GET', headers: { 'x-api-key': key }, signal });
        } catch (err) {
          if (err instanceof StoppedError) throw err;
          if (signal?.aborted) throw new StoppedError();
          throw connectionError(err);
        }
        res = opened.res;
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          currentUrl = new URL(res.headers.location, currentUrl).toString();
          continue;
        }
        break;
      }
      if (!res) throw new ImmichError('Sem resposta ao baixar o original.');
      if (res.statusCode < 200 || res.statusCode >= 300) {
        const text = await readText(res);
        throw new ImmichError(
          authErrorMessage(res.statusCode, errorText(parseJson(text), text.slice(0, 300))),
          { status: res.statusCode },
        );
      }
      const total = Number(res.headers['content-length']) || null;
      const hash = createHash('sha1');
      let bytes = 0;
      res.on('data', (chunk) => {
        hash.update(chunk);
        bytes += chunk.length;
        if (onProgress) onProgress(bytes, total);
      });
      await pipeline(res, createWriteStream(part));
      const sha1Hex = hash.digest('hex');
      const sha1Base64 = Buffer.from(sha1Hex, 'hex').toString('base64');
      if (expectedChecksum) {
        const expected = checksumToBase64(expectedChecksum);
        if (expected && expected !== sha1Base64) {
          throw new ImmichError(
            `O checksum do original baixado não confere com o Immich (esperado ${expected}, obtido ${sha1Base64}). `
            + 'O arquivo pode ter mudado no servidor; nada foi alterado.',
          );
        }
      }
      await rm(destPath, { force: true }).catch(() => {});
      await rename(part, destPath);
      return { path: destPath, bytes, sha1Hex, sha1Base64, total };
    } catch (err) {
      await rm(part, { force: true }).catch(() => {});
      if (err instanceof StoppedError) throw err;
      if (signal?.aborted) throw new StoppedError();
      if (err instanceof ImmichError) throw err;
      throw new ImmichError(`Falha ao baixar o original (${id}) do Immich: ${err.message}`);
    } finally {
      if (res && !res.destroyed) res.destroy();
    }
  }

  /** Envia multipart em streaming com progresso; devolve { status, data }. */
  async function sendMultipart(method, apiPath, fields, file, { headers = {}, onProgress = null, signal = null } = {}) {
    const boundary = `----av1encoder${randomBytes(12).toString('hex')}`;
    const entries = Array.isArray(fields) ? fields : Object.entries(fields || {});
    const headParts = [];
    for (const [name, value] of entries) {
      if (value === undefined || value === null) continue;
      headParts.push(Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${String(name).replace(/"/g, '%22')}"\r\n\r\n${String(value)}\r\n`,
        'utf8',
      ));
    }
    const safeFilename = String(file.filename || basename(file.path)).replace(/[\r\n"]/g, '_');
    headParts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${file.field || 'assetData'}"; filename="${safeFilename}"\r\n`
      + `Content-Type: ${file.contentType || 'application/octet-stream'}\r\n\r\n`,
      'utf8',
    ));
    const head = Buffer.concat(headParts);
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const fileSize = (await stat(file.path)).size;
    const total = head.length + fileSize + tail.length;
    const target = new URL(`${baseUrl}${apiPath}`);
    const fn = target.protocol === 'https:' ? httpsRequest : httpRequest;

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fnName, value) => {
        if (settled) return;
        settled = true;
        fnName(value);
      };
      let req;
      try {
        req = fn(target, {
          method,
          headers: {
            'x-api-key': key,
            accept: 'application/json',
            'content-type': `multipart/form-data; boundary=${boundary}`,
            'content-length': total,
            ...headers,
          },
        }, (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            const data = parseJson(text);
            if (res.statusCode < 200 || res.statusCode >= 300) {
              finish(reject, new ImmichError(
                authErrorMessage(res.statusCode, errorText(data, text.slice(0, 300)) || res.statusMessage),
                { status: res.statusCode, body: data },
              ));
              return;
            }
            finish(resolve, { status: res.statusCode, data });
          });
          res.on('error', (err) => finish(reject, new ImmichError(`Falha ao receber a resposta do Immich: ${err.message}`)));
        });
      } catch (err) {
        reject(new ImmichError(`Não foi possível iniciar o envio ao Immich: ${err.message}`));
        return;
      }
      const stream = createReadStream(file.path);
      req.on('error', (err) => {
        stream.destroy();
        if (settled) return;
        if (signal?.aborted) finish(reject, new StoppedError());
        else finish(reject, connectionError(err));
      });
      if (signal) {
        if (signal.aborted) {
          stream.destroy();
          req.destroy();
          finish(reject, new StoppedError());
          return;
        }
        signal.addEventListener('abort', () => { stream.destroy(); req.destroy(); }, { once: true });
      }
      stream.on('error', (err) => {
        req.destroy();
        finish(reject, new ImmichError(`Falha ao ler o arquivo para envio (${file.path}): ${err.message}`));
      });
      let sent = 0;
      stream.on('data', (chunk) => {
        sent += chunk.length;
        if (onProgress) onProgress(sent, fileSize);
      });
      stream.on('end', () => { req.end(tail); });
      req.write(head);
      stream.pipe(req, { end: false });
    });
  }

  /** Immich ≤ 2.x: troca o original mantendo o mesmo id do asset. */
  async function replaceOriginal(id, file, fields, options = {}) {
    const result = await sendMultipart('PUT', `/api/assets/${encodeURIComponent(id)}/original`, fields, file, options);
    return result.data;
  }

  /** Immich ≥ 1.x: envia um asset novo. Com x-immich-checksum vira duplicata se já existir. */
  async function uploadAsset(file, fields, options = {}) {
    const result = await sendMultipart('POST', '/api/assets', fields, file, options);
    return { httpStatus: result.status, ...(result.data || {}) };
  }

  return {
    baseUrl,
    request,
    json,
    getVersion,
    getMe,
    listVideos,
    getAsset,
    copyAsset,
    trashAssets,
    deleteAssets,
    addTags,
    updateAsset,
    downloadOriginal,
    replaceOriginal,
    uploadAsset,
    sendMultipart,
  };
}

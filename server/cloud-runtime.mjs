import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';
import { readUserSession } from './platform.mjs';

const zip = promisify(gzip), unzip = promisify(gunzip);
export const CLOUD_LIMITS = Object.freeze({ workspaceBytes: 64 * 1024 * 1024, compressedBytes: 48 * 1024 * 1024, serializedBytes: 90 * 1024 * 1024, files: 1500, requestBytes: 4 * 1024 * 1024, responseBytes: 4 * 1024 * 1024, requestMs: 90_000 });
const COOKIE = '__Host-oficina_session';
const SESSION_SECONDS = 12 * 60 * 60;
const PATH = /^(?:app\.sqlite|\.assistant\.key|\.platform-key|workbooks\/[a-f0-9-]{36}\.(?:xlsx|csv)|attachments\/[a-f0-9-]{36}\.(?:png|jpg|webp|pdf|mp4|webm))$/i;
const fail = (message, status = 503) => Object.assign(new Error(message), { status });
const digest = (value) => createHash('sha256').update(value).digest('hex');
const equal = (a, b) => timingSafeEqual(createHash('sha256').update(String(a)).digest(), createHash('sha256').update(String(b)).digest());

export function readCloudConfig(env = process.env) {
  const missing = [];
  if (!env.DATABASE_URL) missing.push('DATABASE_URL');
  if (!env.OFICINA_APP_PASSWORD || env.OFICINA_APP_PASSWORD.length < 12) missing.push('OFICINA_APP_PASSWORD (mínimo 12 caracteres)');
  if (!env.OFICINA_SESSION_SECRET || env.OFICINA_SESSION_SECRET.length < 32) missing.push('OFICINA_SESSION_SECRET (mínimo 32 caracteres)');
  if (!/^[a-f0-9]{64}$/i.test(env.OFICINA_ENCRYPTION_KEY || '')) missing.push('OFICINA_ENCRYPTION_KEY (64 caracteres hexadecimais)');
  if (missing.length) throw fail(`Configure o ambiente da Vercel antes de usar a Oficina: ${missing.join(', ')}.`);
  let database;
  try { database = new URL(env.DATABASE_URL); } catch { throw fail('DATABASE_URL inválida.'); }
  if (!['postgres:', 'postgresql:'].includes(database.protocol)) throw fail('DATABASE_URL deve apontar para PostgreSQL.');
  const origins = new Set();
  for (const raw of [env.OFICINA_PUBLIC_ORIGIN, env.VERCEL_URL ? `https://${env.VERCEL_URL}` : '']) {
    if (!raw) continue;
    let url;
    try { url = new URL(raw); } catch { throw fail('Origem pública inválida.'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname)) throw fail('A origem pública deve ser uma URL HTTPS sem caminho.');
    origins.add(url.origin);
  }
  if (!origins.size) throw fail('Configure OFICINA_PUBLIC_ORIGIN com o endereço HTTPS da Oficina.');
  const workspaceId = env.OFICINA_WORKSPACE_ID || 'oficina-v1';
  if (!/^[a-z0-9_-]{1,64}$/i.test(workspaceId)) throw fail('OFICINA_WORKSPACE_ID inválido.');
  return { databaseUrl: env.DATABASE_URL, password: env.OFICINA_APP_PASSWORD, sessionSecret: env.OFICINA_SESSION_SECRET, origins, workspaceId };
}

export function isCloudOriginAllowed(req, config) {
  const host = String(req.headers.host || '').toLowerCase();
  if (![...config.origins].some((origin) => new URL(origin).host.toLowerCase() === host)) return false;
  if (req.headers.origin && !config.origins.has(req.headers.origin)) return false;
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    if (req.headers['sec-fetch-site'] === 'cross-site') return false;
    // Browser writes must include the page's exact origin. Same-site sibling domains do not qualify.
    if (!req.headers.origin) return false;
  }
  return true;
}

export function createSession(config, at = Date.now()) {
  const payload = Buffer.from(JSON.stringify({ v: 1, workspace: config.workspaceId, exp: Math.floor(at / 1000) + SESSION_SECONDS, auth: digest(`${config.password}\0${config.sessionSecret}`).slice(0, 32) })).toString('base64url');
  return `${payload}.${createHmac('sha256', config.sessionSecret).update(payload).digest('base64url')}`;
}

export function verifySession(token, config, at = Date.now()) {
  if (typeof token !== 'string' || token.length > 2000) return false;
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra || !equal(signature, createHmac('sha256', config.sessionSecret).update(payload).digest('base64url'))) return false;
  try {
    const value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return value.v === 1 && value.workspace === config.workspaceId && Number.isInteger(value.exp) && value.exp > Math.floor(at / 1000) && value.exp <= Math.floor(at / 1000) + SESSION_SECONDS && equal(value.auth, digest(`${config.password}\0${config.sessionSecret}`).slice(0, 32));
  } catch { return false; }
}

function cookieValue(req) {
  const cookies = String(req.headers.cookie || '').split(';').map((part) => part.trim());
  const item = cookies.find((part) => part.startsWith(`${COOKIE}=`));
  return item ? item.slice(COOKIE.length + 1) : '';
}

export async function packWorkspace(directory) {
  const files = [];
  let total = 0;
  const add = async (relative) => {
    if (!PATH.test(relative)) throw fail('O diretório de dados contém um arquivo inesperado.');
    const path = join(directory, relative);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw fail('O diretório de dados contém uma referência inválida.');
    total += stat.size;
    if (total > CLOUD_LIMITS.workspaceBytes || files.length >= CLOUD_LIMITS.files) throw fail('A V1 atingiu o limite de 64 MB de dados. Exporte os registros e amplie o armazenamento antes de continuar.', 507);
    const data = await readFile(path);
    files.push({ path: relative, size: data.length, sha256: digest(data), data: data.toString('base64') });
  };
  await add('app.sqlite');
  // Local installs need these exact keys to restore their encrypted credentials.
  // Cloud installs use OFICINA_ENCRYPTION_KEY and never create these files.
  for (const keyFile of ['.assistant.key', '.platform-key']) {
    try { await add(keyFile); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  for (const folder of ['workbooks', 'attachments']) {
    let entries;
    try { entries = await readdir(join(directory, folder), { withFileTypes: true }); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile()) throw fail('O diretório de arquivos contém uma referência inválida.');
      await add(`${folder}/${entry.name}`);
    }
  }
  const serialized = JSON.stringify({ version: 1, bytes: total, files });
  if (Buffer.byteLength(serialized) > CLOUD_LIMITS.serializedBytes) throw fail('O conjunto de dados excede o limite desta V1.', 507);
  const data = await zip(serialized, { level: 6 });
  if (data.length > CLOUD_LIMITS.compressedBytes) throw fail('O conjunto de arquivos excede o limite desta V1.', 507);
  return { data, checksum: digest(data), bytes: total, files: files.length };
}

export async function unpackWorkspace(snapshot, directory) {
  if (!snapshot) return;
  if (!Buffer.isBuffer(snapshot) || snapshot.length > CLOUD_LIMITS.compressedBytes) throw fail('Snapshot inválido.');
  let value;
  try { value = JSON.parse((await unzip(snapshot, { maxOutputLength: CLOUD_LIMITS.serializedBytes })).toString('utf8')); } catch { throw fail('Não foi possível validar a cópia persistida da oficina.'); }
  if (value?.version !== 1 || !Array.isArray(value.files) || !value.files.length || value.files.length > CLOUD_LIMITS.files) throw fail('Versão de armazenamento inválida.');
  let total = 0;
  const seen = new Set();
  const prepared = [];
  for (const file of value.files) {
    if (!file || typeof file.path !== 'string' || !PATH.test(file.path) || seen.has(file.path) || typeof file.data !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256 || '') || !Number.isSafeInteger(file.size) || file.size < 0) throw fail('Manifesto de arquivos inválido.');
    seen.add(file.path);
    if (file.data.length > Math.ceil(CLOUD_LIMITS.workspaceBytes / 3) * 4 + 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(file.data)) throw fail('Conteúdo persistido inválido.');
    const data = Buffer.from(file.data, 'base64');
    total += data.length;
    if (total > CLOUD_LIMITS.workspaceBytes || data.length !== file.size || digest(data) !== file.sha256) throw fail('A cópia persistida não passou na verificação de integridade.');
    if (file.path === 'app.sqlite' && data.subarray(0, 16).toString('ascii') !== 'SQLite format 3\0') throw fail('O banco persistido está inválido.');
    prepared.push({ path: file.path, data });
  }
  if (!seen.has('app.sqlite') || total !== value.bytes) throw fail('A cópia persistida está incompleta.');
  for (const folder of ['workbooks', 'attachments']) await mkdir(join(directory, folder), { recursive: true, mode: 0o700 });
  for (const file of prepared) await writeFile(join(directory, file.path), file.data, { flag: 'wx', mode: 0o600 });
}

const schemaPromises = new WeakMap();
export async function ensureCloudSchema(pool) {
  if (!schemaPromises.has(pool)) {
    const promise = (async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL lock_timeout = '15s'");
        // Multiple new function instances may initialize the schema at once.
        await client.query('SELECT pg_advisory_xact_lock(6289351001)');
        await client.query(`CREATE TABLE IF NOT EXISTS oficina_workspaces (
          id TEXT PRIMARY KEY, revision BIGINT NOT NULL DEFAULT 0, snapshot BYTEA,
          checksum TEXT, bytes BIGINT NOT NULL DEFAULT 0, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        ); CREATE TABLE IF NOT EXISTS oficina_login_attempts (
          bucket TEXT PRIMARY KEY, failures INTEGER NOT NULL DEFAULT 0,
          window_at TIMESTAMPTZ NOT NULL DEFAULT now()
        ); CREATE TABLE IF NOT EXISTS oficina_workspace_backups (
          id BIGSERIAL PRIMARY KEY, workspace_id TEXT NOT NULL, day DATE NOT NULL,
          snapshot BYTEA NOT NULL, checksum TEXT NOT NULL, bytes BIGINT NOT NULL,
          revision BIGINT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          UNIQUE(workspace_id,day)
        );`);
        await client.query('COMMIT');
      } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
      finally { client.release(); }
    })().catch((error) => { schemaPromises.delete(pool); throw error; });
    schemaPromises.set(pool, promise);
  }
  return schemaPromises.get(pool);
}

/** Serialize a workspace across all instances; commit before acknowledging an operation. */
export async function withCloudWorkspace(pool, workspaceId, work) {
  await ensureCloudSchema(pool);
  const client = await pool.connect();
  let directory, inTransaction = false;
  try {
    await client.query('BEGIN'); inTransaction = true;
    await client.query("SET LOCAL lock_timeout = '70s'; SET LOCAL statement_timeout = '85s'; SET LOCAL idle_in_transaction_session_timeout = '100s'");
    await client.query('INSERT INTO oficina_workspaces(id) VALUES($1) ON CONFLICT(id) DO NOTHING', [workspaceId]);
    const { rows } = await client.query('SELECT snapshot,checksum,revision,bytes FROM oficina_workspaces WHERE id=$1 FOR UPDATE', [workspaceId]);
    const current = rows[0];
    if (current.snapshot && digest(current.snapshot) !== current.checksum) throw fail('A integridade do armazenamento remoto não pôde ser confirmada.');
    directory = await mkdtemp(join(tmpdir(), 'oficina-cloud-'));
    await unpackWorkspace(current.snapshot, directory);
    const result = await work(directory);
    if (result?.commit === false) {
      await client.query('ROLLBACK'); inTransaction = false;
      return result;
    }
    const snapshot = await packWorkspace(directory);
    if (snapshot.checksum !== current.checksum) {
      if (current.snapshot) {
        await client.query("INSERT INTO oficina_workspace_backups(workspace_id,day,snapshot,checksum,bytes,revision) VALUES($1,(now() AT TIME ZONE 'America/Sao_Paulo')::date,$2,$3,$4,$5) ON CONFLICT(workspace_id,day) DO NOTHING", [workspaceId, current.snapshot, current.checksum, current.bytes || 0, current.revision]);
        await client.query("DELETE FROM oficina_workspace_backups WHERE workspace_id=$1 AND day < (now() AT TIME ZONE 'America/Sao_Paulo')::date - 6", [workspaceId]);
      }
      await client.query('UPDATE oficina_workspaces SET snapshot=$2,checksum=$3,bytes=$4,revision=revision+1,updated_at=now() WHERE id=$1', [workspaceId, snapshot.data, snapshot.checksum, snapshot.bytes]);
    }
    await client.query('COMMIT'); inTransaction = false;
    return result;
  } catch (error) {
    if (inTransaction) await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => console.error('Oficina cloud: falha ao limpar diretório temporário.'));
  }
}

function captureResponse(res) {
  const original = { write: res.write, end: res.end, writeHead: res.writeHead, flushHeaders: res.flushHeaders };
  const chunks = [];
  let bytes = 0, done = false, resolveDone, rejectDone;
  const completed = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  const append = (value, encoding) => {
    if (value === undefined || value === null) return;
    const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value, typeof encoding === 'string' ? encoding : undefined);
    bytes += buffer.length;
    if (bytes > CLOUD_LIMITS.responseBytes) throw fail('Esta resposta excede o limite da prévia em nuvem. Filtre ou divida a exportação.', 413);
    chunks.push(buffer);
  };
  res.writeHead = function (statusCode, reason, headers) {
    res.statusCode = statusCode;
    const selected = typeof reason === 'object' ? reason : headers;
    if (selected) for (const [key, value] of Object.entries(selected)) res.setHeader(key, value);
    return res;
  };
  res.flushHeaders = () => {};
  res.write = function (chunk, encoding, callback) {
    try { if (!done) append(chunk, encoding); } catch (error) { done = true; rejectDone(error); }
    if (typeof encoding === 'function') encoding();
    if (typeof callback === 'function') callback();
    return true;
  };
  res.end = function (chunk, encoding, callback) {
    if (!done) {
      try { append(chunk, encoding); done = true; resolveDone(); } catch (error) { done = true; rejectDone(error); }
    }
    // Finish callbacks belong to the real response, after the durable commit.
    if (typeof encoding === 'function') res.once('finish', encoding);
    if (typeof callback === 'function') res.once('finish', callback);
    return res;
  };
  const restore = () => { Object.assign(res, original); };
  return { completed, restore, flush: () => { restore(); original.end.call(res, Buffer.concat(chunks)); } };
}

async function readJson(req) {
  if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) throw fail('Envie JSON.', 415);
  if (req.body !== undefined) {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) || Buffer.byteLength(JSON.stringify(req.body)) > 8192) throw fail('Requisição inválida.', 400);
    return req.body;
  }
  const chunks = []; let bytes = 0;
  for await (const chunk of req) { bytes += chunk.length; if (bytes > 8192) throw fail('Requisição muito grande.', 413); chunks.push(chunk); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw fail('JSON inválido.', 400); }
}

function json(res, status, body) {
  res.statusCode = status;
  for (const key of ['Content-Length', 'Content-Disposition', 'Content-Encoding', 'ETag']) res.removeHeader(key);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

async function login(req, res, config, pool) {
  const body = await readJson(req);
  if (!body || typeof body.password !== 'string' || body.password.length > 1000) return json(res, 400, { error: 'Informe a senha da oficina.' });
  await ensureCloudSchema(pool);
  const ip = String(req.headers['x-vercel-forwarded-for'] || req.headers['x-real-ip'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  const bucket = digest(`${config.workspaceId}:${ip}`);
  const { rows } = await pool.query(`INSERT INTO oficina_login_attempts(bucket,failures) VALUES($1,1)
    ON CONFLICT(bucket) DO UPDATE SET failures=CASE WHEN oficina_login_attempts.window_at < now()-interval '15 minutes' THEN 1 ELSE oficina_login_attempts.failures+1 END,
    window_at=CASE WHEN oficina_login_attempts.window_at < now()-interval '15 minutes' THEN now() ELSE oficina_login_attempts.window_at END RETURNING failures`, [bucket]);
  if (rows[0].failures > 8) { res.setHeader('Retry-After', '900'); return json(res, 429, { error: 'Muitas tentativas. Aguarde 15 minutos para tentar novamente.' }); }
  if (body.email) { req.body = body; req.oficinaLoginBucket = bucket; return false; }
  if (!equal(body.password, config.password)) return json(res, 401, { error: 'Senha inválida.' });
  await pool.query('DELETE FROM oficina_login_attempts WHERE bucket=$1', [bucket]);
  res.setHeader('Set-Cookie', [
    `${COOKIE}=${createSession(config)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_SECONDS}`,
    '__Host-oficina_user=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0',
  ]);
  return json(res, 200, { required: true, authenticated: true, workshop: 'Oficina' });
}

let defaultPool;
async function getPool(config) {
  if (!defaultPool) {
    const [{ Pool }, { attachDatabasePool }] = await Promise.all([import('pg'), import('@vercel/functions')]);
    defaultPool = new Pool({ connectionString: config.databaseUrl, max: 3, idleTimeoutMillis: 5000, connectionTimeoutMillis: 10000, allowExitOnIdle: true });
    defaultPool.on('error', () => console.error('A conexão persistente da Oficina foi interrompida.'));
    attachDatabasePool(defaultPool);
  }
  return defaultPool;
}

export function createCloudHandler(createApp, { env = process.env, pool: suppliedPool } = {}) {
  return async function oficinaCloud(req, res) {
    let captured;
    const requestDeadline = Date.now() + CLOUD_LIMITS.requestMs;
    try {
      const config = readCloudConfig(env);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'same-origin');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      if (!isCloudOriginAllowed(req, config)) return json(res, 403, { error: 'Origem de acesso não autorizada.' });
      const pathname = new URL(req.url, 'https://oficina.invalid').pathname;
      if (Number(req.headers['content-length'] || 0) > CLOUD_LIMITS.requestBytes) return json(res, 413, { error: 'Na prévia em nuvem, envie arquivos de até 3 MB.' });
      const authenticated = verifySession(cookieValue(req), config);
      const namedSession = readUserSession(req, config.sessionSecret);
      const publicRoute = req.method === 'GET' && (pathname === '/api/public/catalog' || /^\/api\/public\/catalog\/images\/[a-zA-Z0-9-]+$/.test(pathname)) || req.method === 'POST' && pathname === '/api/public/shop-orders';
      const integrationRoute = pathname.startsWith('/api/v1/') && /^Bearer\s+ofc_[a-zA-Z0-9_-]+$/i.test(String(req.headers.authorization || ''));
      if (pathname === '/api/auth/session' && req.method === 'GET' && (authenticated || !namedSession)) return json(res, 200, { required: true, authenticated, workshop: 'Oficina' });
      if (pathname === '/api/health' && req.method === 'GET') return json(res, 200, { ok: true, app: 'oficina', version: '0.3.0', mode: 'cloud', database: 'postgresql', configured: true });
      if (pathname === '/api/auth/logout' && req.method === 'POST') {
        res.setHeader('Set-Cookie', [`${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`, '__Host-oficina_user=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0']);
        return json(res, 200, { required: true, authenticated: false });
      }
      if (pathname !== '/api/auth/login' && !authenticated && !namedSession && !publicRoute && !integrationRoute) return json(res, 401, { error: 'Entre na Oficina para continuar.', code: 'AUTH_REQUIRED' });
      const pool = suppliedPool || await getPool(config);
      if (pathname === '/api/auth/login' && req.method === 'POST') { const handled = await login(req, res, config, pool); if (handled !== false) return; }
      if (publicRoute && req.method === 'POST') {
        await ensureCloudSchema(pool);
        const ip = String(req.headers['x-vercel-forwarded-for'] || req.headers['x-real-ip'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
        const bucket = digest(`shop:${config.workspaceId}:${ip}`);
        const { rows } = await pool.query("INSERT INTO oficina_login_attempts(bucket,failures) VALUES($1,1) ON CONFLICT(bucket) DO UPDATE SET failures=CASE WHEN oficina_login_attempts.window_at < now()-interval '15 minutes' THEN 1 ELSE oficina_login_attempts.failures+1 END,window_at=CASE WHEN oficina_login_attempts.window_at < now()-interval '15 minutes' THEN now() ELSE oficina_login_attempts.window_at END RETURNING failures", [bucket]);
        if (rows[0].failures > 10) return json(res, 429, { error: 'Limite de pedidos atingido. Aguarde alguns minutos.' });
      }
      req.oficinaMaster = authenticated;
      req.oficinaBackupStore = {
        list: async () => (await pool.query("SELECT id::text, to_char(day,'YYYY-MM-DD') AS date,bytes,revision,created_at AS \"createdAt\" FROM oficina_workspace_backups WHERE workspace_id=$1 ORDER BY day DESC LIMIT 7", [config.workspaceId])).rows,
        get: async id => /^\d+$/.test(id) ? (await pool.query("SELECT snapshot, to_char(day,'YYYY-MM-DD') AS date FROM oficina_workspace_backups WHERE workspace_id=$1 AND id=$2", [config.workspaceId, id])).rows[0] : null,
      };
      await withCloudWorkspace(pool, config.workspaceId, async (dataDir) => {
        const remainingMs = requestDeadline - Date.now() - 5000;
        if (remainingMs < 1000) throw fail('Há outro atendimento em processamento. Aguarde sua conclusão e tente novamente.', 503);
        // Include pool/row-lock waits in the request budget and reserve time for the commit.
        req.oficinaRequestDeadline = requestDeadline - 5000;
        const app = createApp({ dataDir, cloud: true, sessionSecret: config.sessionSecret });
        let timeout;
        try {
          captured = captureResponse(res);
          const completion = Promise.race([captured.completed, new Promise((_resolve, reject) => { timeout = setTimeout(() => reject(fail('O atendimento excedeu o tempo disponível. Nenhuma alteração foi confirmada.', 504)), remainingMs); timeout.unref?.(); })]);
          app(req, res);
          await completion;
          return { commit: res.statusCode < 400 };
        } finally {
          clearTimeout(timeout);
          app.locals.store.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
          app.locals.store.close();
        }
      });
      if (req.oficinaLoginBucket && res.statusCode < 400) await pool.query('DELETE FROM oficina_login_attempts WHERE bucket=$1', [req.oficinaLoginBucket]);
      captured.flush();
    } catch (error) {
      captured?.restore();
      const status = Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? error.status : 503;
      const message = error.status ? error.message : 'Não foi possível confirmar a operação no armazenamento remoto. Tente novamente.';
      if (!error.status) console.error(`Oficina cloud: ${error.code || error.name || 'erro de persistência'}`);
      if (!res.headersSent) json(res, status, { error: message });
      else res.destroy();
    }
  };
}

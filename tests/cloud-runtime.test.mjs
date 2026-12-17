import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync, gunzipSync } from 'node:zlib';
import express from 'express';
import { readCloudConfig, isCloudOriginAllowed, createSession, verifySession, packWorkspace, unpackWorkspace, withCloudWorkspace, createCloudHandler } from '../server/cloud-runtime.mjs';
import { createStore } from '../server/db.mjs';
import { createApp } from '../server/main.mjs';
import { createAttachmentService, inspectImage, registerAttachmentRoutes } from '../server/attachments.mjs';

const environment = {
  DATABASE_URL: 'postgresql://test:test@localhost/test',
  OFICINA_APP_PASSWORD: 'oficina-test-password',
  OFICINA_SESSION_SECRET: 'oficina-test-session-secret-32-characters',
  OFICINA_ENCRYPTION_KEY: 'a'.repeat(64),
  OFICINA_PUBLIC_ORIGIN: 'https://oficina.example',
  OFICINA_WORKSPACE_ID: 'test-workspace'
};
const config = readCloudConfig(environment);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j9T8AAAAASUVORK5CYII=', 'base64');
const temp = async (t) => { const directory = await mkdtemp(join(tmpdir(), 'oficina-cloud-test-')); t.after(() => rm(directory, { recursive: true, force: true })); return directory; };

class MemoryPool {
  row = undefined;
  backups = [];
  commits = 0;
  failCommit = false;
  failures = 0;
  queue = Promise.resolve();
  async query(sql, values = []) {
    if (sql.startsWith("SELECT id::text")) return { rows: this.backups.filter(b => b.workspaceId === values[0]).map(({snapshot,workspaceId,...row})=>row) };
    if (sql.startsWith("SELECT snapshot, to_char")) return { rows: this.backups.filter(b => b.workspaceId === values[0] && b.id === values[1]) };
    if (sql.startsWith('CREATE TABLE')) return { rows: [] };
    if (sql.startsWith('INSERT INTO oficina_login_attempts')) return { rows: [{ failures: ++this.failures }] };
    if (sql.startsWith('DELETE FROM oficina_login_attempts')) { this.failures = 0; return { rows: [] }; }
    throw new Error(`Unexpected pool query: ${sql}`);
  }
  async connect() {
    let unlock;
    const previous = this.queue;
    this.queue = new Promise((resolve) => { unlock = resolve; });
    await previous;
    let pending = this.row ? structuredClone(this.row) : undefined;
    let pendingBackups = this.backups.map(row => ({...row,snapshot:Buffer.from(row.snapshot)}));
    let schemaTransaction = false;
    if (pending?.snapshot) pending.snapshot = Buffer.from(pending.snapshot);
    return {
      query: async (sql, values) => {
        if (sql === 'BEGIN' || sql.startsWith('SET LOCAL') || sql === 'ROLLBACK') return { rows: [] };
        if (sql.startsWith('SELECT pg_advisory_xact_lock')) return { rows: [] };
        if (sql.startsWith('CREATE TABLE')) { schemaTransaction = true; return { rows: [] }; }
        if (sql.startsWith('INSERT INTO oficina_workspace_backups')) {
          const date = new Intl.DateTimeFormat('en-CA', {timeZone:'America/Sao_Paulo'}).format(new Date());
          if (!pendingBackups.some(b=>b.workspaceId===values[0]&&b.date===date)) pendingBackups.push({id:String(pendingBackups.length+1),workspaceId:values[0],date,snapshot:Buffer.from(values[1]),checksum:values[2],bytes:values[3],revision:values[4],createdAt:new Date().toISOString()});
          return {rows:[]};
        }
        if (sql.startsWith('DELETE FROM oficina_workspace_backups')) return {rows:[]};
        if (sql.startsWith('INSERT INTO oficina_workspaces')) { pending ||= { snapshot: null, checksum: null, revision: 0 }; return { rows: [] }; }
        if (sql.startsWith('SELECT snapshot')) return { rows: [pending] };
        if (sql.startsWith('UPDATE oficina_workspaces')) { pending = { snapshot: Buffer.from(values[1]), checksum: values[2], bytes: values[3], revision: pending.revision + 1 }; return { rows: [] }; }
        if (sql === 'COMMIT') {
          if (schemaTransaction) return { rows: [] };
          if (this.failCommit) { const error = new Error('Injected commit failure'); error.code = 'TEST_COMMIT_FAILURE'; throw error; }
          await new Promise((resolve) => setTimeout(resolve, 10));
          this.row = pending; this.backups = pendingBackups; this.commits++; return { rows: [] };
        }
        throw new Error(`Unexpected client query: ${sql}`);
      },
      release: unlock
    };
  }
}

test('cloud configuration fails closed, enforces exact origins and binds sessions to workspace/password', () => {
  assert.throws(() => readCloudConfig({}), /DATABASE_URL/);
  assert.throws(() => readCloudConfig({ ...environment, OFICINA_PUBLIC_ORIGIN: 'http://oficina.example' }), /HTTPS/);
  const request = { method: 'POST', headers: { host: 'oficina.example', origin: 'https://oficina.example', 'sec-fetch-site': 'same-origin' } };
  assert.equal(isCloudOriginAllowed(request, config), true);
  assert.equal(isCloudOriginAllowed({ ...request, headers: { ...request.headers, host: 'evil.example' } }, config), false);
  assert.equal(isCloudOriginAllowed({ ...request, headers: { ...request.headers, origin: 'https://sibling.oficina.example' } }, config), false);
  assert.equal(isCloudOriginAllowed({ ...request, headers: { host: 'oficina.example' } }, config), false);
  const now = Date.now(), token = createSession(config, now);
  assert.equal(verifySession(token, config, now), true);
  assert.equal(verifySession(token + 'tampered', config, now), false);
  assert.equal(verifySession(token, { ...config, password: 'changed-password' }, now), false);
  assert.equal(verifySession(token, { ...config, workspaceId: 'another-shop' }, now), false);
  assert.equal(verifySession(token, config, now + 13 * 3600_000), false);
});

test('workspace snapshot preserves actual SQLite and attachments; rejects traversal and corruption before writing', async (t) => {
  const source = await temp(t), restored = await temp(t), rejected = await temp(t);
  const store = createStore(source);
  store.save('customers', { name: 'Persistência na nuvem' });
  const attachments = createAttachmentService(store, source);
  const image = await attachments.upload(png, 'peça.png');
  store.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)'); store.close();
  const snapshot = await packWorkspace(source);
  await unpackWorkspace(snapshot.data, restored);
  const recovered = createStore(restored);
  assert.equal(recovered.list('customers')[0].name, 'Persistência na nuvem');
  assert.deepEqual((await createAttachmentService(recovered, restored).content(image.id)).buffer, png);
  recovered.close();
  const malicious = JSON.parse(gunzipSync(snapshot.data).toString('utf8'));
  malicious.files[1].path = '../outside.png';
  await assert.rejects(unpackWorkspace(gzipSync(JSON.stringify(malicious)), rejected), /Manifesto/);
  const broken = JSON.parse(gunzipSync(snapshot.data).toString('utf8'));
  broken.files[0].sha256 = '0'.repeat(64);
  await assert.rejects(unpackWorkspace(gzipSync(JSON.stringify(broken)), rejected), /integridade/);
});

test('workspace mutations survive a fresh instance, serialize concurrent operations, and roll back on errors', async (t) => {
  const pool = new MemoryPool();
  const update = (commit = true) => withCloudWorkspace(pool, 'shop', async (directory) => {
    const store = createStore(directory);
    const value = (store.getSetting('counter') || 0) + 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    store.setSetting('counter', value);
    store.close();
    return { commit, value };
  });
  await Promise.all([update(), update(), update()]);
  assert.equal((await update(false)).value, 4);
  assert.equal((await update()).value, 4);
  pool.failCommit = true;
  await assert.rejects(update(), /commit failure/);
  pool.failCommit = false;
  assert.equal((await update()).value, 5);
  assert.equal(pool.backups.length, 1, 'one pre-change snapshot is preserved per calendar day');
  const recoveredDir = await temp(t);
  await unpackWorkspace(pool.backups[0].snapshot, recoveredDir);
  const recovered = createStore(recoveredDir);
  assert.equal(recovered.getSetting('counter'), 1, 'backup holds the earlier version, independent of later commits');
  recovered.close();
});

function minimalApp({ dataDir }) {
  const app = express(), store = createStore(dataDir);
  app.locals.store = store;
  app.use(express.json());
  registerAttachmentRoutes(app, store, dataDir);
  app.get('/api/test', (_req, res) => res.json({ count: store.getSetting('count') || 0 }));
  app.post('/api/test', (req, res) => { store.setSetting('count', (store.getSetting('count') || 0) + 1); res.status(req.body?.fail ? 400 : 201).json({ saved: !req.body?.fail }); });
  app.use((error, _req, res, _next) => res.status(error.status || 400).json({ error: error.message }));
  return app;
}

test('HTTP authentication protects data and response is released only after durable commit', async (t) => {
  const pool = new MemoryPool();
  const app = express();
  const httpEnvironment = { ...environment };
  app.use(createCloudHandler(minimalApp, { env: httpEnvironment, pool }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  httpEnvironment.OFICINA_PUBLIC_ORIGIN = `https://127.0.0.1:${server.address().port}`;
  const headers = { Origin: httpEnvironment.OFICINA_PUBLIC_ORIGIN, 'Content-Type': 'application/json' };
  let response = await fetch(`${url}/api/test`, { headers });
  assert.equal(response.status, 401); assert.equal(pool.commits, 0);
  response = await fetch(`${url}/api/auth/login`, { method: 'POST', headers, body: JSON.stringify({ password: environment.OFICINA_APP_PASSWORD }) });
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly; Secure; SameSite=Strict/);
  headers.Cookie = cookie.split(';')[0];
  response = await fetch(`${url}/api/test`, { method: 'POST', headers, body: '{}' });
  assert.equal(response.status, 201); assert.equal(pool.commits, 1, 'the client must not receive success before COMMIT');
  response = await fetch(`${url}/api/test`, { headers });
  assert.equal((await response.json()).count, 1);
  response = await fetch(`${url}/api/test`, { method: 'POST', headers, body: '{"fail":true}' });
  assert.equal(response.status, 400);
  response = await fetch(`${url}/api/test`, { headers });
  assert.equal((await response.json()).count, 1, 'failed HTTP operation must roll back');
  pool.failCommit = true;
  response = await fetch(`${url}/api/test`, { method: 'POST', headers, body: '{}' });
  assert.equal(response.status, 503);
  pool.failCommit = false;
  response = await fetch(`${url}/api/test`, { headers });
  assert.equal((await response.json()).count, 1);
  response = await fetch(`${url}/api/test`, { method: 'POST', headers: { ...headers, Origin: 'https://evil.example' }, body: '{}' });
  assert.equal(response.status, 403);
  const form = new FormData();
  form.append('file', new Blob([png], { type: 'image/png' }), 'peca.png');
  response = await fetch(`${url}/api/attachments`, { method: 'POST', headers: { Origin: headers.Origin, Cookie: headers.Cookie }, body: form });
  assert.equal(response.status, 201, await response.clone().text());
  const uploaded = await response.json();
  response = await fetch(`${url}${uploaded.url}`, { headers });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
  response = await fetch(`${url}${uploaded.url}`, { headers: { Origin: headers.Origin } });
  assert.equal(response.status, 401);
  for (let attempt = 0; attempt < 9; attempt++) {
    response = await fetch(`${url}/api/auth/login`, { method: 'POST', headers, body: '{"password":"incorrect"}' });
    assert.equal(response.status, attempt < 8 ? 401 : 429);
  }
});

test('images validate actual content, keep private metadata and survive the cloud response boundary', async (t) => {
  assert.deepEqual(inspectImage(png), { mimeType: 'image/png', extension: 'png', width: 1, height: 1 });
  assert.throws(() => inspectImage(Buffer.from('<svg onload="alert(1)"></svg>')), /Formato inválido/);
  assert.throws(() => inspectImage(png.subarray(0, 35)), /incompleta/);
  const directory = await temp(t), store = createStore(directory);
  const service = createAttachmentService(store, directory);
  const first = await service.upload(png, '../../foto.png');
  const duplicate = await service.upload(png, 'outra.png');
  assert.equal(first.name, 'foto.png'); assert.equal(duplicate.id, first.id);
  assert.equal('filename' in first, false);
  assert.equal((await service.resolveAttachments([first.id]))[0].dataUrl, `data:image/png;base64,${png.toString('base64')}`);
  await assert.rejects(service.resolveAttachments([first.id, first.id]), /diferentes/);
  await assert.rejects(service.content('../secret'), /inválida/);
  store.close();
});

test('full application keeps intake, stock and PDF across fresh cloud app instances', async (t) => {
  const pool = new MemoryPool(), env = { ...environment };
  const app = express();
  app.use(createCloudHandler(createApp, { env, pool }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  env.OFICINA_PUBLIC_ORIGIN = `https://127.0.0.1:${server.address().port}`;
  const headers = { Origin: env.OFICINA_PUBLIC_ORIGIN, 'Content-Type': 'application/json' };
  let response = await fetch(`${url}/api/auth/login`, { method: 'POST', headers, body: JSON.stringify({ password: env.OFICINA_APP_PASSWORD }) });
  assert.equal(response.status, 200);
  headers.Cookie = response.headers.get('set-cookie').split(';')[0];
  const post = async (path, body) => {
    const response = await fetch(`${url}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
    const data = await response.json();
    assert.ok(response.ok, JSON.stringify(data));
    return data;
  };
  const mechanic = await post('/api/mechanics', { name: 'Carlos da prévia', commission: { productPercent: 5, servicePercent: 10 } });
  const part = await post('/api/inventory', { sku: 'CLOUD-OIL', name: 'Óleo de teste', quantity: 5, cost: 10, salePrice: 20 });
  const intake = await post('/api/operations/intake', { requestId: 'cloud-intake-test', customer: { name: 'Cliente da prévia' }, mechanic: { id: mechanic.id }, items: [
    { kind: 'part', inventoryId: part.id, description: 'Óleo de teste', quantity: 1, unitPrice: 20 },
    { kind: 'service', description: 'Troca de óleo', quantity: 1, unitPrice: 120 }
  ] });
  assert.equal(intake.summary.totalCommission, 13);
  response = await fetch(`${url}/api/state`, { headers });
  const state = await response.json();
  assert.equal(state.orders.length, 1); assert.equal(state.inventory[0].quantity, 5);
  assert.equal(state.inventory[0].reservedQuantity, 1);
  response = await fetch(`${url}${intake.pdfUrl}`, { headers });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/pdf/);
  const pdf = Buffer.from(await response.arrayBuffer());
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  await post(`/api/orders/${intake.order.id}/status`, { status: 'completed' });
  response = await fetch(`${url}/api/state`, { headers });
  const complete = await response.json();
  assert.equal(complete.inventory[0].quantity, 4);
  assert.equal(complete.orders[0].status, 'completed');
});

test('named cloud sessions, revocation, integration tokens and daily backup pass the real HTTP boundary', async (t) => {
  const pool = new MemoryPool(), env = { ...environment };
  const app = express(); app.use(createCloudHandler(createApp, { env, pool }));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  env.OFICINA_PUBLIC_ORIGIN = `https://127.0.0.1:${server.address().port}`;
  const base = { Origin: env.OFICINA_PUBLIC_ORIGIN, 'Content-Type': 'application/json' };
  const call = (path, body, headers = {}) => fetch(url + path, { method: body ? 'POST' : 'GET', headers: { ...base, ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
  let response = await call('/api/auth/login', { password: env.OFICINA_APP_PASSWORD });
  const master = { Cookie: response.headers.get('set-cookie').split(';')[0] };
  response = await call('/api/platform/users', { name: 'Consulta protegida', email: 'consulta@example.invalid', password: 'teste-individual-123', role: 'viewer', active: true }, master);
  assert.equal(response.status, 201); const member = await response.json();
  response = await call('/api/auth/login', { email: member.email, password: 'teste-individual-123' });
  assert.equal(response.status, 200); assert.match(response.headers.get('set-cookie'), /^__Host-oficina_user=/);
  const named = { Cookie: response.headers.get('set-cookie').split(';')[0] };
  response = await call('/api/auth/session', null, named); assert.equal((await response.json()).user.role, 'viewer');
  response = await call('/api/state', null, named); assert.equal(response.status, 200); assert.equal((await response.json()).access.user.email, member.email);
  response = await call('/api/customers', { name: 'Não deve ser gravado' }, named); assert.equal(response.status, 403);
  response = await fetch(url + '/api/platform/users/' + member.id, { method: 'PATCH', headers: { ...base, ...master }, body: JSON.stringify({ active: false }) }); assert.equal(response.status, 200);
  response = await call('/api/state', null, named); assert.equal(response.status, 401);
  response = await call('/api/platform/tokens', { name: 'API de teste', scopes: ['read'] }, master); assert.equal(response.status, 201); const credential = await response.json();
  const bearer = { Authorization: `Bearer ${credential.token}` };
  response = await call('/api/v1/catalog', null, bearer); assert.equal(response.status, 200);
  response = await call('/api/v1/customers', { name: 'Sem permissão' }, bearer); assert.equal(response.status, 403);
  response = await call(`/api/platform/tokens/${credential.id}/revoke`, {}, master); assert.equal(response.status, 200);
  response = await call('/api/v1/catalog', null, bearer); assert.equal(response.status, 401);
  response = await call('/api/maintenance/backups', null, master); const history = await response.json(); assert.equal(history.automatic, true); assert.equal(history.backups.length, 1);
  response = await call(`/api/maintenance/backups/${history.backups[0].id}/download`, null, master); assert.equal(response.status, 200);
  const snapshot = Buffer.from(await response.arrayBuffer()); assert.equal(JSON.parse(gunzipSync(snapshot)).version, 1);
});

test('real PostgreSQL serializes fresh-workspace operations and preserves rollback', { skip: !process.env.OFICINA_TEST_DATABASE_URL }, async () => {
  const { Pool } = await import('pg');
  const pool = new Pool({ connectionString: process.env.OFICINA_TEST_DATABASE_URL, max: 5 });
  const workspace = `test_${randomUUID().replaceAll('-', '')}`;
  const update = (commit = true) => withCloudWorkspace(pool, workspace, async (directory) => {
    const store = createStore(directory);
    const count = (store.getSetting('test-counter') || 0) + 1;
    store.setSetting('test-counter', count);
    store.close();
    return { count, commit };
  });
  try {
    await Promise.all([update(), update(), update(), update()]);
    assert.equal((await update(false)).count, 5);
    assert.equal((await update()).count, 5);
    const check = await pool.query('SELECT revision,bytes FROM oficina_workspaces WHERE id=$1', [workspace]);
    assert.ok(Number(check.rows[0].revision) >= 5);
    assert.ok(Number(check.rows[0].bytes) > 0);
  } finally {
    await pool.query('DELETE FROM oficina_workspace_backups WHERE workspace_id=$1', [workspace]);
    await pool.query('DELETE FROM oficina_workspaces WHERE id=$1', [workspace]);
    await pool.end();
  }
});

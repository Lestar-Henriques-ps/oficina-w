import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac, randomUUID } from 'node:crypto';
import express from 'express';
import { createApp } from '../server/main.mjs';
import { readUserSession } from '../server/platform.mjs';

const password = 'Senha somente para o teste 123!';
const secret = 'session-platform-tests-with-more-than-32-characters';
async function fixture(t, { cloud = true } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'oficina-platform-'));
  const app = createApp({ dataDir, cloud, sessionSecret: secret });
  const outer = express();
  // This header is a fixture-only substitute for the already authenticated cloud gateway.
  outer.use((req, _res, next) => { if (cloud && req.headers['x-platform-test-master'] === 'fixture') req.oficinaMaster = true; next(); });
  outer.use(app);
  const server = await new Promise(resolve => { const active = outer.listen(0, '127.0.0.1', () => resolve(active)); });
  const store = app.locals.store, origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => { await new Promise(resolve => server.close(resolve)); store.close(); rmSync(dataDir, { recursive: true, force: true }); });
  async function request(path, { method = 'GET', body, cookie, master = false, token, headers = {}, form } = {}) {
    const response = await fetch(origin + path, { method, headers: { ...(master ? { 'x-platform-test-master': 'fixture' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: form || (body === undefined ? undefined : JSON.stringify(body)), redirect: 'error' });
    const raw = await response.text();
    const cookies = response.headers.getSetCookie();
    return { status: response.status, headers: response.headers, raw, body: response.headers.get('content-type')?.includes('json') && raw ? JSON.parse(raw) : raw, cookies, cookie: cookies.find(value => value.startsWith(cloud ? '__Host-oficina_user=' : 'oficina_user_local='))?.split(';')[0] };
  }
  async function member(role, suffix = role) {
    const email = `${suffix}@example.test`;
    const saved = await request('/api/platform/users', { method: 'POST', master: true, body: { name: `Teste ${suffix}`, email, role, active: true, password } });
    assert.equal(saved.status, 201, saved.raw);
    const login = await request('/api/auth/login', { method: 'POST', body: { email, password } });
    assert.equal(login.status, 200, login.raw);
    return { ...saved.body, cookie: login.cookie, login };
  }
  return { dataDir, store, request, member };
}

test('local bootstrap requires a first active administrator and never reopens after users exist', async t => {
  const { request, store } = await fixture(t, { cloud: false });
  const initial = await request('/api/auth/session');
  assert.equal(initial.body.bootstrap, true); assert.equal(initial.body.required, false); assert.equal(initial.body.user.role, 'admin');
  const input = { name: 'Administrador local', email: 'local@example.test', role: 'operator', active: true, password };
  assert.equal((await request('/api/platform/users', { method: 'POST', body: input })).status, 400);
  assert.equal((await request('/api/platform/users', { method: 'POST', body: { ...input, role: 'admin', active: false } })).status, 400);
  assert.equal(store.raw.prepare('SELECT COUNT(*) AS n FROM platform_users').get().n, 0);
  const created = await request('/api/platform/users', { method: 'POST', body: { ...input, role: 'admin' } });
  assert.equal(created.status, 201, created.raw); assert.ok(created.cookie);
  assert.match(created.cookies[0], /HttpOnly; SameSite=Strict/);
  assert.equal(created.body.passwordHash, undefined); assert.equal(created.body.version, undefined);
  assert.equal((await request('/api/state')).status, 401);
  const session = await request('/api/auth/session');
  assert.equal(session.body.required, true); assert.equal(session.body.authenticated, false); assert.equal(session.body.bootstrap, false);
  assert.equal((await request('/api/state', { cookie: created.cookie })).status, 200);
  const renamed = await request(`/api/platform/users/${created.body.id}`, { cookie: created.cookie, method: 'PATCH', body: { name: 'Administrador atualizado' } });
  assert.equal(renamed.status, 200, renamed.raw); assert.ok(renamed.cookie); assert.notEqual(renamed.cookie, created.cookie);
  assert.equal((await request('/api/state', { cookie: created.cookie })).status, 401);
  assert.equal((await request('/api/state', { cookie: renamed.cookie })).status, 200);
  assert.equal((await request(`/api/platform/users/${created.body.id}`, { cookie: renamed.cookie, method: 'PATCH', body: { role: 'viewer' } })).status, 400);
  const logout = await request('/api/auth/logout', { method: 'POST', cookie: renamed.cookie });
  assert.equal(logout.status, 200); assert.match(logout.cookies[0], /^oficina_user_local=;.*Max-Age=0$/);
  const row = store.raw.prepare('SELECT data FROM platform_users WHERE id=?').get(created.body.id), inactive = { ...JSON.parse(row.data), active: false };
  store.raw.prepare('UPDATE platform_users SET data=? WHERE id=?').run(JSON.stringify(inactive), inactive.id);
  assert.equal((await request('/api/auth/session')).body.required, true);
  assert.equal((await request('/api/auth/session')).body.bootstrap, false);
  assert.equal((await request('/api/state', { cookie: renamed.cookie })).status, 401);
  assert.equal((await request('/api/platform/users', { method: 'POST', body: { ...input, role: 'admin' } })).status, 401);
});

test('named cloud sessions revoke on user changes, resist tampering and clear old master identity at login', async t => {
  const { request, member } = await fixture(t);
  assert.equal((await request('/api/state')).status, 401);
  const manager = await member('manager');
  assert.match(manager.login.cookies[0], /HttpOnly; Secure; SameSite=Strict/);
  assert.ok(manager.login.cookies.some(value => /^__Host-oficina_session=;.*Max-Age=0$/.test(value)));
  assert.equal(manager.login.body.user.passwordHash, undefined);
  const session = readUserSession({ headers: { cookie: manager.cookie } }, secret);
  assert.equal(session.id, manager.id);
  assert.equal(readUserSession({ headers: { cookie: manager.cookie + 'x' } }, secret), null);
  assert.equal(readUserSession({ headers: { cookie: manager.cookie } }, secret, Date.now() + 13 * 3600_000), null);
  const forgedBody = Buffer.from(JSON.stringify({ ...session, exp: String(session.exp) })).toString('base64url');
  const invalidTypedCookie = `__Host-oficina_user=${forgedBody}.${createHmac('sha256', secret).update(forgedBody).digest('base64url')}`;
  assert.equal(readUserSession({ headers: { cookie: invalidTypedCookie } }, secret), null);
  assert.equal((await request('/api/platform/users', { cookie: manager.cookie })).status, 403);
  assert.equal((await request('/api/platform/tokens', { cookie: manager.cookie, method: 'POST', body: { name: 'Indevida' } })).status, 403);
  const duplicate = await request('/api/platform/users', { master: true, method: 'POST', body: { name: 'Outra pessoa', email: manager.email.toUpperCase(), role: 'viewer', password } });
  assert.equal(duplicate.status, 409);
  const updated = await request(`/api/platform/users/${manager.id}`, { master: true, method: 'PATCH', body: { role: 'viewer' } });
  assert.equal(updated.status, 200, updated.raw);
  assert.equal((await request('/api/state', { cookie: manager.cookie })).status, 401);
  const relogin = await request('/api/auth/login', { method: 'POST', body: { email: manager.email, password } });
  assert.equal(relogin.body.user.role, 'viewer');
  assert.equal((await request('/api/state', { cookie: relogin.cookie })).status, 200);
  assert.equal((await request('/api/state', { master: true })).body.access.user.role, 'admin', 'the authenticated cloud owner remains a recovery path');
});

test('login limits failed attempts and a valid login resets a completed limit window', async t => {
  const { request, member, store } = await fixture(t);
  const user = await member('operator', 'limite');
  for (let i = 0; i < 8; i++) assert.equal((await request('/api/auth/login', { method: 'POST', body: { email: user.email, password: 'senha errada' } })).status, 401);
  assert.equal((await request('/api/auth/login', { method: 'POST', body: { email: user.email, password } })).status, 429);
  store.raw.prepare('UPDATE platform_attempts SET started_at=?').run(Date.now() - 901000);
  assert.equal((await request('/api/auth/login', { method: 'POST', body: { email: user.email, password } })).status, 200);
  assert.equal(store.raw.prepare('SELECT COUNT(*) AS n FROM platform_attempts').get().n, 0);
});

test('operator permissions hold across aliases, assistant proposals and workshop configuration while execution stays usable', async t => {
  const { request, member, store } = await fixture(t), operator = await member('operator');
  const blocked = [
    ['GET', '/api/business/state'], ['GET', '/api/BUSINESS/state'], ['GET', '/api/records'], ['GET', '/api/invoices'],
    ['GET', '/api/export/%72ecords'], ['GET', '/api/workbooks/export/records'], ['GET', '/api/export/invoices'], ['GET', '/api/invoices/example/export'],
    ['POST', '/api/orders/example/invoice'], ['GET', '/api/chat'], ['POST', '/api/chat'], ['POST', '/api/actions/example/confirm'], ['POST', '/api/actions/example/cancel'],
    ['PATCH', '/api/SETTINGS'], ['PATCH', '/api/operations/settings'], ['PATCH', '/api/workshop/settings'], ['POST', '/api/workshop/checklist-templates'],
    ['POST', '/api/workshop/labor-rates'], ['POST', '/api/workshop/service-times'], ['POST', '/api/workshop/similar-groups'], ['POST', '/api/workshop/label-templates'],
    ['POST', '/api/workshop/custom-fields'], ['POST', '/api/workshop/store-products'], ['POST', '/api/workshop/store-orders/example/status']
  ];
  for (const [method, path] of blocked) {
    const result = await request(path, { method, cookie: operator.cookie, ...(method === 'GET' ? {} : { body: {} }) });
    assert.equal(result.status, 403, `${method} ${path}: ${result.raw}`);
  }
  const customer = await request('/api/customers', { method: 'POST', cookie: operator.cookie, body: { name: 'Atendimento operacional' } });
  assert.equal(customer.status, 201, customer.raw);
  const quote = store.save('quotes', { customerId: customer.body.id, items: [{ kind: 'service', description: 'Serviço', quantity: 1, unitPrice: 100 }] });
  store.approveQuote(quote.id); const order = store.convertQuote(quote.id);
  const moved = await request(`/api/workshop/orders/${order.id}/floor`, { method: 'PATCH', cookie: operator.cookie, body: { stage: 'diagnosis' } });
  assert.equal(moved.status, 200, moved.raw); assert.equal(moved.body.stage, 'diagnosis');
  store.save('records', { date: '2026-01-01', description: 'Financeiro reservado', amount: 987, type: 'income' });
  store.addChat('assistant', 'Mensagem financeira reservada');
  store.addActivity('finance_title', 'Título financeiro reservado', { total: 987 });
  store.addActivity('assistant', 'Proposta reservada', 'Dados financeiros');
  const state = await request('/api/state', { cookie: operator.cookie });
  assert.deepEqual(state.body.records, []); assert.deepEqual(state.body.invoices, []); assert.deepEqual(state.body.chatMessages, []); assert.deepEqual(state.body.proposals, []);
  assert.deepEqual(Object.keys(state.body.business), ['branches']); assert.equal(state.body.dashboard.cashBalance, 0);
  assert.equal(state.body.access.users.length, 0); assert.ok(state.body.customers.some(row => row.id === customer.body.id));
  assert.equal(state.body.activities.some(row => row.title.includes('reservad') || row.detail?.collection === 'records'), false);
  const activities = await request('/api/activities', { cookie: operator.cookie });
  assert.equal(activities.body.some(row => row.type === 'finance_title' || row.type === 'assistant' || row.detail?.collection === 'records'), false);
});

test('financial workbooks including old imports are inaccessible to operators through every workbook route', async t => {
  const { request, member, store } = await fixture(t), operator = await member('operator');
  const create = async (name, template = 'blank') => {
    const result = await request('/api/workbooks/create', { master: true, method: 'POST', body: { name, template, rows: 0 } });
    assert.equal(result.status, 201, result.raw); return result.body.workbook;
  };
  const financial = await create('Registros protegidos', 'records'), general = await create('Produtos disponíveis', 'inventory'), legacy = await create('Planilha antiga');
  store.raw.prepare('INSERT INTO wb_imports(signature,workbook_id,target,sheet,created_at,result_json) VALUES(?,?,?,?,?,?)').run(randomUUID(), legacy.id, 'records', 'Planilha 1', new Date().toISOString(), '{}');
  for (const workbook of [financial, legacy]) {
    for (const suffix of ['', '/download', '/download?version=1', '/versions']) assert.equal((await request(`/api/workbooks/${workbook.id}${suffix}`, { cookie: operator.cookie })).status, 403);
    for (const [method, suffix] of [['PATCH', 'cell'], ['POST', 'structure'], ['POST', 'preview'], ['POST', 'import']]) assert.equal((await request(`/api/workbooks/${workbook.id}/${suffix}`, { method, cookie: operator.cookie, body: {} })).status, 403);
  }
  for (const suffix of ['preview', 'import']) assert.equal((await request(`/api/workbooks/${general.id}/${suffix}`, { method: 'POST', cookie: operator.cookie, body: { target: 'records' } })).status, 403);
  assert.equal((await request('/api/workbooks/create', { method: 'POST', cookie: operator.cookie, body: { name: 'Restrita', template: 'records' } })).status, 403);
  assert.equal((await request('/api/workbooks/create', { method: 'POST', cookie: operator.cookie, body: { name: 'Cabeçalhos financeiros', headers: ['Data', 'Descrição', 'Valor'] } })).status, 403);
  assert.equal((await request(`/api/workbooks/${general.id}/structure`, { method: 'POST', cookie: operator.cookie, body: { action: 'addSheet', name: 'Financeiro', template: 'records' } })).status, 403);
  assert.equal((await request(`/api/workbooks/${general.id}`, { cookie: operator.cookie })).status, 200);
  const list = await request('/api/workbooks', { cookie: operator.cookie });
  assert.deepEqual(list.body.workbooks.map(row => row.id), [general.id]);
  const state = await request('/api/state', { cookie: operator.cookie });
  assert.deepEqual(state.body.workbooks.map(row => row.id), [general.id]);
  const before = store.raw.prepare('SELECT COUNT(*) AS n FROM wb_workbooks').get().n;
  const form = new FormData(); form.set('file', new Blob(['Data;Descrição;Valor\n01/01/2026;Entrada;100'], { type: 'text/csv' }), 'financeiro.csv');
  const upload = await request('/api/workbooks', { method: 'POST', cookie: operator.cookie, form });
  assert.equal(upload.status, 403, upload.raw); assert.equal(store.raw.prepare('SELECT COUNT(*) AS n FROM wb_workbooks').get().n, before);
});

test('finance can settle storefront delivery; viewer can render labels without gaining mutation or assistant access', async t => {
  const { request, member, store } = await fixture(t), finance = await member('finance'), viewer = await member('viewer');
  const item = store.save('inventory', { sku: 'READ-01', name: 'Produto para retirada', quantity: 5, salePrice: 30, cost: 10 });
  const template = await request('/api/workshop/label-templates', { master: true, method: 'POST', body: { name: 'Etiqueta', widthMm: 50, heightMm: 30, fields: ['name', 'sku', 'salePrice'] } });
  assert.equal(template.status, 201, template.raw);
  const label = await request('/api/workshop/labels/pdf', { cookie: viewer.cookie, method: 'POST', body: { templateId: template.body.id, inventoryIds: [item.id], copies: 1 } });
  assert.equal(label.status, 200, label.raw); assert.match(label.headers.get('content-type'), /application\/pdf/);
  assert.equal((await request('/api/customers', { method: 'POST', cookie: viewer.cookie, body: { name: 'Não autorizado' } })).status, 403);
  for (const cookie of [finance.cookie, viewer.cookie]) {
    assert.equal((await request('/api/chat', { cookie })).status, 403);
    assert.equal((await request('/api/actions/example/confirm', { method: 'POST', cookie, body: {} })).status, 403);
    assert.equal((await request('/api/operations/settings', { method: 'PATCH', cookie, body: {} })).status, 403);
  }
  assert.equal((await request('/api/workshop/settings', { method: 'PATCH', cookie: finance.cookie, body: {} })).status, 403);
  assert.equal((await request('/api/workshop/timers', { method: 'POST', cookie: finance.cookie, body: {} })).status, 403);
  assert.equal((await request('/api/workshop/settings', { master: true, method: 'PATCH', body: { storefront: { enabled: true } } })).status, 200);
  assert.equal((await request('/api/workshop/store-products', { master: true, method: 'POST', body: { inventoryId: item.id, title: item.name, price: 30, published: true } })).status, 200);
  const placed = await request('/api/public/shop-orders', { method: 'POST', body: { requestId: randomUUID(), customer: { name: 'Retirada de teste', phone: '11912345678' }, items: [{ inventoryId: item.id, quantity: 1 }] } });
  assert.equal(placed.status, 201, placed.raw);
  const fulfilled = await request(`/api/workshop/store-orders/${placed.body.id}/status`, { method: 'POST', cookie: finance.cookie, body: { status: 'fulfilled' } });
  assert.equal(fulfilled.status, 200, fulfilled.raw); assert.ok(fulfilled.body.saleId);
  assert.equal(store.get('inventory', item.id).quantity, 4);
  const state = await request('/api/state', { cookie: finance.cookie });
  assert.equal(state.body.business.titles[0].remaining, 30); assert.equal(state.body.business.insights.dre.revenue, 30);
  assert.deepEqual(state.body.chatMessages, []); assert.deepEqual(state.body.proposals, []);
});

test('integration credentials are scoped and revocable; customer, order and stock writes are atomic and idempotent', async t => {
  const { request, store } = await fixture(t);
  const makeToken = async scopes => { const response = await request('/api/platform/tokens', { master: true, method: 'POST', body: { name: 'Integração de teste', scopes } }); assert.equal(response.status, 201, response.raw); return response.body; };
  const read = await makeToken(['read']), write = await makeToken(['read', 'write']), second = await makeToken(['read', 'write']);
  const listed = await request('/api/platform/tokens', { master: true });
  assert.equal(listed.body.tokens.some(token => token.token || token.digest), false);
  const stored = store.raw.prepare('SELECT digest,data FROM platform_tokens WHERE id=?').get(write.id);
  assert.notEqual(stored.digest, write.token); assert.equal(stored.data.includes(write.token), false);
  assert.equal((await request('/api/v1/catalog', { master: true })).status, 401);
  assert.equal((await request('/api/v1/catalog', { token: read.token })).status, 200);
  assert.equal((await request('/api/v1/catalog', { token: read.token, method: 'HEAD' })).status, 200);
  assert.equal((await request('/api/v1/customers', { token: read.token, method: 'POST', body: { name: 'Sem permissão' } })).status, 403);
  assert.equal((await request('/api/state', { token: write.token })).status, 401);
  assert.equal((await request('/api/v1/customers', { token: write.token, method: 'POST', body: { name: 'Sem chave de repetição' } })).status, 400);
  const headers = { 'Idempotency-Key': 'shared-key-for-test' }, payload = { name: 'Cliente da API', phone: '11999999999' };
  const created = await request('/api/v1/customers', { token: write.token, method: 'POST', headers, body: payload });
  assert.equal(created.status, 201, created.raw);
  const retry = await request('/api/v1/customers', { token: write.token, method: 'POST', headers, body: { phone: payload.phone, name: payload.name } });
  assert.equal(retry.body.id, created.body.id);
  assert.equal((await request('/api/v1/customers', { token: write.token, method: 'POST', headers, body: { name: 'Alterado' } })).status, 409);
  const independent = await request('/api/v1/customers', { token: second.token, method: 'POST', headers, body: { name: 'Outra integração' } });
  assert.equal(independent.status, 201); assert.notEqual(independent.body.id, created.body.id);
  const orderInput = { customer: { id: created.body.id }, items: [{ kind: 'service', description: 'Serviço pela API', quantity: 1, unitPrice: 100 }], branchId: 'main' };
  const order = await request('/api/v1/orders', { token: write.token, method: 'POST', headers, body: orderInput });
  assert.equal(order.status, 201, order.raw);
  assert.equal((await request('/api/v1/orders', { token: write.token, method: 'POST', headers, body: orderInput })).body.order.id, order.body.order.id);
  assert.equal(store.list('orders').length, 1); assert.equal(store.list('customers').length, 2);
  const item = store.save('inventory', { sku: 'API-STOCK', name: 'Produto pela API', quantity: 0, salePrice: 30 });
  const receiptInput = { inventoryId: item.id, quantity: 2, unitCost: 12, branchId: 'main' };
  const receipt = await request('/api/v1/stock/receive', { token: write.token, method: 'POST', headers, body: receiptInput });
  assert.equal(receipt.status, 200, receipt.raw);
  assert.equal((await request('/api/v1/stock/receive', { token: write.token, method: 'POST', headers, body: receiptInput })).body.item.quantity, 2);
  assert.equal((await request('/api/v1/stock/receive', { token: write.token, method: 'POST', headers, body: { ...receiptInput, quantity: 3 } })).status, 409);
  assert.equal(store.get('inventory', item.id).quantity, 2);
  const badHeaders = { 'Idempotency-Key': 'fixable-order' };
  assert.equal((await request('/api/v1/orders', { token: write.token, method: 'POST', headers: badHeaders, body: { customer: { name: 'Cliente não persistido' }, items: [{ kind: 'service', quantity: 0, description: 'Inválido', unitPrice: 1 }] } })).status, 400);
  assert.equal(store.list('customers').length, 2);
  assert.equal((await request('/api/v1/orders', { token: write.token, method: 'POST', headers: badHeaders, body: orderInput })).status, 201);
  const expiryRow = store.raw.prepare('SELECT data FROM platform_tokens WHERE id=?').get(read.id), expired = { ...JSON.parse(expiryRow.data), expiresAt: '2000-01-01T00:00:00.000Z' };
  store.raw.prepare('UPDATE platform_tokens SET data=? WHERE id=?').run(JSON.stringify(expired), read.id);
  assert.equal((await request('/api/v1/catalog', { token: read.token })).status, 401);
  assert.equal((await request(`/api/platform/tokens/${write.id}/revoke`, { master: true, method: 'POST', body: {} })).status, 200);
  assert.equal((await request('/api/v1/catalog', { token: write.token })).status, 401);
});

test('plate lookup uses registered data and states provider configuration is pending without external calls', async t => {
  const { request, store } = await fixture(t);
  const customer = store.save('customers', { name: 'Veículo de teste' });
  store.save('vehicles', { customerId: customer.id, plate: 'ABC1D23', make: 'Marca de teste', model: 'Modelo de teste', year: 2020 });
  const registered = await request('/api/vehicles/lookup', { master: true, method: 'POST', body: { plate: 'abc-1d23' } });
  assert.equal(registered.status, 200, registered.raw); assert.equal(registered.body.source, 'cadastro'); assert.equal(registered.body.vehicle.model, 'Modelo de teste');
  const missing = await request('/api/vehicles/lookup', { master: true, method: 'POST', body: { plate: 'XYZ9A87' } });
  assert.equal(missing.status, 409); assert.match(missing.body.error, /credencial|provedor/);
  assert.equal((await request('/api/vehicles/lookup', { master: true, method: 'POST', body: { plate: 'não é placa' } })).status, 400);
  assert.equal((await request('/api/platform/vehicle-provider', { master: true, method: 'PATCH', body: { enabled: true } })).status, 400);
  const providerSecret = 'token-do-provedor-exclusivo-do-teste';
  const configured = await request('/api/platform/vehicle-provider', { master: true, method: 'PATCH', body: { enabled: false, token: providerSecret } });
  assert.equal(configured.status, 200); assert.equal(configured.body.hasToken, true);
  assert.equal(JSON.stringify(store.getSetting('vehicleProvider')).includes(providerSecret), false);
  assert.equal((await request('/api/state', { master: true })).raw.includes(providerSecret), false);
  const cleared = await request('/api/platform/vehicle-provider', { master: true, method: 'PATCH', body: { clearToken: true } });
  assert.equal(cleared.body.hasToken, false); assert.equal(cleared.body.enabled, false);
});

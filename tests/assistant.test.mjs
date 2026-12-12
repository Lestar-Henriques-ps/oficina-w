import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { createStore } from '../server/db.mjs';
import { registerAssistantRoutes, publicSettings, validateProviderBaseUrl, resolveProviderAddress, isPublicAddress, ASSISTANT_TOOLS } from '../server/assistant.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'willian-assistant-'));
  const store = createStore(dir);
  const routes = new Map();
  const app = Object.fromEntries(['get', 'post', 'patch'].map((method) => [method, (path, handler) => routes.set(`${method} ${path}`, handler)]));
  const assistant = registerAssistantRoutes(app, store, dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  async function request(method, path, body = {}, params = {}) {
    let status = 200; let result;
    const res = { status(value) { status = value; return this; }, json(value) { result = value; return this; } };
    const handler = routes.get(`${method} ${path}`);
    assert.ok(handler, `Route ${method} ${path} is registered`);
    await handler({ body, params }, res, (cause) => { status = cause.status || 500; result = { error: cause.message, code: cause.code }; });
    return { status, body: result };
  }
  return { dir, store, request, assistant };
}

async function mockOllama(t, responder) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({ path: req.url, headers: req.headers, body });
    await responder(req, res, body, requests.length);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { server, requests, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

const json = (res, value) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
const assistantText = (content) => ({ message: { role: 'assistant', content }, done: true });
const toolResponse = (name, args) => ({ message: { role: 'assistant', content: '', tool_calls: [{ function: { name, arguments: args } }] }, done: true });

test('local commands clearly identify no AI and do not mutate operational data', async (t) => {
  const { request, store } = fixture(t);
  store.save('inventory', { sku: 'F01', name: 'Filtro', quantity: 1, minQuantity: 3 });
  const summary = await request('post', '/api/chat', { message: 'resumo do dia' });
  assert.equal(summary.status, 200);
  assert.match(summary.body.message.content, /sem IA conectada/);
  assert.equal(summary.body.message.meta.mode, 'commands');
  const low = await request('post', '/api/chat', { message: 'estoque baixo' });
  assert.match(low.body.message.content, /Filtro/);
  assert.equal(low.body.message.meta.navigation, 'inventory');
  assert.equal(store.list('inventory')[0].quantity, 1);
  const opened = await request('post', '/api/chat', { message: 'abrir planilhas' });
  assert.equal(opened.body.message.meta.navigation, 'workbooks');
  const history = await request('get', '/api/chat');
  assert.equal(history.body.proposals.length, 0);
});

test('customer changes require confirmation and confirming twice is idempotent', async (t) => {
  const { request, store, dir } = fixture(t);
  const planned = await request('post', '/api/chat', { message: 'criar cliente Maria da Silva' });
  assert.equal(planned.status, 200);
  assert.equal(planned.body.proposal.status, 'pending');
  assert.equal(store.list('customers').length, 0);
  const typedConfirmation = await request('post', '/api/chat', { message: 'confirmo' });
  assert.match(typedConfirmation.body.message.content, /clique em Confirmar/);
  assert.equal(store.list('customers').length, 0);
  const id = planned.body.proposal.id;
  const first = await request('post', '/api/actions/:id/confirm', {}, { id });
  const second = await request('post', '/api/actions/:id/confirm', {}, { id });
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(first.body.result.id, second.body.result.id);
  assert.equal(second.body.alreadyConfirmed, true);
  assert.equal(store.list('customers').length, 1);
  assert.equal(store.list('customers')[0].name, 'Maria da Silva');
  const secondStore = createStore(dir);
  try {
    assert.equal(JSON.parse(secondStore.raw.prepare('SELECT data FROM assistant_proposals WHERE id=?').get(id).data).status, 'confirmed');
  } finally {
    secondStore.close();
  }
});

test('cancelled proposals cannot execute and unknown IDs fail safely', async (t) => {
  const { request, store } = fixture(t);
  const planned = await request('post', '/api/chat', { message: 'criar cliente João' });
  const id = planned.body.proposal.id;
  assert.equal((await request('post', '/api/actions/:id/cancel', {}, { id })).status, 200);
  assert.equal((await request('post', '/api/actions/:id/confirm', {}, { id })).status, 409);
  assert.equal((await request('post', '/api/actions/:id/confirm', {}, { id: 'unknown' })).status, 404);
  assert.equal(store.list('customers').length, 0);
});

test('quote → approval → OS → stock consumption → draft NFS-e uses actual domain validations', async (t) => {
  const { request, store } = fixture(t);
  const customer = store.save('customers', { name: 'Oficina teste' });
  const stock = store.save('inventory', { sku: 'O01', name: 'Óleo', quantity: 2, minQuantity: 1, salePrice: 30 });
  const quote = store.save('quotes', { customerId: customer.id, status: 'awaiting_approval', items: [{ kind: 'part', description: 'Óleo', quantity: 1, unitPrice: 30, inventoryId: stock.id }, { kind: 'service', description: 'Troca de óleo', quantity: 1, unitPrice: 60 }] });
  const unapproved = await request('post', '/api/chat', { message: `abrir ordem para orçamento ${quote.number}` });
  assert.equal(unapproved.status, 409);
  const approval = await request('post', '/api/chat', { message: `aprovar orçamento ${quote.number}` });
  assert.equal(approval.status, 200);
  assert.equal(store.get('quotes', quote.id).status, 'awaiting_approval');
  assert.equal((await request('post', '/api/actions/:id/confirm', {}, { id: approval.body.proposal.id })).status, 200);
  const conversion = await request('post', '/api/chat', { message: `abrir ordem para orçamento ${quote.number}` });
  assert.equal(conversion.status, 200);
  const converted = await request('post', '/api/actions/:id/confirm', {}, { id: conversion.body.proposal.id });
  assert.equal(converted.status, 200);
  const order = converted.body.result;
  assert.equal(store.list('orders').length, 1);
  assert.equal(store.get('inventory', stock.id).quantity, 2);
  const complete = await request('post', '/api/chat', { message: `concluir OS ${order.number}` });
  assert.equal(complete.status, 200);
  await request('post', '/api/actions/:id/confirm', {}, { id: complete.body.proposal.id });
  await request('post', '/api/actions/:id/confirm', {}, { id: complete.body.proposal.id });
  assert.equal(store.get('inventory', stock.id).quantity, 1);
  const prepare = await request('post', '/api/chat', { message: `preparar nota da OS ${order.number}` });
  assert.equal(prepare.status, 200);
  const invoice = await request('post', '/api/actions/:id/confirm', {}, { id: prepare.body.proposal.id });
  assert.equal(invoice.status, 200);
  assert.equal(invoice.body.result.fiscalDocument, false);
  assert.equal(invoice.body.result.serviceTotal, 60);
  assert.equal(invoice.body.result.partsExcluded, 30);
});

test('confirmation rejects a quote modified after the proposal was prepared', async (t) => {
  const { request, store } = fixture(t);
  const customer = store.save('customers', { name: 'Cliente' });
  const quote = store.save('quotes', { customerId: customer.id, items: [{ kind: 'service', description: 'Serviço', quantity: 1, unitPrice: 10 }] });
  const proposal = await request('post', '/api/chat', { message: `aprovar orçamento ${quote.number}` });
  store.save('quotes', { notes: 'Revisado após a proposta' }, quote.id);
  const confirm = await request('post', '/api/actions/:id/confirm', {}, { id: proposal.body.proposal.id });
  assert.equal(confirm.status, 409);
  assert.match(confirm.body.error, /mudou desde a proposta/);
  assert.equal(store.get('quotes', quote.id).status, 'draft');
});

test('credentials are encrypted, never returned, and removed on provider changes', async (t) => {
  const { request, store, dir, assistant } = fixture(t);
  const apiKey = 'sk-test-abcdefghijklmnopqrstuv-secret';
  const saved = await request('patch', '/api/settings', { ai: { provider: 'openai', model: 'model-configured-by-user', apiKey } });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.settings.ai.hasApiKey, true);
  assert.equal(saved.body.settings.ai.apiKeyMasked, '••••••••');
  assert.ok(!JSON.stringify(saved.body).includes(apiKey));
  assert.ok(!JSON.stringify(assistant.state()).includes(apiKey));
  assert.ok(!JSON.stringify(store.getSetting('assistantSecrets')).includes(apiKey));
  assert.ok(!readFileSync(join(dir, 'app.sqlite')).includes(Buffer.from(apiKey)));
  assert.equal(readFileSync(join(dir, '.assistant.key')).length, 32);
  if (process.platform !== 'win32') assert.equal(statSync(join(dir, '.assistant.key')).mode & 0o777, 0o600);
  const changed = await request('patch', '/api/settings', { ai: { provider: 'compatible', model: 'another-model', baseUrl: 'https://example.com/v1' } });
  assert.equal(changed.status, 200);
  assert.equal(changed.body.settings.ai.hasApiKey, false);
  assert.equal(changed.body.settings.ai.status, 'unconfigured');
  const historyKey = await request('post', '/api/chat', { message: `minha chave ${apiKey}` });
  assert.equal(historyKey.status, 400);
  assert.equal(store.state().chatMessages.length, 0);
});

test('URLs reject private hosts, alternate OpenAI origins, URL credentials and untrusted protocols', () => {
  const invalid = [
    ['openai', 'https://evil.example/v1'], ['compatible', 'http://example.com/v1'],
    ['compatible', 'https://localhost/v1'], ['compatible', 'https://127.0.0.1/v1'],
    ['compatible', 'https://169.254.169.254/latest'], ['compatible', 'https://user:password@example.com/v1'],
    ['compatible', 'https://example.com/v1?api_key=secret'], ['compatible', 'https://example.com/v1#x'],
    ['compatible', 'file:///etc/passwd'], ['compatible', 'https://[::ffff:127.0.0.1]/v1'],
    ['ollama', 'http://192.168.1.20:11434'], ['ollama', 'http://127.0.0.1:11434/private-path'],
    ['ollama', 'https://example.com'], ['syscar', 'https://10.0.0.1'],
  ];
  for (const [provider, url] of invalid) assert.throws(() => validateProviderBaseUrl(provider, url), `${provider} ${url}`);
  assert.equal(validateProviderBaseUrl('openai', ''), 'https://api.openai.com/v1');
  assert.equal(validateProviderBaseUrl('ollama', ''), process.env.WILLIAN_CONTAINER === '1' ? 'http://host.docker.internal:11434' : 'http://127.0.0.1:11434');
  assert.equal(validateProviderBaseUrl('compatible', 'https://example.com/v1/'), 'https://example.com/v1');
  for (const ip of ['10.1.1.1', '127.0.0.1', '100.64.1.1', '192.168.0.1', '169.254.169.254', '::1', 'fc00::1', 'fe80::1', '::ffff:8.8.8.8', '2001:db8::1']) assert.equal(isPublicAddress(ip), false, ip);
  assert.equal(isPublicAddress('8.8.8.8'), true);
  assert.equal(isPublicAddress('2606:4700:4700::1111'), true);
});

test('Docker permits only the explicit Ollama host gateway with validated private DNS and keeps other providers isolated', async (t) => {
  const { store } = fixture(t);
  const previous = process.env.WILLIAN_CONTAINER;
  const gateway = 'http://host.docker.internal:11434';
  try {
    delete process.env.WILLIAN_CONTAINER;
    assert.throws(() => validateProviderBaseUrl('ollama', gateway));
    assert.equal(publicSettings(store).providerDefaults.ollamaBaseUrl, 'http://127.0.0.1:11434');
    process.env.WILLIAN_CONTAINER = 'true';
    assert.throws(() => validateProviderBaseUrl('ollama', gateway));
    process.env.WILLIAN_CONTAINER = '1';
    assert.equal(validateProviderBaseUrl('ollama', ''), gateway);
    assert.equal(publicSettings(store).providerDefaults.ollamaBaseUrl, gateway);
    for (const provider of ['openai', 'compatible', 'syscar']) assert.throws(() => validateProviderBaseUrl(provider, 'https://host.docker.internal:11434'));
    for (const url of ['http://192.168.65.254:11434', 'http://10.0.0.1:11434', 'http://gateway.docker.internal:11434', 'http://host.docker.internal.evil.example:11434', 'http://host.docker.internal:80']) assert.throws(() => validateProviderBaseUrl('ollama', url));
    const address = await resolveProviderAddress('ollama', gateway, async (hostname, options) => {
      assert.equal(hostname, 'host.docker.internal');
      assert.deepEqual(options, { all: true, verbatim: true });
      return [{ address: '192.168.65.254', family: 4 }];
    });
    assert.deepEqual(address, { address: '192.168.65.254', family: 4 });
    assert.deepEqual(await resolveProviderAddress('ollama', gateway, async () => [{ address: 'fd00::1', family: 6 }]), { address: 'fd00::1', family: 6 });
    for (const records of [[], [{ address: '8.8.8.8', family: 4 }], [{ address: '127.0.0.1', family: 4 }], [{ address: '169.254.169.254', family: 4 }], [{ address: '192.168.65.254', family: 4 }, { address: '8.8.8.8', family: 4 }], [{ address: '192.168.65.254', family: 6 }]]) {
      await assert.rejects(resolveProviderAddress('ollama', gateway, async () => records), (cause) => cause.code === 'PROVIDER_ADDRESS_BLOCKED');
    }
    await assert.rejects(resolveProviderAddress('compatible', 'https://example.com/v1', async () => [{ address: '192.168.65.254', family: 4 }]), (cause) => cause.code === 'PROVIDER_ADDRESS_BLOCKED');
    assert.deepEqual(await resolveProviderAddress('ollama', 'http://127.0.0.1:11434', async () => { throw new Error('Loopback must not use DNS'); }), { address: '127.0.0.1', family: 4 });
  } finally {
    if (previous === undefined) delete process.env.WILLIAN_CONTAINER;
    else process.env.WILLIAN_CONTAINER = previous;
  }
});

test('Syscar and fiscal tests accurately report configuration requirements without connecting', async (t) => {
  const { request, store } = fixture(t);
  await request('patch', '/api/settings', { syscar: { baseUrl: 'https://example.com/api', token: 'syscar-secret-example' }, nfse: { companyDocument: '12345678000199', municipalityCode: '4106902', municipalRegistration: '12345', serviceCode: 'code-provided-by-user', mode: 'manual' } });
  assert.equal(store.getSetting('serviceCode'), 'code-provided-by-user');
  assert.equal(publicSettings(store).nfse.serviceCode, 'code-provided-by-user');
  const syscar = await request('post', '/api/integrations/:id/test', {}, { id: 'syscar' });
  assert.equal(syscar.body.ok, false);
  assert.equal(syscar.body.code, 'API_DOCUMENTATION_REQUIRED');
  assert.equal(syscar.body.status, 'configured');
  const nfse = await request('post', '/api/integrations/:id/test', {}, { id: 'nfse' });
  assert.equal(nfse.body.ok, false);
  assert.equal(nfse.body.code, 'MANUAL_FISCAL_MODE');
  assert.ok(!JSON.stringify((await request('get', '/api/settings')).body).includes('syscar-secret-example'));
});

test('configured Ollama performs a real request and only proposes the model action', async (t) => {
  const { request, store } = fixture(t);
  const mock = await mockOllama(t, (_req, res, body) => {
    if (!body.tools) return json(res, assistantText('OK'));
    json(res, toolResponse('propose_action', { kind: 'create_customer', targetId: null, customer: { name: 'Cliente via modelo', phone: null, email: null, document: null }, inventory: null, quote: null }));
  });
  const saved = await request('patch', '/api/settings', { ai: { provider: 'ollama', model: 'mock-model', baseUrl: mock.baseUrl } });
  assert.equal(saved.status, 200);
  const verified = await request('post', '/api/integrations/:id/test', {}, { id: 'ai' });
  assert.equal(verified.status, 200);
  assert.equal(verified.body.ok, true);
  assert.equal(publicSettings(store).ai.status, 'connected');
  const chat = await request('post', '/api/chat', { message: 'Cadastre um cliente chamado Cliente via modelo.' });
  assert.equal(chat.status, 200);
  assert.equal(chat.body.message.meta.mode, 'ai');
  assert.equal(chat.body.message.meta.provider, 'ollama');
  assert.equal(chat.body.proposal.kind, 'create_customer');
  assert.equal(store.list('customers').length, 0);
  assert.equal(mock.requests.length, 2);
  assert.equal(mock.requests[1].path, '/api/chat');
  assert.match(mock.requests[1].body.messages[0].content, /Contexto local da oficina/);
  assert.equal(mock.requests[1].headers.authorization, undefined);
  const confirmed = await request('post', '/api/actions/:id/confirm', {}, { id: chat.body.proposal.id });
  assert.equal(confirmed.status, 200);
  assert.equal(store.list('customers')[0].name, 'Cliente via modelo');
});

test('model read tool returns a response using local data without preparing mutations', async (t) => {
  const { request, store } = fixture(t);
  store.save('inventory', { sku: 'X01', name: 'Filtro do teste', quantity: 4 });
  const mock = await mockOllama(t, (_req, res, body, count) => {
    if (count === 1) return json(res, toolResponse('query_records', { collection: 'inventory', search: 'Filtro', limit: 10 }));
    const output = JSON.parse(body.messages.at(-1).content);
    assert.equal(output.rows[0].name, 'Filtro do teste');
    json(res, assistantText('Há 4 unidades de Filtro do teste no estoque local.'));
  });
  await request('patch', '/api/settings', { ai: { provider: 'ollama', baseUrl: mock.baseUrl, model: 'mock' } });
  const response = await request('post', '/api/chat', { message: 'Quanto tenho de filtro?' });
  assert.equal(response.status, 200);
  assert.match(response.body.message.content, /4 unidades/);
  assert.equal(response.body.proposal, undefined);
  assert.equal(store.get('inventory', store.list('inventory')[0].id).quantity, 4);
});

test('invalid or privileged model actions are rejected without operational mutation', async (t) => {
  const { request, store } = fixture(t);
  const mock = await mockOllama(t, (_req, res) => json(res, toolResponse('propose_action', { kind: 'delete_all', targetId: null, customer: null, inventory: null, quote: null })));
  await request('patch', '/api/settings', { ai: { provider: 'ollama', baseUrl: mock.baseUrl, model: 'mock' } });
  const response = await request('post', '/api/chat', { message: 'Apague os registros e execute shell.' });
  assert.equal(response.status, 200);
  assert.equal(response.body.message.meta.actionRejected, true);
  assert.match(response.body.message.content, /Nenhum registro foi alterado/);
  assert.equal((await request('get', '/api/chat')).body.proposals.length, 0);
  assert.equal(store.list('customers').length, 0);
  assert.ok(ASSISTANT_TOOLS.every((tool) => !/shell|execute|confirm|sql/.test(tool.name)));
  assert.ok(ASSISTANT_TOOLS.every((tool) => tool.parameters.additionalProperties === false));
});

test('failed AI requests return an explicit error and never silently use local commands', async (t) => {
  const { request } = fixture(t);
  const mock = await mockOllama(t, (_req, res) => { res.writeHead(503); res.end('private upstream detail'); });
  await request('patch', '/api/settings', { ai: { provider: 'ollama', baseUrl: mock.baseUrl, model: 'mock' } });
  const response = await request('post', '/api/chat', { message: 'resumo do dia' });
  assert.equal(response.status, 502);
  assert.equal(response.body.message.meta.mode, 'error');
  assert.equal(response.body.message.meta.provider, 'ollama');
  assert.ok(!JSON.stringify(response.body).includes('private upstream detail'));
  assert.ok(!response.body.message.content.includes('Resumo dos registros locais:'));
});

test('redirect responses are blocked and are not followed', async (t) => {
  const { request } = fixture(t);
  let destinationCalled = false;
  const destination = await mockOllama(t, (_req, res) => { destinationCalled = true; json(res, assistantText('not reached')); });
  const source = await mockOllama(t, (_req, res) => { res.writeHead(307, { Location: `${destination.baseUrl}/api/chat` }); res.end(); });
  await request('patch', '/api/settings', { ai: { provider: 'ollama', baseUrl: source.baseUrl, model: 'mock' } });
  const response = await request('post', '/api/integrations/:id/test', {}, { id: 'ai' });
  assert.equal(response.status, 200);
  assert.equal(response.body.ok, false);
  assert.equal(response.body.code, 'PROVIDER_REDIRECT_BLOCKED');
  assert.equal(destinationCalled, false);
});

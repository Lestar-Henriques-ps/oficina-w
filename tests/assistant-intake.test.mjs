import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { createStore } from '../server/db.mjs';
import { registerAssistantRoutes, publicSettings, parseLocalIntake, ASSISTANT_TOOLS } from '../server/assistant.mjs';
import { saveOperationsConfig, createIntake } from '../server/operations.mjs';

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'oficina-intake-chat-'));
  const store = createStore(dir);
  const routes = new Map();
  const app = Object.fromEntries(['get', 'post', 'patch'].map((method) => [method, (path, handler) => routes.set(`${method} ${path}`, handler)]));
  registerAssistantRoutes(app, store, dir, options);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });
  async function request(method, path, body = {}, params = {}, requestContext = {}) {
    let status = 200; let result;
    const res = { status(value) { status = value; return this; }, json(value) { result = value; return this; } };
    await routes.get(`${method} ${path}`)({ ...requestContext, body, params }, res, (cause) => { status = cause.status || 500; result = { error: cause.message, code: cause.code }; });
    return { status, body: result };
  }
  return { store, request, dir };
}

async function mockModel(t, result) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const buffers = []; for await (const chunk of req) buffers.push(chunk);
    const body = JSON.parse(Buffer.concat(buffers).toString()); requests.push(body);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(typeof result === 'function' ? await result(body) : result));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { requests, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

const modelAction = (name, args) => ({ message: { role: 'assistant', content: '', tool_calls: [{ function: { name, arguments: args } }] }, done: true });
const simpleIntake = () => ({ customer: { id: null, name: 'Cliente da fala', phone: null, email: null, document: null }, vehicle: null, mechanic: null, items: [{ kind: 'service', description: 'Alinhamento', inventoryId: null, sku: null, serviceId: null, quantity: 1, unitPrice: 100, hours: 1, unitCost: null }], discount: 0, notes: null });

test('structured local intake accepts Brazilian prices and rejects ambiguous hourly allocation', () => {
  const payload = parseLocalIntake('Criar OS para cliente João Silva; placa ABC1D23; veículo Fiat Uno; serviço Revisão 1 x 1.200,50; peça FILTRO 2 x 45,25; 2 horas');
  assert.equal(payload.customer.name, 'João Silva');
  assert.equal(payload.items[0].unitPrice, 1200.5);
  assert.equal(payload.items[0].hours, 2);
  assert.equal(payload.items[1].unitPrice, 45.25);
  assert.equal(payload.items[1].sku, 'FILTRO');
  assert.equal(parseLocalIntake('Criar OS para cliente João; serviço Revisão 1 x 1.200').items[0].unitPrice, 1200);
  assert.throws(() => parseLocalIntake('Criar OS para cliente João; serviço Um 1 x 100; serviço Dois 1 x 200; 2 horas'), /horas em cada serviço/);
  assert.throws(() => parseLocalIntake('Criar OS para cliente João; peça F01'), /quantidade e preço/);
  assert.equal(parseLocalIntake('abrir ordem para orçamento 0001'), null);
});

test('one local instruction creates an atomic OS with mechanic, commission, stock shortage and three grounded offers', async (t) => {
  const { store, request } = fixture(t);
  store.save('mechanics', { name: 'Carlos' });
  const item = store.save('inventory', { sku: 'OLEO5W30', name: 'Óleo 5W30', quantity: 2, cost: 15, salePrice: 45 });
  for (const [name, unitPrice] of [['Fornecedor C', 22], ['Fornecedor A', 18], ['Fornecedor B', 20]]) {
    const supplier = store.save('suppliers', { name, phone: '41999998888' });
    store.save('supplierOffers', { supplierId: supplier.id, inventoryId: item.id, unitPrice, stockQuantity: 10, deliveryDays: 1 });
  }
  saveOperationsConfig(store, { commission: { productPercent: 5, servicePercent: 20, hourlyRate: 10, serviceMode: 'both' } });
  const response = await request('post', '/api/chat', { requestId: 'intake-main-0001', message: 'Criar OS para cliente João Silva; placa ABC1D23; veículo Fiat Uno; mecânico Carlos; serviço Troca de óleo 1 x 120; peça OLEO5W30 4 x 45; 2 horas' });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.proposal, undefined);
  assert.match(response.body.message.content, /sem IA conectada/);
  const result = response.body.message.meta.operationResult;
  assert.equal(result.order.total, 300);
  assert.equal(result.order.mechanicName, 'Carlos');
  assert.equal(result.summary.totalCommission, 53);
  assert.equal(result.summary.grossContribution, 187);
  assert.equal(result.shortages[0].shortage, 2);
  assert.deepEqual(result.shortages[0].supplierOptions.options.map((offer) => offer.supplierName), ['Fornecedor A', 'Fornecedor B', 'Fornecedor C']);
  assert.equal(store.get('inventory', item.id).quantity, 2, 'No premature physical stock deduction');
  assert.match(result.pdfUrl, /^\/api\/orders\/.+\/pdf$/);
  assert.equal(store.list('orders').length, 1);
  assert.equal(store.list('customers').length, 1);
});

test('request idempotency returns the first response and rejects reuse with different text', async (t) => {
  const { store, request } = fixture(t);
  const input = { requestId: 'idempotent-message-0001', message: 'Criar OS para cliente Maria; serviço Revisão 1 x 100' };
  const first = await request('post', '/api/chat', input);
  const again = await request('post', '/api/chat', input);
  assert.equal(first.status, 200);
  assert.equal(again.status, 200);
  assert.equal(again.body.repeatedRequest, true);
  assert.equal(first.body.message.id, again.body.message.id);
  assert.equal(store.list('orders').length, 1);
  assert.equal(store.state().chatMessages.length, 2);
  const changed = await request('post', '/api/chat', { ...input, message: `${input.message}; desconto 10` });
  assert.equal(changed.status, 409);
  assert.equal(store.list('orders').length, 1);
});

test('local low-stock alerts and model inventory context distinguish physical, reserved and available quantities', async (t) => {
  const { store, request } = fixture(t);
  const item = store.save('inventory', { sku: 'RES01', name: 'Filtro reservado', quantity: 2, minQuantity: 0, cost: 20, salePrice: 40 });
  createIntake(store, { customer: { name: 'Cliente com reserva' }, items: [{ kind: 'part', inventoryId: item.id, quantity: 2, unitPrice: 40 }] });
  assert.equal(store.get('inventory', item.id).quantity, 2);
  const low = await request('post', '/api/chat', { message: 'estoque baixo' });
  assert.equal(low.status, 200);
  assert.match(low.body.message.content, /Filtro reservado.*disponível 0 un · físico 2 · reservado 2/);
  const summary = await request('post', '/api/chat', { message: 'resumo do dia' });
  assert.match(summary.body.message.content, /1 item\(ns\) com estoque disponível no mínimo ou abaixo/);
  let calls = 0;
  const mock = await mockModel(t, (body) => {
    if (++calls === 1) {
      const context = JSON.parse(body.messages[0].content.split('Contexto local da oficina:\n')[1]);
      assert.deepEqual(context.inventory.rows.map(({ quantity, reservedQuantity, availableQuantity }) => ({ quantity, reservedQuantity, availableQuantity })), [{ quantity: 2, reservedQuantity: 2, availableQuantity: 0 }]);
      return modelAction('query_records', { collection: 'inventory', search: 'RES01', limit: 10 });
    }
    const result = JSON.parse(body.messages.at(-1).content);
    assert.equal(result.rows[0].quantity, 2);
    assert.equal(result.rows[0].reservedQuantity, 2);
    assert.equal(result.rows[0].availableQuantity, 0);
    return { message: { role: 'assistant', content: 'Há 2 unidades físicas, todas reservadas. Disponível: 0.' }, done: true };
  });
  await request('patch', '/api/settings', { ai: { provider: 'ollama', model: 'mock', baseUrl: mock.baseUrl } });
  const model = await request('post', '/api/chat', { message: 'Quanto tenho de RES01 disponível?' });
  assert.equal(model.status, 200);
  assert.equal(calls, 2);
  assert.equal(store.get('inventory', item.id).quantity, 2);
});

test('invalid or ambiguous mechanic never partially creates customers, stock or OS', async (t) => {
  const { store, request } = fixture(t);
  const invalid = await request('post', '/api/chat', { message: 'Criar OS para cliente João; mecânico Desconhecido; serviço Revisão 1 x 100' });
  assert.ok(invalid.status >= 400, JSON.stringify(invalid.body));
  assert.equal(store.list('customers').length, 0);
  assert.equal(store.list('orders').length, 0);
  store.save('mechanics', { name: 'Carlos' });
  store.save('mechanics', { name: 'Carlos' });
  const ambiguous = await request('post', '/api/chat', { message: 'Criar OS para cliente João; mecânico Carlos; serviço Revisão 1 x 100' });
  assert.equal(ambiguous.status, 409);
  assert.equal(store.list('customers').length, 0);
});

test('review mode keeps intake pending and confirmation retains complete operation result', async (t) => {
  const { store, request } = fixture(t);
  saveOperationsConfig(store, { executionMode: 'confirm' });
  const response = await request('post', '/api/chat', { message: 'Criar OS para cliente João; serviço Troca de óleo 1 x 120' });
  assert.equal(response.status, 200);
  assert.equal(response.body.proposal.kind, 'create_service_intake');
  assert.equal(store.list('orders').length, 0);
  const id = response.body.proposal.id;
  const confirmed = await request('post', '/api/actions/:id/confirm', {}, { id });
  const repeated = await request('post', '/api/actions/:id/confirm', {}, { id });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.equal(repeated.body.alreadyConfirmed, true);
  assert.equal(confirmed.body.result.order.id, repeated.body.result.order.id);
  assert.ok(store.state().chatMessages.at(-1).meta.operationResult.pdfUrl);
});

test('model can perform a compound intake, but cannot execute it from a read-only user request', async (t) => {
  const { store, request } = fixture(t);
  const mock = await mockModel(t, modelAction('create_service_intake', simpleIntake()));
  await request('patch', '/api/settings', { ai: { provider: 'ollama', model: 'mock', baseUrl: mock.baseUrl } });
  const suspicious = await request('post', '/api/chat', { message: 'Quantas ordens tenho?' });
  assert.equal(suspicious.status, 200);
  assert.equal(store.list('orders').length, 0);
  assert.equal(suspicious.body.proposal.kind, 'create_service_intake');
  const intended = await request('post', '/api/chat', { message: 'Abra uma OS para Cliente da fala, alinhamento de 100 reais com uma hora de serviço.' });
  assert.equal(intended.status, 200, JSON.stringify(intended.body));
  assert.equal(intended.body.message.meta.operationResult.order.total, 100);
  assert.equal(store.list('orders').length, 1);
  const tools = mock.requests[1].tools.map((tool) => tool.function.name);
  assert.ok(tools.includes('create_service_intake'));
  assert.ok(!tools.includes('search_supplier_web'), 'No paid external search without explicit opt-in');
});

test('chat and connection tests honor the remaining cloud deadline after lock wait', async (t) => {
  const { store, request } = fixture(t);
  const mock = await mockModel(t, async (body) => {
    await new Promise((resolve) => setTimeout(resolve, 350));
    return body.tools ? modelAction('create_service_intake', simpleIntake()) : { message: { role: 'assistant', content: 'OK' }, done: true };
  });
  await request('patch', '/api/settings', { ai: { provider: 'ollama', model: 'slow-mock', baseUrl: mock.baseUrl } });
  const chat = await request('post', '/api/chat', { message: 'Criar OS para Cliente da fala com alinhamento de 100 reais.' }, {}, { oficinaRequestDeadline: Date.now() + 400 });
  assert.equal(chat.status, 504);
  assert.equal(chat.body.code, 'PROVIDER_TIMEOUT');
  assert.equal(store.list('orders').length, 0);
  assert.equal(mock.requests.length, 1);
  const tested = await request('post', '/api/integrations/:id/test', {}, { id: 'ai' }, { oficinaRequestDeadline: Date.now() + 400 });
  assert.equal(tested.status, 200);
  assert.equal(tested.body.ok, false);
  assert.equal(tested.body.code, 'PROVIDER_TIMEOUT');
  assert.equal(store.getSetting('assistantConfig').ai.lastTestOk, false);
  assert.equal(mock.requests.length, 2);
  const expired = await request('post', '/api/chat', { message: 'Qual é o resumo do dia?' }, {}, { oficinaRequestDeadline: Date.now() - 1 });
  assert.equal(expired.status, 504);
  assert.equal(mock.requests.length, 2, 'An expired cloud request must not call the provider at all');
});

test('negated and simulated requests never execute model-generated intake automatically', async (t) => {
  const { store, request } = fixture(t);
  const mock = await mockModel(t, modelAction('create_service_intake', simpleIntake()));
  await request('patch', '/api/settings', { ai: { provider: 'ollama', model: 'mock', baseUrl: mock.baseUrl } });
  for (const message of ['Não quero que você crie uma OS.', 'Apenas simule criar uma OS para demonstrar.', 'Como devo criar uma OS?']) {
    const response = await request('post', '/api/chat', { message });
    assert.equal(response.status, 200);
    assert.equal(response.body.proposal.status, 'pending');
  }
  assert.equal(store.list('orders').length, 0);
  assert.equal(store.list('customers').length, 0);
});

test('reviewed intake rejects a stale reservation even when physical stock did not change', async (t) => {
  const { store, request } = fixture(t);
  store.save('inventory', { sku: 'F01', name: 'Filtro', quantity: 1, cost: 20, salePrice: 40 });
  saveOperationsConfig(store, { executionMode: 'confirm' });
  const proposed = await request('post', '/api/chat', { message: 'Criar OS para cliente Ana; peça F01 1 x 40' });
  assert.equal(proposed.status, 200);
  createIntake(store, { customer: { name: 'Bruno' }, items: [{ kind: 'part', sku: 'F01', quantity: 1, unitPrice: 40 }] });
  assert.equal(store.list('inventory')[0].quantity, 1);
  const confirmed = await request('post', '/api/actions/:id/confirm', {}, { id: proposed.body.proposal.id });
  assert.equal(confirmed.status, 409);
  assert.match(confirmed.body.error, /mudou desde a proposta/);
  assert.equal(store.list('orders').length, 1);
});

test('chat completes missing-stock workflow: receipt, mechanic assignment and one-time completion', async (t) => {
  const { store, request } = fixture(t);
  const mechanic = store.save('mechanics', { name: 'Carlos' });
  saveOperationsConfig(store, { commission: { productPercent: 5, servicePercent: 20 }, autoPrepareInvoice: true });
  const opened = await request('post', '/api/chat', { message: 'Criar OS para cliente João; serviço Troca de óleo 1 x 120; peça OLEO 4 x 45' });
  assert.equal(opened.status, 200);
  const order = opened.body.message.meta.operationResult.order;
  const item = store.list('inventory')[0];
  assert.equal(item.quantity, 0);
  const received = await request('post', '/api/chat', { requestId: 'receipt-chat-0001', message: 'Receber estoque OLEO; quantidade 4; custo 20' });
  assert.equal(received.status, 200, JSON.stringify(received.body));
  assert.equal(received.body.message.meta.stockReceipt.received, 4);
  assert.equal(store.get('inventory', item.id).quantity, 4);
  const assigned = await request('post', '/api/chat', { message: `Atribuir mecânico Carlos à OS ${order.number}` });
  assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
  assert.equal(assigned.body.message.meta.operationResult.order.mechanicId, mechanic.id);
  assert.equal(assigned.body.message.meta.operationResult.summary.totalCommission, 33);
  assert.equal(assigned.body.message.meta.operationResult.summary.grossContribution, 187);
  const completion = await request('post', '/api/chat', { message: `Concluir OS ${order.number}` });
  const proposalId = completion.body.proposal.id;
  assert.equal((await request('post', '/api/actions/:id/confirm', {}, { id: proposalId })).status, 200);
  assert.equal((await request('post', '/api/actions/:id/confirm', {}, { id: proposalId })).body.alreadyConfirmed, true);
  assert.equal(store.get('inventory', item.id).quantity, 0);
  assert.equal(store.get('orders', order.id).commissionStatus, 'payable');
  assert.equal(store.list('invoices')[0].fiscalDocument, false);
  assert.equal(store.list('invoices').length, 1);
});

test('images pass only validated data to a vision model and persist no base64 in chat', async (t) => {
  const imageId = 'photo-sample-0001'; const dataUrl = 'data:image/png;base64,aGVsbG8=';
  const { store, request } = fixture(t, { resolveAttachments: async (ids) => ids.map((id) => ({ id, name: 'peca.png', mimeType: 'image/png', dataUrl })) });
  const local = await request('post', '/api/chat', { message: 'Qual é esta peça?', attachmentIds: [imageId] });
  assert.match(local.body.message.content, /comandos locais não analisam imagens/);
  const mock = await mockModel(t, { message: { role: 'assistant', content: 'A imagem deve ser conferida pelo código da peça.' }, done: true });
  await request('patch', '/api/settings', { ai: { provider: 'ollama', model: 'vision-mock', baseUrl: mock.baseUrl } });
  const response = await request('post', '/api/chat', { message: 'Descreva a peça, sem criar registros.', attachmentIds: [imageId] });
  assert.equal(response.status, 200);
  assert.deepEqual(mock.requests[0].messages.at(-1).images, ['aGVsbG8=']);
  assert.ok(!JSON.stringify(store.state().chatMessages).includes('aGVsbG8='));
  assert.deepEqual(store.state().chatMessages.at(-2).meta.attachmentIds, [imageId]);
  assert.equal(store.list('inventory').length, 0);
});

test('supplier request is a reviewable draft with contact link, never a sent purchase', async (t) => {
  const { store, request } = fixture(t);
  store.save('suppliers', { name: 'Auto Peças', phone: '(41) 99999-8888' });
  store.save('inventory', { sku: 'F01', name: 'Filtro de óleo', quantity: 0, salePrice: 40 });
  const response = await request('post', '/api/chat', { message: 'Solicitar peça F01; fornecedor Auto Peças; quantidade 2' });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const draft = response.body.message.meta.supplierRequest;
  assert.equal(draft.sent, false);
  assert.equal(draft.status, 'draft');
  assert.match(draft.whatsappUrl, /^https:\/\/wa.me\/5541999998888\?text=/);
  assert.match(draft.content, /2 un de Filtro de óleo/);
  assert.equal(store.list('contactRequests').length, 1);
  assert.equal(store.list('records').length, 0);
});

test('cloud credentials use the stable environment key without creating an ephemeral key file', async (t) => {
  const priorEncryption = process.env.OFICINA_ENCRYPTION_KEY;
  const priorApi = process.env.OPENAI_API_KEY;
  const priorModel = process.env.OPENAI_MODEL;
  try {
    process.env.OFICINA_ENCRYPTION_KEY = 'ab'.repeat(32);
    process.env.OPENAI_API_KEY = 'test-environment-key-not-real';
    process.env.OPENAI_MODEL = 'test-model-from-environment';
    const { store, request, dir } = fixture(t);
    assert.equal(publicSettings(store).ai.provider, 'openai');
    assert.equal(publicSettings(store).ai.model, 'test-model-from-environment');
    assert.equal(publicSettings(store).ai.credentialSource, 'environment');
    const saved = await request('patch', '/api/settings', { ai: { provider: 'openai', model: 'test-custom-model', apiKey: 'test-saved-key-not-real', webSearchEnabled: true } });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.settings.ai.webSearchEnabled, true);
    assert.equal(existsSync(join(dir, '.assistant.key')), false);
    assert.ok(!JSON.stringify(store.getSetting('assistantSecrets')).includes('test-saved-key-not-real'));
    assert.ok(!JSON.stringify(publicSettings(store)).includes('test-environment-key-not-real'));
  } finally {
    for (const [key, value] of [['OFICINA_ENCRYPTION_KEY', priorEncryption], ['OPENAI_API_KEY', priorApi], ['OPENAI_MODEL', priorModel]]) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});

test('all model tool schemas are strict, including nested nullable intake fields', () => {
  function verify(schema) {
    if (schema.type === 'object') {
      assert.equal(schema.additionalProperties, false);
      assert.deepEqual(schema.required, Object.keys(schema.properties));
      Object.values(schema.properties).forEach(verify);
    }
    if (schema.items) verify(schema.items);
    schema.anyOf?.forEach(verify);
  }
  ASSISTANT_TOOLS.forEach((tool) => verify(tool.parameters));
});

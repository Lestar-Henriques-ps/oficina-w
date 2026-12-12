import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../server/db.mjs';
import { createApp } from '../server/main.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'willian-domain-'));
  const store = createStore(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const customer = store.save('customers', { name: 'Cliente de teste' });
  const vehicle = store.save('vehicles', { customerId: customer.id, plate: 'BRA2E19', make: 'Marca', model: 'Modelo' });
  const part = store.save('inventory', { sku: 'OLEO-01', name: 'Óleo de teste', quantity: 10, minQuantity: 3, cost: 10, salePrice: 25 });
  const quote = (overrides = {}) => store.save('quotes', { customerId: customer.id, vehicleId: vehicle.id, items: [{ kind: 'part', inventoryId: part.id, description: 'Óleo', quantity: 4, unitPrice: 25 }, { kind: 'service', description: 'Troca', quantity: 1, unitPrice: 100 }], ...overrides });
  return { store, customer, vehicle, part, quote, dir };
}

test('validates money, quantities, relationships and protects secrets in state', (t) => {
  const { store, customer, quote } = fixture(t);
  assert.throws(() => quote({ discount: -1 }), /Desconto/);
  assert.throws(() => quote({ discount: 201 }), /Desconto/);
  assert.throws(() => quote({ items: [{ kind: 'service', description: 'Teste', quantity: 1, unitPrice: Infinity }] }), /Preço/);
  assert.throws(() => store.save('inventory', { sku: 'INV', name: 'Inválido', quantity: -2 }), /Quantidade/);
  assert.throws(() => store.save('vehicles', { customerId: 'missing', plate: 'BRA2E20', model: 'Teste' }), /não encontrado/);
  const second = store.save('customers', { name: 'Outro cliente' });
  assert.throws(() => quote({ customerId: second.id }), /não pertence/);
  assert.throws(() => quote({ status: 'approved' }), /ação de aprovação/);
  store.setSetting('assistantSecrets', { apiKey: 'secret-test-value' });
  assert.equal(JSON.stringify(store.state()).includes('secret-test-value'), false);
  assert.equal(store.get('customers', customer.id).name, 'Cliente de teste');
});

test('approval and quote conversion are idempotent and preserve approved contents', (t) => {
  const { store, quote } = fixture(t);
  const original = quote();
  assert.throws(() => store.convertQuote(original.id), /aprovação/);
  const approved = store.approveQuote(original.id);
  assert.equal(store.approveQuote(original.id).approvedAt, approved.approvedAt);
  assert.throws(() => store.save('quotes', { discount: 30 }, original.id), /não podem ser alterados/);
  const order = store.convertQuote(original.id);
  assert.equal(store.convertQuote(original.id).id, order.id);
  assert.equal(store.list('orders').length, 1);
  assert.equal(store.get('quotes', original.id).orderId, order.id);
});

test('completion deducts inventory once, aggregating duplicate lines atomically', (t) => {
  const { store, quote, part } = fixture(t);
  const original = quote({ items: [{ kind: 'part', inventoryId: part.id, description: 'Óleo', quantity: 3, unitPrice: 25 }, { kind: 'part', inventoryId: part.id, description: 'Óleo adicional', quantity: 2, unitPrice: 25 }] });
  store.approveQuote(original.id);
  const order = store.convertQuote(original.id);
  assert.equal(store.get('inventory', part.id).quantity, 10);
  store.transitionOrder(order.id, 'in_progress');
  assert.equal(store.get('inventory', part.id).quantity, 10);
  store.transitionOrder(order.id, 'completed');
  store.transitionOrder(order.id, 'completed');
  assert.equal(store.get('inventory', part.id).quantity, 5);
  assert.equal(store.list('activities').filter((a) => a.type === 'stock_consumed').length, 1);
  assert.throws(() => store.transitionOrder(order.id, 'in_progress'), /não podem voltar/);
});

test('insufficient stock rolls back all deductions and does not complete the order', (t) => {
  const { store, quote, part } = fixture(t);
  const second = store.save('inventory', { sku: 'FILTRO', name: 'Filtro', quantity: 1, salePrice: 20 });
  const original = quote({ items: [{ kind: 'part', inventoryId: part.id, description: 'Óleo', quantity: 2, unitPrice: 25 }, { kind: 'part', inventoryId: second.id, description: 'Filtro', quantity: 2, unitPrice: 20 }] });
  store.approveQuote(original.id);
  const order = store.convertQuote(original.id);
  assert.throws(() => store.transitionOrder(order.id, 'completed'), /Estoque insuficiente/);
  assert.equal(store.get('inventory', part.id).quantity, 10);
  assert.equal(store.get('inventory', second.id).quantity, 1);
  assert.equal(store.get('orders', order.id).status, 'waiting');
});

test('fiscal preparation includes only services, prorates discounts and never emits a note', (t) => {
  const { store, quote } = fixture(t);
  const original = quote({ discount: 20 });
  store.approveQuote(original.id);
  const order = store.convertQuote(original.id);
  assert.throws(() => store.prepareInvoice(order.id), /Conclua/);
  store.transitionOrder(order.id, 'completed');
  const invoice = store.prepareInvoice(order.id);
  assert.equal(invoice.serviceTotal, 90);
  assert.equal(invoice.serviceDiscount, 10);
  assert.equal(invoice.partsExcluded, 100);
  assert.equal(invoice.services.length, 1);
  assert.equal(invoice.fiscalDocument, false);
  assert.equal(invoice.status, 'draft');
  assert.ok(invoice.missingFields.includes('CPF/CNPJ do cliente'));
  assert.equal(store.prepareInvoice(order.id).id, invoice.id);
  assert.equal(store.list('invoices').length, 1);
});

test('nested transactions roll back failed imports and enforce unique normalized SKUs', (t) => {
  const { store, part } = fixture(t);
  assert.throws(() => store.transaction(() => {
    store.save('inventory', { sku: 'NEW', name: 'Novo', quantity: 1 });
    store.save('inventory', { sku: part.sku.toLowerCase(), name: 'Duplicado', quantity: 1 });
  }), /Já existe/);
  assert.equal(store.list('inventory').length, 1);
  assert.throws(() => store.save('records', { date: '2026-02-31', description: 'Inválido', amount: 10, type: 'income' }), /Data inválida/);
});

test('REST integrates Excel, confirmed commands, orders, inventory and fiscal preparation without leaking credentials', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'willian-http-'));
  const app = createApp({ dataDir: dir });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    app.locals.store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(path, body, method = body === undefined ? 'GET' : 'POST', extraHeaders = {}) {
    const response = await fetch(`${base}${path}`, { method, headers: { host: '127.0.0.1:4319', ...(body instanceof FormData ? {} : { 'content-type': 'application/json' }), ...extraHeaders }, body: body instanceof FormData ? body : body === undefined ? undefined : JSON.stringify(body) });
    const payload = await response.json();
    return { response, payload };
  }
  const health = await request('/api/health');
  assert.equal(health.payload.app, 'oficina');
  assert.match(health.payload.instanceId, /^[a-f0-9]{16}$/);
  const denied = await request('/api/customers', { name: 'Não criar' }, 'POST', { origin: 'https://untrusted.example' });
  assert.equal(denied.response.status, 403);

  const upload = new FormData();
  upload.append('file', new Blob(['Código;Descrição;Quantidade;Estoque mínimo;Preço de venda;Custo\nSMOKE-01;Filtro teste;5;2;30,00;15,00'], { type: 'text/csv' }), 'estoque-smoke.csv');
  const received = await request('/api/workbooks', upload);
  assert.equal(received.response.status, 201);
  const workbookId = received.payload.workbook.id;
  const options = { target: 'inventory' };
  const preview = await request(`/api/workbooks/${workbookId}/preview`, options);
  assert.equal(preview.payload.validCount, 1);
  const imported = await request(`/api/workbooks/${workbookId}/import`, options);
  assert.equal(imported.payload.imported, 1);

  const command = await request('/api/chat', { message: 'cadastrar cliente Cliente HTTP' });
  assert.equal(command.response.status, 200);
  assert.ok(command.payload.proposal?.id, JSON.stringify(command.payload));
  assert.equal((await request('/api/customers')).payload.length, 0);
  const confirmation = await request(`/api/actions/${command.payload.proposal.id}/confirm`, {});
  const customer = confirmation.payload.result;
  assert.equal(customer.name, 'Cliente HTTP');
  const inventory = (await request('/api/inventory')).payload[0];
  const created = await request('/api/quotes', { customerId: customer.id, discount: 10, items: [{ kind: 'part', description: 'Filtro teste', inventoryId: inventory.id, quantity: 2, unitPrice: 30 }, { kind: 'service', description: 'Instalação', quantity: 1, unitPrice: 40 }] });
  assert.equal(created.response.status, 201);
  const quote = created.payload;
  await request(`/api/quotes/${quote.id}/approve`, {});
  const order = (await request(`/api/quotes/${quote.id}/convert`, {})).payload;
  const completed = await request(`/api/orders/${order.id}/status`, { status: 'completed' });
  assert.equal(completed.payload.stockApplied, true);
  assert.equal((await request('/api/inventory')).payload[0].quantity, 3);

  const settings = await request('/api/settings', { companyName: 'Oficina teste', ai: { provider: 'openai', model: 'test-model', apiKey: 'dummy-token-not-a-real-credential' }, nfse: { companyDocument: '00000000000000', municipalityCode: '4106902', municipalRegistration: 'TESTE', serviceCode: 'TESTE' } }, 'PATCH');
  assert.equal(settings.response.status, 200, JSON.stringify(settings.payload));
  assert.equal(settings.payload.settings.ai.hasApiKey, true);
  const invoice = (await request(`/api/orders/${order.id}/invoice`, {})).payload;
  assert.equal(invoice.serviceTotal, 36);
  assert.equal(invoice.fiscalDocument, false);
  assert.equal(invoice.missingFields.includes('Código tributário do serviço'), false);
  const state = (await request('/api/state')).payload;
  assert.equal(state.dashboard.completedOrders, 1);
  assert.equal(state.workbooks.length, 1);
  assert.equal(state.integrations.length, 4);
  assert.equal(state.chatMessages[0].role, 'user');
  assert.equal(state.chatMessages[1].role, 'assistant');
  assert.equal(JSON.stringify(state).includes('dummy-token-not-a-real-credential'), false);
  assert.equal(JSON.stringify(state).includes('encrypted'), false);
  assert.equal(JSON.stringify(state).includes('assistantSecrets'), false);
});

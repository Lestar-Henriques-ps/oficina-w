import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/main.mjs';

const intent = (payload = {}) => ({ requestId: randomUUID(), ...payload });

async function fixture(t, { stock = 10 } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'oficina-integrated-'));
  const app = createApp({ dataDir: directory });
  const store = app.locals.store;
  const server = await new Promise((resolve, reject) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
    instance.once('error', reject);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    store.close(); rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  });
  async function request(path, { method, body } = {}, expectedStatus) {
    const response = await fetch(`${baseUrl}${path}`, { method: method || (body === undefined ? 'GET' : 'POST'), headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await response.json();
    if (expectedStatus !== undefined) assert.equal(response.status, expectedStatus, JSON.stringify(result));
    else assert.ok(response.ok, `${response.status}: ${JSON.stringify(result)}`);
    return result;
  }
  const customer = await request('/api/customers', { body: { name: 'Cliente da integração', phone: '11999990000' } });
  const mechanic = await request('/api/mechanics', { body: { name: 'Mecânico da integração', commission: { servicePercent: 0, productPercent: 0, hourlyRate: 0, serviceMode: 'percent' } } });
  const part = await request('/api/inventory', { body: { sku: 'INTEGRACAO-P1', name: 'Produto da integração', quantity: stock, cost: 10, salePrice: 30, commissionPercent: 0 } });
  async function order(quantity = 1, branchId = 'main') {
    const quote = await request('/api/quotes', { body: { branchId, customerId: customer.id, mechanicId: mechanic.id, items: [{ kind: 'part', inventoryId: part.id, description: part.name, quantity, unitPrice: 30 }, { kind: 'service', description: 'Serviço da integração', quantity: 1, unitPrice: 70, hours: 1 }] } });
    await request(`/api/quotes/${quote.id}/approve`, { body: {} });
    return request(`/api/quotes/${quote.id}/convert`, { body: {} });
  }
  async function openCatalog(price = 40) {
    await request('/api/workshop/settings', { method: 'PATCH', body: { storefront: { enabled: true, reservationHours: 24 } } });
    await request('/api/workshop/store-products', { body: { inventoryId: part.id, price, published: true } });
  }
  async function reserve(quantity, payload = {}) {
    return request('/api/public/shop-orders', { body: intent({ customer: { name: 'Comprador da loja', phone: '11999991111', email: 'comprador@example.test' }, items: [{ inventoryId: part.id, quantity }], ...payload }) });
  }
  return { app, store, request, baseUrl, customer, mechanic, part, order, openCatalog, reserve };
}

test('HTTP and assistant completion both recheck operational gates and preserve stock on rejection', async (t) => {
  const { request, store, baseUrl, mechanic, part, order } = await fixture(t);
  const os = await order();
  const proposed = await request('/api/chat', { body: intent({ message: `Concluir ${os.number.replace(/^OS-/, 'OS ')}` }) });
  assert.equal(proposed.proposal.kind, 'complete_order');
  const confirmPath = `/api/actions/${proposed.proposal.id}/confirm`;
  async function rejectedByBoth(pattern) {
    const direct = await request(`/api/orders/${os.id}/status`, { body: { status: 'completed' } }, 409);
    const assistant = await request(confirmPath, { body: {} }, 409);
    assert.match(direct.error, pattern); assert.match(assistant.error, pattern);
    assert.equal(store.get('orders', os.id).status, 'waiting');
    assert.equal(store.branchStock(part.id, 'main'), 10);
    const chat = await request('/api/chat');
    assert.equal(chat.proposals.find(item => item.id === proposed.proposal.id).status, 'pending');
  }
  // The proposal was prepared before these requirements existed. Confirmation must re-evaluate them.
  const template = await request('/api/workshop/checklist-templates', { body: { name: 'Conferência obrigatória', requiredForCompletion: true, autoApply: true, items: [{ id: 'brakes', label: 'Verificação dos freios', type: 'condition', required: true, blocksCompletion: true }] } });
  await rejectedByBoth(/checklist obrigatório/);
  const checklist = await request(`/api/workshop/orders/${os.id}/checklists`, { body: { templateId: template.id } });
  await request(`/api/workshop/checklists/${checklist.id}`, { method: 'PATCH', body: { answers: { brakes: { value: 'pass' } }, complete: true } });
  const timer = await request('/api/workshop/timers', { body: intent({ action: 'start', orderId: os.id, mechanicId: mechanic.id }) });
  await rejectedByBoth(/apontamentos ativos/);
  await request('/api/workshop/timers', { body: intent({ action: 'finish', id: timer.id }) });
  await request('/api/workshop/settings', { method: 'PATCH', body: { requireSignatureOnCompletion: true } });
  await rejectedByBoth(/assinatura da versão atual/);
  const preview = await request(`/api/workshop/orders/${os.id}/signature-preview`);
  await request(`/api/workshop/orders/${os.id}/signatures`, { body: intent({ name: 'Cliente da integração', consent: true, expectedDocumentHash: preview.documentHash }) });
  const confirmed = await request(confirmPath, { body: {} });
  assert.equal(confirmed.result.status, 'completed');
  assert.equal(store.branchStock(part.id, 'main'), 9);
  const repeated = await request(confirmPath, { body: {} });
  assert.equal(repeated.alreadyConfirmed, true);
  assert.equal(repeated.result.id, os.id);
  assert.equal(store.branchStock(part.id, 'main'), 9);
  // New templates cannot invalidate an already completed order or cause a second stock debit.
  await request('/api/workshop/checklist-templates', { body: { name: 'Nova regra posterior', requiredForCompletion: true, autoApply: true, items: [{ label: 'Nova conferência', type: 'checkbox', required: true }] } });
  const completedAgain = await request(`/api/orders/${os.id}/status`, { body: { status: 'completed' } });
  assert.equal(completedAgain.status, 'completed'); assert.equal(store.branchStock(part.id, 'main'), 9);
  const pdf = await fetch(`${baseUrl}/api/orders/${os.id}/pdf`);
  assert.equal(pdf.status, 200); assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 4).toString(), '%PDF');
});

test('shop, OS and POS share branch stock and do not consume one another’s reservations', async (t) => {
  const { request, store, customer, part, order, openCatalog, reserve } = await fixture(t, { stock: 20 });
  const branch = await request('/api/business/branches', { body: { name: 'Filial integração' } });
  const transfer = intent({ inventoryId: part.id, fromBranchId: 'main', toBranchId: branch.id, quantity: 6, reason: 'Distribuição de teste' });
  await request('/api/business/stock/transfers', { body: transfer });
  await request('/api/business/stock/transfers', { body: transfer });
  assert.equal(store.branchStock(part.id, 'main'), 14); assert.equal(store.branchStock(part.id, branch.id), 6);
  const mainOrder = await order(5); const branchOrder = await order(4, branch.id);
  await openCatalog(35); const shop = await reserve(8);
  assert.equal(store.inventoryAvailability(part.id, undefined, 'main').availableQuantity, 1);
  assert.equal(store.inventoryAvailability(part.id, undefined, branch.id).availableQuantity, 2);
  assert.equal(store.inventoryAvailability(part.id).reservedQuantity, 17);
  const saleInput = (branchId, quantity) => intent({ branchId, customerId: customer.id, items: [{ inventoryId: part.id, quantity, unitPrice: 30 }], payments: [] });
  await request('/api/business/sales', { body: saleInput('main', 2) }, 409);
  await request('/api/business/sales', { body: saleInput(branch.id, 3) }, 409);
  await request('/api/business/stock/transfers', { body: { ...transfer, requestId: randomUUID(), quantity: 2 } }, 409);
  assert.equal(store.branchStock(part.id, 'main'), 14); assert.equal(store.branchStock(part.id, branch.id), 6);
  const mainSale = saleInput('main', 1); const sold = await request('/api/business/sales', { body: mainSale });
  assert.equal((await request('/api/business/sales', { body: mainSale })).sale.id, sold.sale.id);
  await request('/api/business/sales', { body: saleInput(branch.id, 2) });
  assert.equal(store.branchStock(part.id, 'main'), 13); assert.equal(store.branchStock(part.id, branch.id), 4);
  assert.equal(store.inventoryAvailability(part.id).availableQuantity, 0);
  const unavailable = await request('/api/public/shop-orders', { body: intent({ customer: { name: 'Sem saldo', phone: '11999992222' }, items: [{ inventoryId: part.id, quantity: 1 }] }) }, 409);
  assert.match(unavailable.error, /indisponível/);
  await request(`/api/orders/${mainOrder.id}/status`, { body: { status: 'completed' } });
  await request(`/api/orders/${branchOrder.id}/status`, { body: { status: 'completed' } });
  assert.equal(store.branchStock(part.id, 'main'), 8); assert.equal(store.branchStock(part.id, branch.id), 0);
  assert.equal(store.inventoryAvailability(part.id).reservedQuantity, 8);
  const fulfilled = await request(`/api/workshop/store-orders/${shop.id}/status`, { body: { status: 'fulfilled' } });
  assert.ok(fulfilled.saleId, 'a shop delivery must create a financial sale');
  assert.equal(fulfilled.titleIds.length, 1);
  assert.equal(store.branchStock(part.id, 'main'), 0); assert.equal(store.branchStock(part.id, branch.id), 0);
  assert.equal(store.get('inventory', part.id).quantity, 0);
  assert.equal(store.inventoryAvailability(part.id).reservedQuantity, 0);
  const repeated = await request(`/api/workshop/store-orders/${shop.id}/status`, { body: { status: 'fulfilled' } });
  assert.equal(repeated.saleId, fulfilled.saleId); assert.deepEqual(repeated.titleIds, fulfilled.titleIds);
  const total = await request('/api/business/reports');
  assert.equal(total.dre.revenue, 780); assert.equal(total.dre.goodsCost, 200); assert.equal(total.drd.received, 0);
  const mainReport = await request('/api/business/reports?branchId=main');
  const branchReport = await request(`/api/business/reports?branchId=${branch.id}`);
  assert.equal(mainReport.dre.revenue, 530); assert.equal(branchReport.dre.revenue, 250);
  assert.equal(mainReport.dre.goodsCost, 140); assert.equal(branchReport.dre.goodsCost, 60);
  const snapshot = await request('/api/state');
  assert.equal(snapshot.business.sales.length, 3);
  assert.equal(snapshot.business.titles.reduce((sum, item) => sum + item.remaining, 0), 370);
  assert.equal(snapshot.business.settlements.length, 0, 'fulfillment never invents a payment');
});

test('failed shop financial posting rolls back delivery, stock and customer; retry posts one sale and receivable', async (t) => {
  const { request, store, part, openCatalog, reserve } = await fixture(t);
  await openCatalog(40); const shop = await reserve(2);
  const customersBefore = store.list('customers').length;
  // Change the catalog after reservation: fulfillment must use the accepted order price.
  await request('/api/workshop/store-products', { body: { inventoryId: part.id, price: 200, published: true } });
  store.raw.exec("CREATE TRIGGER test_reject_financial_sale BEFORE INSERT ON biz_titles WHEN json_extract(NEW.data,'$.sourceKind')='sale' BEGIN SELECT RAISE(ABORT,'injected ledger failure'); END");
  await request(`/api/workshop/store-orders/${shop.id}/status`, { body: { status: 'fulfilled' } }, 500);
  assert.equal(store.branchStock(part.id, 'main'), 10);
  assert.equal(store.inventoryAvailability(part.id, undefined, 'main').reservedQuantity, 2);
  assert.equal(store.list('customers').length, customersBefore);
  let snapshot = await request('/api/state');
  assert.equal(snapshot.workshop.storeOrders.find(item => item.id === shop.id).status, 'reserved');
  assert.equal(snapshot.business.sales.length, 0); assert.equal(snapshot.business.titles.length, 0); assert.equal(snapshot.business.stockMovements.length, 0);
  store.raw.exec('DROP TRIGGER test_reject_financial_sale');
  const done = await request(`/api/workshop/store-orders/${shop.id}/status`, { body: { status: 'fulfilled' } });
  const repeated = await request(`/api/workshop/store-orders/${shop.id}/status`, { body: { status: 'fulfilled' } });
  assert.equal(repeated.saleId, done.saleId); assert.deepEqual(repeated.titleIds, done.titleIds);
  assert.equal(store.branchStock(part.id, 'main'), 8);
  snapshot = await request('/api/state');
  assert.equal(snapshot.business.sales.length, 1); assert.equal(snapshot.business.sales[0].total, 80);
  assert.equal(snapshot.business.titles.length, 1); assert.equal(snapshot.business.titles[0].remaining, 80);
  assert.equal(snapshot.business.settlements.length, 0); assert.equal(snapshot.business.stockMovements.length, 1);
  assert.equal(snapshot.business.insights.dre.revenue, 80); assert.equal(snapshot.business.insights.dre.goodsCost, 20);
  assert.equal(snapshot.business.insights.drd.received, 0); assert.equal(snapshot.business.insights.kpis.openReceivable, 80);
  const account = await request('/api/business/accounts', { body: { name: 'Banco integração', type: 'bank', openingBalance: 0, branchId: 'main' } });
  const payment = intent({ accountId: account.id, amount: 30, method: 'pix' });
  const settled = await request(`/api/business/titles/${done.titleIds[0]}/settle`, { body: payment });
  assert.equal((await request(`/api/business/titles/${done.titleIds[0]}/settle`, { body: payment })).settlement.id, settled.settlement.id);
  const report = await request('/api/business/reports');
  assert.equal(report.dre.revenue, 80, 'settling a sale does not duplicate competency revenue');
  assert.equal(report.drd.received, 30); assert.equal(report.kpis.openReceivable, 50);
  assert.equal(store.branchStock(part.id, 'main'), 8);
});

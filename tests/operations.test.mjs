import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../server/db.mjs';
import { previewIntake, createIntake, orderSummary, saveOperationsConfig, getOperationsConfig, findSupplierOptions, prepareSupplierRequest, receiveStock, assignMechanic, operationsState } from '../server/operations.mjs';
import { createOrderPdf } from '../server/order-pdf.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'oficina-operations-'));
  const store = createStore(dir);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const mechanic = store.save('mechanics', { name: 'João', commission: { productPercent: 10, servicePercent: 20, hourlyRate: 50, serviceMode: 'both' } });
  const part = store.save('inventory', { sku: 'FILTRO-01', name: 'Filtro de óleo', quantity: 5, cost: 30, salePrice: 100 });
  const service = store.save('services', { name: 'Troca de óleo', price: 200, defaultHours: 2 });
  const intake = (overrides = {}) => ({ customer: { name: 'Maria', phone: '(41) 99999-0000' }, vehicle: { plate: 'BRA2E19', make: 'Marca', model: 'Modelo' }, mechanic: { name: 'Joao' }, items: [{ kind: 'part', sku: part.sku, quantity: 2 }, { kind: 'service', serviceId: service.id, quantity: 1 }], discount: 40, ...overrides });
  return { dir, store, mechanic, part, service, intake };
}

test('direct intake resolves entities, applies cents-based discount and configured product/service/hour commissions atomically', (t) => {
  const { store, part, mechanic, intake } = fixture(t);
  const payload = intake();
  const preview = previewIntake(store, payload);
  assert.equal(store.list('customers').length, 0, 'preview is read only');
  assert.equal(preview.summary.revenue, 360);
  assert.equal(preview.summary.partsRevenue, 180);
  assert.equal(preview.summary.servicesRevenue, 180);
  assert.equal(preview.summary.partsCost, 60);
  assert.equal(preview.summary.productCommission, 18);
  assert.equal(preview.summary.serviceCommission, 36);
  assert.equal(preview.summary.hourCommission, 100);
  assert.equal(preview.summary.totalCommission, 154);
  assert.equal(preview.summary.grossContribution, 146);
  assert.equal(preview.summary.grossContributionPercent, 40.56);
  const created = createIntake(store, payload, { idempotencyKey: 'intake-1' });
  assert.equal(created.order.mechanicId, mechanic.id);
  assert.equal(created.createdCustomer, true);
  assert.equal(created.createdVehicle, true);
  assert.equal(created.order.total, 360);
  assert.equal(store.get('inventory', part.id).quantity, 5, 'creation reserves instead of consuming');
  assert.equal(store.state().inventory[0].reservedQuantity, 2);
  assert.equal(store.state().inventory[0].availableQuantity, 3);
  assert.equal(createIntake(store, payload, { idempotencyKey: 'intake-1' }).order.id, created.order.id);
  assert.equal(store.list('customers').length, 1);
  assert.equal(store.list('orders').length, 1);
  assert.throws(() => createIntake(store, intake({ discount: 0 }), { idempotencyKey: 'intake-1' }), /outro conteúdo/);
  assert.throws(() => createIntake(store, intake({ vehicle: { plate: 'BAD', model: 'Modelo' } })), /placa/);
  assert.equal(store.list('orders').length, 1);
});

test('catalog commission overrides and cent allocation preserve exact totals and completed snapshots', (t) => {
  const { store, part, service, mechanic, intake } = fixture(t);
  store.save('inventory', { commissionPercent: 5 }, part.id);
  store.save('services', { commissionMode: 'hourly', hourlyRate: 7 }, service.id);
  const result = createIntake(store, intake());
  assert.equal(result.summary.productCommission, 9);
  assert.equal(result.summary.serviceCommission, 0);
  assert.equal(result.summary.hourCommission, 14);
  store.save('mechanics', { commission: { productPercent: 99, servicePercent: 99, hourlyRate: 999, serviceMode: 'both' } }, mechanic.id);
  store.transitionOrder(result.order.id, 'completed');
  assert.equal(orderSummary(store, result.order.id).summary.totalCommission, 23, 'agreed snapshot remains stable');
  assert.equal(orderSummary(store, result.order.id).summary.commissionStatus, 'payable');
  assert.throws(() => assignMechanic(store, result.order.id, { id: mechanic.id }), /concluída/);
  const penny = createIntake(store, intake({ vehicle: null, items: [1, 2, 3].map((n) => ({ kind: 'service', description: `Linha ${n}`, quantity: 1, unitPrice: 0.01 })), discount: 0.01 }));
  assert.equal(penny.summary.revenue, 0.02);
  assert.equal(penny.summary.lines.reduce((sum, line) => sum + Math.round(line.discount * 100), 0), 1);
  assert.equal(penny.summary.lines.reduce((sum, line) => sum + Math.round(line.netRevenue * 100), 0), 2);
});

test('service form inherit values do not override mechanic rules and manual quote conversion freezes commissions', (t) => {
  const { store, mechanic, service } = fixture(t);
  // Payload matches the catalog form, whose hidden rate fields still hold zero.
  store.save('services', { commissionMode: 'inherit', commissionPercent: 0, hourlyRate: 0, defaultHours: 1 }, service.id);
  const customer = store.save('customers', { name: 'Cliente manual' });
  const quote = store.save('quotes', { customerId: customer.id, mechanicId: mechanic.id, items: [{ kind: 'service', serviceId: service.id, description: 'Troca manual', quantity: 1, unitPrice: 200, hours: 1 }] });
  store.approveQuote(quote.id);
  const order = store.convertQuote(quote.id);
  assert.equal(order.commissionSnapshot.serviceCommission, 40);
  assert.equal(order.commissionSnapshot.hourCommission, 50);
  store.transitionOrder(order.id, 'completed');
  store.save('mechanics', { commission: { servicePercent: 90, productPercent: 0, hourlyRate: 500, serviceMode: 'both' } }, mechanic.id);
  saveOperationsConfig(store, { commission: { servicePercent: 99 } });
  store.save('services', { commissionMode: 'percent', commissionPercent: 95 }, service.id);
  assert.equal(orderSummary(store, order.id).summary.totalCommission, 90);
  assert.equal(operationsState(store).commissions.completed, 90);
});

test('reservations prevent two orders consuming the same units, receipt and completion are idempotent', (t) => {
  const { store, part, intake } = fixture(t);
  const first = createIntake(store, intake({ items: [{ kind: 'part', inventoryId: part.id, quantity: 4 }], discount: 0 }));
  const second = createIntake(store, intake({ items: [{ kind: 'part', inventoryId: part.id, quantity: 3 }], discount: 0 }));
  assert.equal(second.shortages[0].shortage, 2);
  assert.equal(store.state().inventory[0].reservedQuantity, 5);
  assert.throws(() => store.transitionOrder(second.order.id, 'completed'), /Estoque insuficiente/);
  assert.throws(() => store.save('inventory', { quantity: 4 }, part.id), /reservado/);
  store.transitionOrder(first.order.id, 'completed');
  assert.equal(store.get('inventory', part.id).quantity, 1);
  const receipt = { inventoryId: part.id, quantity: 2, unitCost: 31, requestId: 'receipt-1' };
  receiveStock(store, receipt);
  receiveStock(store, receipt);
  assert.equal(store.get('inventory', part.id).quantity, 3);
  store.transitionOrder(second.order.id, 'completed');
  store.transitionOrder(second.order.id, 'completed');
  assert.equal(store.get('inventory', part.id).quantity, 0);
  assert.equal(store.state().inventory[0].reservedQuantity, 0);
});

test('missing parts become zero-stock items and procurement fills unknown costs without changing commissions', (t) => {
  const { store, mechanic, intake } = fixture(t);
  const result = createIntake(store, intake({ vehicle: null, items: [{ kind: 'part', description: 'Bomba nova', quantity: 1, unitPrice: 400 }], discount: 0 }));
  assert.equal(result.createdInventory.length, 1);
  assert.equal(result.shortages[0].shortage, 1);
  assert.equal(result.summary.partsCost, 0);
  assert.ok(result.summary.warnings.some((warning) => warning.includes('não informado')));
  store.save('mechanics', { commission: { productPercent: 90, servicePercent: 0, hourlyRate: 0, serviceMode: 'percent' } }, mechanic.id);
  receiveStock(store, { inventoryId: result.createdInventory[0], quantity: 1, unitCost: 250 });
  const refreshed = orderSummary(store, result.order.id);
  assert.equal(refreshed.summary.productCommission, 40);
  assert.equal(refreshed.summary.partsCost, 250);
  assert.equal(refreshed.summary.grossContribution, 110);
  assert.equal(refreshed.summary.warnings.some((warning) => warning.includes('não informado')), false);
  assert.equal(refreshed.shortages.length, 0);
});

test('manual or imported inventory cost fills unknown open-order costs without changing agreed commissions', (t) => {
  const { store, mechanic, intake } = fixture(t);
  const result = createIntake(store, intake({ vehicle: null, items: [{ kind: 'part', description: 'Peça sem custo', quantity: 1, unitPrice: 100 }], discount: 0 }));
  const id = result.createdInventory[0];
  store.save('mechanics', { commission: { productPercent: 80, servicePercent: 0, hourlyRate: 0, serviceMode: 'percent' } }, mechanic.id);
  store.save('inventory', { cost: 40, quantity: 1 }, id);
  const summary = orderSummary(store, result.order.id).summary;
  assert.equal(store.get('inventory', id).costKnown, true);
  assert.equal(summary.partsCost, 40);
  assert.equal(summary.productCommission, 10);
  assert.equal(summary.grossContribution, 50);
  store.transitionOrder(result.order.id, 'completed');
  store.save('inventory', { cost: 90 }, id);
  assert.equal(orderSummary(store, result.order.id).summary.partsCost, 40, 'completed cost snapshot remains fixed');
});

test('supplier ranking uses registered offers, shipping, availability and unique suppliers; outbound contact stays a draft', (t) => {
  const { store, part, intake } = fixture(t);
  const suppliers = ['Fornecedor A', 'Fornecedor B', 'Fornecedor C', 'Fornecedor D'].map((name) => store.save('suppliers', { name, phone: '(41) 99999-0000' }));
  const offers = [[10, 5, 3, 10], [8, 20, 1, 10], [14, 0, 2, null], [1, 0, 0, 1]];
  offers.forEach(([unitPrice, shippingCost, deliveryDays, stockQuantity], index) => store.save('supplierOffers', { supplierId: suppliers[index].id, inventoryId: part.id, unitPrice, shippingCost, deliveryDays, stockQuantity, sourceUrl: 'https://example.com/catalogo' }));
  store.save('supplierOffers', { supplierId: suppliers[0].id, inventoryId: part.id, unitPrice: 50, deliveryDays: 8, stockQuantity: 20 });
  const found = findSupplierOptions(store, { inventoryId: part.id, quantity: 2 });
  assert.equal(found.source, 'registered_offers');
  assert.deepEqual(found.options.map((option) => option.supplierName), ['Fornecedor A', 'Fornecedor C', 'Fornecedor B']);
  assert.deepEqual(found.options.map((option) => option.totalPrice), [25, 28, 36]);
  assert.equal(found.options[1].stockConfirmed, false);
  for (const productName of [part.sku.toLowerCase(), 'Filtro de oleo']) {
    const resolved = findSupplierOptions(store, { productName, quantity: 2 });
    assert.equal(resolved.query.inventoryId, part.id);
    assert.deepEqual(resolved.options.map((option) => option.id), found.options.map((option) => option.id));
  }
  saveOperationsConfig(store, { supplierRanking: 'delivery' });
  assert.equal(findSupplierOptions(store, { inventoryId: part.id, quantity: 2 }).options[0].supplierName, 'Fornecedor B');
  const order = createIntake(store, intake()).order;
  const request = prepareSupplierRequest(store, { supplierId: suppliers[0].id, orderId: order.id, inventoryId: part.id, quantity: 2, requestId: 'supplier-1' });
  assert.equal(request.sent, false);
  assert.equal(request.status, 'draft');
  assert.ok(request.whatsappUrl.startsWith('https://wa.me/5541999990000?text='));
  assert.ok(request.content.includes(order.number));
  assert.ok(request.content.includes(order.plate));
  assert.equal(store.list('contactRequests').length, 1);
  assert.equal(findSupplierOptions(store, { productName: 'Sem cotação' }).options.length, 0);
  store.save('inventory', { sku: 'OUTRO-FILTRO', name: part.name, quantity: 1 });
  assert.throws(() => findSupplierOptions(store, { productName: part.name }), /Mais de uma peça/);
  assert.equal(findSupplierOptions(store, { productName: part.sku, quantity: 2 }).options.length, 3);
});

test('automatic fiscal setting prepares only a draft at completion and state separates payable commissions', (t) => {
  const { store, intake } = fixture(t);
  assert.equal(getOperationsConfig(store).executionMode, 'automatic');
  assert.throws(() => saveOperationsConfig(store, { commission: { servicePercent: 101 } }), /100/);
  saveOperationsConfig(store, { autoPrepareInvoice: true, fiscalEmissionAvailable: true });
  assert.equal(getOperationsConfig(store).fiscalEmissionAvailable, false);
  const result = createIntake(store, intake());
  assert.equal(operationsState(store).commissions.pending, 154);
  const completed = store.transitionOrder(result.order.id, 'completed');
  assert.ok(completed.invoiceId);
  assert.equal(store.list('invoices')[0].status, 'draft');
  assert.equal(store.list('invoices')[0].fiscalDocument, false);
  assert.equal(operationsState(store).commissions.pending, 0);
  assert.equal(operationsState(store).commissions.completed, 154);
  assert.equal(operationsState(store).commissions.mechanics[0].payable, 154);
});

test('PDF generation produces separate client and internal copies and paginates long orders', async (t) => {
  const { store, intake, dir } = fixture(t);
  const result = createIntake(store, intake({ vehicle: null, items: Array.from({ length: 55 }, (_, index) => ({ kind: 'service', description: `Serviço de manutenção número ${index + 1} – verificação técnica do veículo`, quantity: 1, unitPrice: 20, hours: 0.5 })), discount: 10 }));
  const customer = store.get('customers', result.order.customerId);
  const client = await createOrderPdf({ ...result, customer, company: { name: 'Oficina teste' } });
  const internal = await createOrderPdf({ ...result, customer, company: { name: 'Oficina teste' }, internal: true });
  assert.equal(client.subarray(0, 4).toString(), '%PDF');
  assert.equal(internal.subarray(0, 4).toString(), '%PDF');
  assert.ok(client.length > 4000);
  assert.ok(internal.length > client.length);
  assert.ok((client.toString('latin1').match(/\/Type \/Page\b/g) || []).length > 1);
  const small = await createOrderPdf({ ...result, order: { ...result.order, items: result.order.items.slice(0, 1), subtotal: 20, discount: 0, total: 20 }, customer, company: { name: 'Oficina teste' } });
  assert.equal((small.toString('latin1').match(/\/Type \/Page\b/g) || []).length, 1, 'footer must not create blank pages');
  writeFileSync(join(dir, 'client.pdf'), client);
});

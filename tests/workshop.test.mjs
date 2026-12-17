import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStore } from '../server/db.mjs';
import { createWorkshopService, inspectWorkshopFile } from '../server/workshop.mjs';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6U6kAAAAASUVORK5CYII=', 'base64');
function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'oficina-workshop-')); const store = createStore(directory); let current = Date.parse('2026-12-12T12:00:00Z');
  const service = createWorkshopService(store, directory, { ...options, clock: () => new Date(current) });
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const customer = store.save('customers', { name: 'Cliente de teste' }); const mechanic = store.save('mechanics', { name: 'Mecânico de teste', commission: { servicePercent: 20, productPercent: 5, hourlyRate: 0, serviceMode: 'percent' } });
  const part = store.save('inventory', { sku: 'TESTE-P1', name: 'Peça de teste', quantity: 10, cost: 20, salePrice: 50 });
  const catalogService = store.save('services', { name: 'Serviço teste', price: 100, defaultHours: 2 });
  const makeOrder = (quantity = 1) => { const quote = store.save('quotes', { customerId: customer.id, mechanicId: mechanic.id, items: [{ kind: 'part', inventoryId: part.id, description: part.name, quantity, unitPrice: 50 }, { kind: 'service', serviceId: catalogService.id, description: catalogService.name, quantity: 1, unitPrice: 100, hours: 2 }] }); store.approveQuote(quote.id); return store.convertQuote(quote.id); };
  return { directory, store, service, customer, mechanic, part, catalogService, makeOrder, advance: (seconds) => { current += seconds * 1000; } };
}

test('floor prevents double allocation of a bay and completed order regression', (t) => {
  const { service, store, makeOrder } = fixture(t); const first = makeOrder(); const second = makeOrder();
  service.saveSettings({ bays: [{ id: 'box-a', name: 'Box A', active: true }] });
  service.saveFloor(first.id, { bayId: 'box-a', stage: 'repair', priority: 'high', dueAt: '2026-12-13T15:00:00Z' });
  assert.throws(() => service.saveFloor(second.id, { bayId: 'box-a' }), /ocupado/);
  assert.throws(() => service.saveSettings({ bays: [] }), /Libere/);
  store.transitionOrder(first.id, 'completed');
  assert.equal(service.orderState(first.id).operation.stage, 'closed');
  assert.throws(() => service.saveFloor(first.id, { stage: 'repair' }), /encerrada/);
  service.saveFloor(second.id, { bayId: 'box-a' });
});

test('checklists validate mandatory responses, blocking failures and evidence ownership', async (t) => {
  const { service, makeOrder } = fixture(t); const order = makeOrder(); const other = makeOrder();
  const template = service.saveChecklistTemplate({ name: 'Inspeção', requiredForCompletion: true, autoApply: true, items: [{ id: 'brake', label: 'Freios', type: 'condition', required: true, blocksCompletion: true }, { id: 'photo', label: 'Foto da entrada', type: 'photo', required: true }, { id: 'km', label: 'Quilometragem', type: 'number', required: true }] });
  assert.throws(() => service.assertOrderCompletion(order.id), /checklist obrigatório/);
  const run = service.startChecklist(order.id, template.id); assert.equal(service.startChecklist(order.id, template.id).id, run.id);
  const file = await service.uploadFile(order.id, PNG, 'entrada.png'); const foreign = await service.uploadFile(other.id, PNG, 'outra.png');
  assert.throws(() => service.saveChecklist(run.id, { answers: { photo: { evidenceIds: [foreign.id] } } }), /própria OS/);
  assert.throws(() => service.saveChecklist(run.id, { complete: true, answers: { brake: { value: 'fail' }, photo: { evidenceIds: [file.id] }, km: { value: 0 } } }), /Resolva/);
  assert.throws(() => service.saveChecklist(run.id, { complete: true, answers: { brake: { value: 'pass' } } }), /obrigatório/);
  const done = service.saveChecklist(run.id, { complete: true, answers: { brake: { value: 'pass' }, photo: { evidenceIds: [file.id] }, km: { value: 0 } } });
  assert.equal(done.status, 'completed'); assert.equal(service.assertOrderCompletion(order.id), true);
  assert.throws(() => service.saveChecklist(run.id, { answers: {} }), /registro original/);
});

test('timers enforce a single running job per mechanic and calculate actual labor cost', (t) => {
  const { service, mechanic, makeOrder, advance } = fixture(t); const first = makeOrder(); const second = makeOrder();
  service.saveLaborRate({ mechanicId: mechanic.id, hourlyCost: 60, dailyCapacityHours: 8 });
  let timer = service.timer({ action: 'start', orderId: first.id, mechanicId: mechanic.id, requestId: 'timer-start-001' });
  assert.throws(() => service.timer({ action: 'start', orderId: second.id, mechanicId: mechanic.id }), /andamento/);
  assert.throws(() => service.assertOrderCompletion(first.id), /apontamentos ativos/);
  advance(1800); timer = service.timer({ id: timer.id, action: 'pause' }); assert.equal(timer.elapsedSeconds, 1800);
  advance(900); timer = service.timer({ id: timer.id, action: 'resume' }); advance(3600); timer = service.timer({ id: timer.id, action: 'finish' });
  assert.equal(timer.elapsedSeconds, 5400); assert.equal(service.assertOrderCompletion(first.id), true);
  const result = service.productivity().rows[0]; assert.equal(result.workedHours, 1.5); assert.equal(result.laborCost, 90); assert.equal(result.efficiencyPercent, 133.33);
  assert.throws(() => service.timer({ id: timer.id, action: 'resume' }), /finalizado/);
});

test('custom fields keep types, mandatory values and populated definitions stable', (t) => {
  const { service, makeOrder } = fixture(t); const order = makeOrder();
  const field = service.saveCustomField({ entity: 'orders', key: 'nivel_combustivel', label: 'Nível de combustível', type: 'select', options: ['Vazio', 'Meio', 'Cheio'], required: true });
  assert.throws(() => service.saveCustomValues('orders', order.id, { values: {} }), /obrigatório/);
  assert.throws(() => service.saveCustomValues('orders', order.id, { values: { nivel_combustivel: 'Inválido' } }), /Opção inválida/);
  service.saveCustomValues('orders', order.id, { values: { nivel_combustivel: 'Meio' } });
  assert.throws(() => service.saveCustomField({ type: 'number' }, field.id), /mantém sua entidade/);
  assert.equal(service.assertOrderCompletion(order.id), true);
});

test('simple signature stores immutable document hashes, requires consent and detects later changes or tampering', async (t) => {
  const { service, store, makeOrder } = fixture(t); const order = makeOrder(); const preview = service.signaturePreview(order.id);
  const payload = { name: 'Cliente de teste', consent: true, expectedDocumentHash: preview.documentHash, requestId: 'signature-001', strokes: [[{ x: 0.1, y: 0.3 }, { x: 0.8, y: 0.6 }]] };
  await assert.rejects(service.signOrder(order.id, { ...payload, consent: false }), /concordar/);
  const signature = await service.signOrder(order.id, payload); const repeated = await service.signOrder(order.id, payload); assert.equal(repeated.id, signature.id);
  assert.equal((await service.verifySignature(signature.id)).valid, true); assert.equal((await service.verifySignature(signature.id)).currentOrderMatches, true);
  const document = await service.signedDocument(signature.id); assert.equal(document.buffer.subarray(0, 4).toString(), '%PDF');
  const certificate = await service.signatureCertificate(signature.id); assert.equal(certificate.subarray(0, 4).toString(), '%PDF');
  store.save('orders', { notes: 'Condição alterada após a assinatura' }, order.id);
  const verification = await service.verifySignature(signature.id); assert.equal(verification.valid, true); assert.equal(verification.currentOrderMatches, false);
  await assert.rejects(service.signOrder(order.id, payload), /mudou/);
  service.saveSettings({ requireSignatureOnCompletion: true }); assert.throws(() => service.assertOrderCompletion(order.id), /versão atual/);
  const stored = service.get('signatures', signature.id); store.raw.prepare('UPDATE ws_records SET data=? WHERE kind=? AND id=?').run(JSON.stringify({ ...stored, signerName: 'Adulteração' }), 'signatures', signature.id);
  assert.equal((await service.verifySignature(signature.id)).valid, false);
});

test('deactivating a custom field preserves its historical value without blocking completion', (t) => {
  const { service, makeOrder } = fixture(t); const order = makeOrder();
  const archived = service.saveCustomField({ entity: 'orders', key: 'old_reference', label: 'Referência anterior', type: 'text', required: true });
  service.saveCustomValues('orders', order.id, { values: { old_reference: 'Referência preservada' } });
  service.saveCustomField({ active: false }, archived.id);
  service.saveCustomField({ entity: 'orders', key: 'current_reference', label: 'Referência atual', type: 'text', required: true });
  const result = service.saveCustomValues('orders', order.id, { values: { old_reference: 'Tentativa de alterar campo arquivado', current_reference: 'Valor atual' } });
  assert.equal(result.values.old_reference, 'Referência preservada');
  assert.equal(result.values.current_reference, 'Valor atual');
  assert.equal(service.assertOrderCompletion(order.id), true);
  assert.throws(() => service.saveCustomValues('orders', order.id, { values: { unknown: 'Valor', current_reference: 'Atual' } }), /indisponível/);
});

test('catalog reservations participate in core stock checks and fulfillment/cancellation are atomic', (t) => {
  const { service, store, part, makeOrder } = fixture(t);
  service.saveSettings({ storefront: { enabled: true } }); service.saveStoreProduct({ inventoryId: part.id, published: true, price: 60 });
  const payload = { requestId: 'shop-order-0001', customer: { name: 'Cliente loja', phone: 'Contato de teste' }, items: [{ inventoryId: part.id, quantity: 7 }] };
  const purchase = service.placeStoreOrder(payload); assert.equal(purchase.total, 420); assert.equal(service.placeStoreOrder(payload).id, purchase.id); assert.equal(store.get('inventory', part.id).quantity, 10);
  assert.equal(store.inventoryAvailability(part.id).availableQuantity, 3); assert.equal(store.inventoryAvailability(part.id, undefined, 'main').reservedQuantity, 7);
  assert.throws(() => service.placeStoreOrder({ ...payload, requestId: 'shop-order-0002', items: [{ inventoryId: part.id, quantity: 4 }] }), /indisponível/);
  assert.throws(() => store.save('inventory', { quantity: 6 }, part.id), /reserv/);
  const workOrder = makeOrder(3); assert.equal(store.inventoryAvailability(part.id).availableQuantity, 0);
  service.transitionStoreOrder(purchase.id, { status: 'fulfilled' }); service.transitionStoreOrder(purchase.id, { status: 'fulfilled' }); assert.equal(store.get('inventory', part.id).quantity, 3);
  store.transitionOrder(workOrder.id, 'completed'); assert.equal(store.get('inventory', part.id).quantity, 0);
  assert.throws(() => service.transitionStoreOrder(purchase.id, { status: 'cancelled' }), /encerrado/);
  const catalog = service.publicCatalog(); assert.equal(catalog.products[0].availableQuantity, 0); assert.equal(JSON.stringify(catalog).includes('cost'), false); assert.equal(JSON.stringify(catalog).includes('Cliente loja'), false);
});

test('expired storefront holds release availability, remain auditable and cannot be fulfilled', (t) => {
  const { service, store, part, advance } = fixture(t);
  service.saveSettings({ storefront: { enabled: true, reservationHours: 0.25 } }); service.saveStoreProduct({ inventoryId: part.id, published: true });
  const entry = service.placeStoreOrder({ requestId: 'shop-expiry-0001', customer: { name: 'Teste', phone: 'Teste' }, items: [{ inventoryId: part.id, quantity: 2 }] });
  assert.equal(store.inventoryAvailability(part.id).availableQuantity, 8); advance(901); assert.equal(store.inventoryAvailability(part.id).availableQuantity, 10);
  assert.equal(service.state().workshop.storeOrders[0].status, 'expired'); assert.throws(() => service.transitionStoreOrder(entry.id, { status: 'fulfilled' }), /expirou/);
  service.transitionStoreOrder(entry.id, { status: 'cancelled' }); assert.equal(store.get('inventory', part.id).quantity, 10);
});

test('uploads validate content, enforce cloud limits and labels use requested physical dimensions', async (t) => {
  const { service, makeOrder, part } = fixture(t, { cloud: true }); const order = makeOrder();
  assert.throws(() => inspectWorkshopFile(Buffer.from('<svg onload="alert(1)"/>'), 'foto.png'), /Formato inválido/);
  assert.throws(() => inspectWorkshopFile(Buffer.from('%PDF-1.7\n/JavaScript (evil)\n%%EOF'), 'ativo.pdf'), /scripts/);
  assert.throws(() => inspectWorkshopFile(Buffer.alloc(3 * 1024 * 1024 + 1), 'video.mp4', { cloud: true }), /3 MB/);
  const file = await service.uploadFile(order.id, PNG, '../../foto.png'); assert.equal(file.name, 'foto.png'); assert.deepEqual((await service.fileContent(file.id)).buffer, PNG);
  assert.equal((await service.uploadFile(order.id, PNG, 'copia.png')).id, file.id);
  const label = service.saveLabelTemplate({ name: 'Produto', widthMm: 60, heightMm: 40, fields: ['name', 'sku', 'salePrice'] }); const pdf = await service.labelsPdf({ templateId: label.id, inventoryIds: [part.id], copies: 2 });
  assert.equal(pdf.subarray(0, 4).toString(), '%PDF'); assert.equal((pdf.toString('latin1').match(/\/Type \/Page\b/g) || []).length, 2);
  await assert.rejects(service.labelsPdf({ templateId: label.id, inventoryIds: [part.id], copies: 201 }), /cópias/);
});

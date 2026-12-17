import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createStore } from '../server/db.mjs';
import { createBusinessService, parseNfeXml } from '../server/business.mjs';
import { createWorkshopService } from '../server/workshop.mjs';

const day = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
const req = fields => ({ requestId: randomUUID(), ...fields });
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'oficina-business-')), store = createStore(directory), business = createBusinessService(store);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const supplier = store.save('suppliers', { name: 'Fornecedor do teste', active: true });
  const customer = store.save('customers', { name: 'Cliente do teste', document: '11144477735' });
  const part = store.save('inventory', { sku: 'TEST-01', name: 'Filtro de teste', quantity: 10, cost: 10, salePrice: 30 });
  const bank = business.saveAccount({ name: 'Banco do teste', type: 'bank', openingBalance: 1000, openingDate: '2020-01-01' });
  const order = (quantity = 1, extra = {}) => { const q = store.save('quotes', { customerId: customer.id, items: [{ kind: 'part', inventoryId: part.id, description: part.name, quantity, unitPrice: 30 }, { kind: 'service', description: 'Serviço do teste', quantity: 1, unitPrice: 70 }], ...extra }); store.approveQuote(q.id); return store.convertQuote(q.id); };
  return { directory, store, business, supplier, customer, part, bank, order };
}

test('storefront delivery creates one sale and open receivable using the reserved price and a single stock debit', t => {
  const { directory, store, business, part, customer, order } = fixture(t);
  const workshop = createWorkshopService(store, directory, { onStoreFulfillment: entry => business.fulfillStoreOrder(entry) });
  workshop.saveSettings({ storefront: { enabled: true } });
  workshop.saveStoreProduct({ inventoryId: part.id, title: part.name, price: 17.5, published: true });
  order(4);
  const placed = workshop.placeStoreOrder(req({ customer: { name: customer.name, phone: '11912345678', email: 'retirada@example.test' }, items: [{ inventoryId: part.id, quantity: 2 }] }));
  assert.equal(store.branchStock(part.id), 10);
  assert.equal(store.inventoryAvailability(part.id, undefined, 'main').availableQuantity, 4);
  workshop.saveStoreProduct({ inventoryId: part.id, title: part.name, price: 99, published: true });
  const delivered = workshop.transitionStoreOrder(placed.id, { status: 'fulfilled' });
  assert.equal(delivered.financialStatus, 'receivable'); assert.equal(delivered.paymentStatus, 'not_processed');
  const sale = business.get('sales', delivered.saleId);
  assert.equal(sale.source, 'storefront'); assert.equal(sale.storeOrderId, placed.id);
  assert.equal(sale.total, 35); assert.equal(sale.items[0].unitPrice, 17.5);
  assert.notEqual(sale.customerId, customer.id, 'a homonym is not silently treated as an existing customer');
  assert.equal(store.get('customers', sale.customerId).phone, '11912345678');
  assert.equal(store.branchStock(part.id), 8); assert.equal(store.inventoryAvailability(part.id, undefined, 'main').availableQuantity, 4);
  assert.equal(business.list('settlements').length, 0);
  assert.equal(business.state().business.titles[0].remaining, 35);
  assert.equal(business.insights().dre.revenue, 35); assert.equal(business.insights().drd.received, 0);
  assert.equal(workshop.transitionStoreOrder(placed.id, { status: 'fulfilled' }).saleId, sale.id);
  assert.equal(business.fulfillStoreOrder(workshop.get('storeOrders', placed.id)).sale.id, sale.id);
  assert.equal(business.list('sales').length, 1); assert.equal(business.list('titles').length, 1); assert.equal(business.list('stockMovements').length, 1);
  assert.equal(store.list('customers').length, 2); assert.equal(store.branchStock(part.id), 8);
  assert.throws(() => business.fulfillStoreOrder({ ...workshop.get('storeOrders', placed.id), total: 100 }), /diverge/);
});

test('failed storefront financial completion restores reservation, customer creation, stock and ledger together', t => {
  const { directory, store, business, part } = fixture(t);
  let rejectCompletion = true;
  const workshop = createWorkshopService(store, directory, { onStoreFulfillment: entry => {
    const result = business.fulfillStoreOrder(entry);
    if (rejectCompletion) throw new Error('Falha de integração após geração da venda');
    return result;
  } });
  workshop.saveSettings({ storefront: { enabled: true } });
  workshop.saveStoreProduct({ inventoryId: part.id, title: part.name, price: 30, published: true });
  const placed = workshop.placeStoreOrder(req({ customer: { name: 'Cliente da retirada', phone: '11912345678' }, items: [{ inventoryId: part.id, quantity: 2 }] }));
  assert.throws(() => workshop.transitionStoreOrder(placed.id, { status: 'fulfilled' }), /Falha de integração/);
  assert.equal(workshop.get('storeOrders', placed.id).status, 'reserved');
  assert.equal(store.branchStock(part.id), 10); assert.equal(store.inventoryAvailability(part.id, undefined, 'main').availableQuantity, 8);
  assert.equal(business.list('sales').length, 0); assert.equal(business.list('titles').length, 0); assert.equal(store.list('customers').length, 1);
  rejectCompletion = false;
  const delivered = workshop.transitionStoreOrder(placed.id, { status: 'fulfilled' });
  assert.equal(business.get('sales', delivered.saleId).total, 60); assert.equal(store.branchStock(part.id), 8);
  assert.equal(business.list('sales').length, 1); assert.equal(store.list('customers').length, 2);
});

test('partial purchase receipts balance cents, stock, installments and idempotency atomically', t => {
  const { business, supplier, part, store } = fixture(t);
  const purchase = business.createPurchase(req({ supplierId: supplier.id, items: [{ inventoryId: part.id, quantity: 3, unitCost: 10 }], charges: 0.01 }));
  assert.equal(store.branchStock(part.id), 10);
  const first = req({ items: [{ itemId: purchase.items[0].id, quantity: 1 }], dueDate: day() });
  const received = business.receivePurchase(purchase.id, first);
  assert.equal(received.receipt.total, 10);
  assert.equal(business.receivePurchase(purchase.id, first).receipt.id, received.receipt.id);
  assert.equal(store.branchStock(part.id), 11);
  assert.equal(business.list('receipts').length, 1);
  assert.equal(business.get('purchases', purchase.id).status, 'partial');
  assert.throws(() => business.receivePurchase(purchase.id, { ...first, items: [{ itemId: purchase.items[0].id, quantity: 2 }] }), /outros dados/);
  const beforeCost = store.get('inventory', part.id).cost;
  assert.throws(() => business.receivePurchase(purchase.id, req({ items: [{ itemId: purchase.items[0].id, quantity: 2 }], installments: [{ dueDate: day(), amount: 19 }] })), /soma das parcelas/);
  assert.equal(store.branchStock(part.id), 11, 'failed payable validation rolls stock back');
  assert.equal(store.get('inventory', part.id).cost, beforeCost);
  assert.equal(business.list('stockMovements').length, 1);
  const final = business.receivePurchase(purchase.id, req({ items: [{ itemId: purchase.items[0].id, quantity: 2 }], dueDate: day() }));
  assert.equal(final.receipt.total, 20.01);
  assert.equal(final.purchase.status, 'received');
  assert.equal(store.branchStock(part.id), 13);
  assert.equal(business.list('titles').reduce((n, row) => n + row.amountCents, 0), 3001);
  assert.equal(store.list('records').length, 0, 'new ledger does not mirror old financial records');
});

test('partial settlements preserve principal and reject overpayment, invalid values and future realization', t => {
  const { business, bank } = fixture(t);
  const batch = business.createTitle(req({ direction: 'receivable', amount: 300, description: 'Contrato', competenceDate: '2020-01-02', installments: [{ dueDate: '2020-02-01', amount: 100 }, { dueDate: '2020-03-01', amount: 200 }] }));
  const payload = req({ accountId: bank.id, amount: 40, date: '2020-02-01', method: 'pix' });
  const paid = business.settleTitle(batch.titles[0].id, payload);
  assert.equal(paid.title.remaining, 60);
  assert.equal(paid.title.status, 'partial');
  assert.equal(business.settleTitle(batch.titles[0].id, payload).settlement.id, paid.settlement.id);
  assert.equal(business.balance(bank.id), 104000);
  assert.throws(() => business.settleTitle(batch.titles[0].id, { ...payload, requestId: randomUUID(), amount: 61 }), /saldo em aberto/);
  assert.throws(() => business.settleTitle(batch.titles[0].id, { ...payload, requestId: randomUUID(), amount: -1 }), /positivo/);
  assert.throws(() => business.settleTitle(batch.titles[0].id, req({ accountId: bank.id, amount: Infinity })), /finito|positivo/);
  assert.throws(() => business.settleTitle(batch.titles[0].id, req({ accountId: bank.id, amount: 1, date: '2999-01-01' })), /futura/);
  const final = business.settleTitle(batch.titles[0].id, req({ accountId: bank.id, amount: 60, date: '2020-02-02', method: 'pix' }));
  assert.equal(final.title.status, 'settled');
  assert.equal(business.list('settlements').length, 2);
  assert.equal(business.insights({ from: '2020-01-01', to: '2020-12-31' }).dre.revenue, 300, 'installments sum to one competency revenue');
  assert.equal(business.insights({ from: '2020-01-01', to: '2020-12-31' }).drd.received, 100);
});

test('completed OS creates receivables once while reports do not duplicate OS revenue', t => {
  const { business, store, bank, order } = fixture(t), os = order();
  assert.throws(() => business.generateOrderTitles(os.id, req({})), /Conclua/);
  assert.equal(business.insights().dre.revenue, 0);
  store.transitionOrder(os.id, 'completed');
  const first = business.generateOrderTitles(os.id, req({ installments: [{ dueDate: day(), amount: 30 }, { dueDate: day(), amount: 70 }] }));
  const second = business.generateOrderTitles(os.id, req({}));
  assert.equal(second.alreadyGenerated, true);
  assert.deepEqual(second.titles.map(t => t.id), [...first.titles].reverse().map(t => t.id));
  assert.equal(business.list('titles').length, 2);
  business.settleTitle(first.titles[0].id, req({ accountId: bank.id, amount: 30, method: 'pix' }));
  const report = business.insights();
  assert.equal(report.dre.revenue, 100);
  assert.equal(report.dre.goodsCost, 10);
  assert.equal(report.drd.received, 30);
  assert.equal(report.kpis.openReceivable, 70);
});

test('POS enforces branch availability and OS reservations; finalization and receipts cannot repeat', t => {
  const { business, store, part, bank, customer, order } = fixture(t);
  order(8);
  const sale = req({ customerId: customer.id, items: [{ inventoryId: part.id, quantity: 2, unitPrice: 30 }], payments: [{ accountId: bank.id, method: 'pix', amount: 20 }], installments: [{ dueDate: day(), amount: 60 }] });
  assert.throws(() => business.createSale({ ...sale, requestId: randomUUID(), items: [{ inventoryId: part.id, quantity: 3, unitPrice: 30 }] }), /Saldo disponível insuficiente/);
  assert.equal(business.list('sales').length, 0);
  const created = business.createSale(sale);
  assert.equal(created.remaining, 40);
  assert.equal(store.branchStock(part.id), 8);
  assert.equal(store.inventoryAvailability(part.id, undefined, 'main').availableQuantity, 0);
  assert.equal(business.createSale(sale).sale.id, created.sale.id);
  assert.equal(business.list('settlements').length, 1);
  assert.equal(store.branchStock(part.id), 8);
  const branch = business.saveBranch({ name: 'Filial B' });
  assert.throws(() => business.createSale(req({ branchId: branch.id, customerId: customer.id, items: [{ inventoryId: part.id, quantity: 1, unitPrice: 30 }] })), /Saldo disponível insuficiente/);
  assert.equal(business.insights().dre.revenue, 60, 'open OS is not recognized as revenue');
  assert.equal(business.insights().dre.goodsCost, 20);
  assert.equal(business.insights().drd.received, 20);
});

test('invalid mixed payment rolls an entire sale back including all stock lines and titles', t => {
  const { business, store, part, customer, bank } = fixture(t);
  const second = store.save('inventory', { sku: 'SECOND', name: 'Segundo produto', quantity: 2, cost: 5, salePrice: 15 });
  const before = store.list('activities').length;
  assert.throws(() => business.createSale(req({ customerId: customer.id, items: [{ inventoryId: part.id, quantity: 1, unitPrice: 30 }, { inventoryId: second.id, quantity: 1, unitPrice: 15 }], payments: [{ accountId: bank.id, amount: 20, method: 'pix' }, { accountId: bank.id, amount: 25, method: 'cash' }] })), /dinheiro/);
  assert.equal(store.branchStock(part.id), 10); assert.equal(store.branchStock(second.id), 2);
  assert.equal(business.list('sales').length, 0); assert.equal(business.list('titles').length, 0); assert.equal(business.list('settlements').length, 0);
  assert.equal(store.list('activities').length, before);
  assert.throws(() => business.createSale(req({ customerId: customer.id, items: [{ inventoryId: second.id, quantity: 2, unitPrice: 15 }, { inventoryId: second.id, quantity: 1, unitPrice: 15 }] })), /Saldo disponível insuficiente/);
});

test('cash reconciles opening and closing differences without recording supplies as revenue', t => {
  const { business, part, bank } = fixture(t);
  const cash = business.saveAccount({ name: 'Gaveta', type: 'cash', openingBalance: 100 });
  const session = business.openCash(req({ accountId: cash.id, openingAmount: 90, operator: 'Operador do teste' }));
  assert.equal(session.openingVariance, -10);
  assert.throws(() => business.openCash(req({ accountId: cash.id, openingAmount: 90, operator: 'Outro' })), /já possui/);
  business.cashMovement(session.id, req({ kind: 'supply', amount: 20, counterpartyAccountId: bank.id, reason: 'Troco' }));
  business.createSale(req({ items: [{ inventoryId: part.id, quantity: 1, unitPrice: 30 }], payments: [{ accountId: cash.id, amount: 30, method: 'cash' }] }));
  business.cashMovement(session.id, req({ kind: 'withdrawal', amount: 10, counterpartyAccountId: bank.id, reason: 'Depósito' }));
  assert.equal(business.state().business.cashSessions[0].expectedAmount, 130);
  assert.throws(() => business.cashMovement(session.id, req({ kind: 'withdrawal', amount: 131, reason: 'Excesso' })), /supera/);
  assert.throws(() => business.closeCash(session.id, req({ countedAmount: 125 })), /Justificativa|justificativa/);
  const close = req({ countedAmount: 125, notes: 'Conferência de abertura e fechamento do teste' });
  const result = business.closeCash(session.id, close);
  assert.equal(result.variance, -5); assert.equal(result.accountingVariance, -15);
  assert.equal(business.balance(cash.id), 12500); assert.equal(business.balance(bank.id), 99000);
  assert.equal(business.closeCash(session.id, close).id, result.id);
  assert.equal(business.list('cashMovements').filter(m => m.kind === 'reconciliation').length, 1);
  assert.throws(() => business.cashMovement(session.id, req({ kind: 'supply', amount: 1, reason: 'Fechado' })), /fechado/);
  const report = business.insights(); assert.equal(report.dre.revenue, 30); assert.equal(report.drd.funding, 0); assert.equal(report.drd.reconciliation, -15); assert.equal(report.drd.netChange, 15);
});

test('old financial records are explicitly reconciled once without duplicating their original row', t => {
  const { business, bank, store } = fixture(t);
  const record = store.save('records', { date: '2020-05-01', description: 'Recebimento antigo', amount: 50, type: 'income' });
  const title = business.createTitle(req({ direction: 'receivable', description: 'Venda antiga conciliada', amount: 50, competenceDate: '2020-04-01', dueDate: '2020-05-01' })).titles[0];
  assert.equal(business.insights().historical.count, 1);
  business.settleTitle(title.id, req({ accountId: bank.id, amount: 50, date: '2020-05-01', sourceRecordId: record.id, method: 'transfer' }));
  const other = business.createTitle(req({ direction: 'receivable', description: 'Outro', amount: 50 })).titles[0];
  assert.throws(() => business.settleTitle(other.id, req({ accountId: bank.id, amount: 50, date: '2020-05-01', sourceRecordId: record.id, method: 'transfer' })), /já foi conciliado/);
  assert.equal(store.list('records').length, 1);
  assert.equal(business.state().business.unreconciledRecords.length, 0);
  assert.equal(business.insights().drd.received, 50);
  assert.equal(business.insights().historical.count, 0);
});

test('branch transfer is balanced and idempotent and cannot take quantities reserved in an OS', t => {
  const { business, store, part, order } = fixture(t), branch = business.saveBranch({ name: 'Outra unidade' });
  const transfer = req({ inventoryId: part.id, fromBranchId: 'main', toBranchId: branch.id, quantity: 4, reason: 'Reposição' });
  const moved = business.transferStock(transfer);
  assert.equal(business.transferStock(transfer).id, moved.id);
  assert.equal(store.branchStock(part.id, 'main'), 6); assert.equal(store.branchStock(part.id, branch.id), 4); assert.equal(store.get('inventory', part.id).quantity, 10);
  order(5);
  assert.throws(() => business.transferStock(req({ ...transfer, requestId: randomUUID(), quantity: 2 })), /Saldo disponível insuficiente/);
  assert.equal(store.branchStock(part.id, branch.id), 4);
  assert.equal(business.list('stockMovements').length, 2);
  assert.equal(business.insights().dre.revenue, 0);
});

test('fiscal drafts allocate discounts and keep mercadorias/services separated without tax issuance', t => {
  const { business, store, order } = fixture(t), os = order(1, { discount: 10 });
  store.transitionOrder(os.id, 'completed');
  const goods = business.prepareFiscal(req({ documentType: 'nfe', sourceKind: 'order', sourceId: os.id }));
  const services = business.prepareFiscal(req({ documentType: 'nfse', sourceKind: 'order', sourceId: os.id }));
  const combined = business.prepareFiscal(req({ documentType: 'conjugated', sourceKind: 'order', sourceId: os.id }));
  assert.equal(goods.total, 27); assert.equal(services.total, 63); assert.equal(combined.total, 90);
  assert.equal(goods.items.every(i => i.kind === 'part'), true); assert.equal(services.items.every(i => i.kind === 'service'), true);
  assert.equal(goods.status, 'draft'); assert.equal(goods.fiscalDocument, false); assert.equal(goods.transmitted, false); assert.equal(goods.authorization, null);
  assert.equal(combined.missingFields.some(f => f.includes('conjugada')), true);
  assert.equal(business.prepareFiscal(req({ documentType: 'nfe', sourceKind: 'order', sourceId: os.id })).id, goods.id);
  assert.equal(business.list('fiscalDrafts').length, 3);
});

function invoiceXml({ recipient = '11222333000181', environment = '1', status = '100', total = '22.00' } = {}) {
  const prefix = '3526011234567800019555001000000001112345678';
  assert.equal(prefix.length, 43);
  let weight = 2, sum = 0; for (let i = 42; i >= 0; i--) { sum += Number(prefix[i]) * weight; weight = weight === 9 ? 2 : weight + 1; }
  const mod = 11 - sum % 11, digit = mod >= 10 ? 0 : mod, key = prefix + digit;
  return `<?xml version="1.0" encoding="UTF-8"?><nfeProc xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00"><NFe><infNFe Id="NFe${key}" versao="4.00"><ide><cUF>35</cUF><cNF>12345678</cNF><mod>55</mod><serie>1</serie><nNF>1</nNF><dhEmi>2026-01-01T10:00:00-03:00</dhEmi><tpNF>1</tpNF><tpEmis>1</tpEmis><cDV>${digit}</cDV><tpAmb>${environment}</tpAmb></ide><emit><CNPJ>12345678000195</CNPJ><xNome>Fornecedor XML teste</xNome><IE>110042490114</IE><enderEmit><xLgr>Rua do teste</xLgr><nro>1</nro><xMun>Teste</xMun><UF>SP</UF></enderEmit></emit><dest><CNPJ>${recipient}</CNPJ><xNome>Oficina teste</xNome></dest><det nItem="1"><prod><cProd>XML-01</cProd><xProd>Peça importada</xProd><NCM>87089990</NCM><CFOP>5102</CFOP><uCom>UN</uCom><qCom>2.0000</qCom><vUnCom>10.0000</vUnCom><vProd>20.00</vProd></prod></det><total><ICMSTot><vProd>20.00</vProd><vFrete>2.00</vFrete><vNF>${total}</vNF></ICMSTot></total><cobr><dup><nDup>1</nDup><dVenc>2026-02-01</dVenc><vDup>11.00</vDup></dup><dup><nDup>2</nDup><dVenc>2026-03-01</dVenc><vDup>11.00</vDup></dup></cobr></infNFe></NFe><protNFe versao="4.00"><infProt><tpAmb>${environment}</tpAmb><chNFe>${key}</chNFe><nProt>135260000000001</nProt><cStat>${status}</cStat></infProt></protNFe></nfeProc>`;
}

test('NF-e parser validates key/protocol, rejects entities, namespaces, duplicates and non-production data', () => {
  const xml = invoiceXml(), value = parseNfeXml(xml);
  assert.equal(value.items.length, 1); assert.equal(value.total, 22); assert.equal(value.installments.length, 2);
  assert.throws(() => parseNfeXml(xml.replace('<nfeProc', '<!DOCTYPE root [<!ENTITY x SYSTEM "file:///etc/passwd">]><nfeProc')), /DTD|entidades/);
  assert.throws(() => parseNfeXml(invoiceXml({ environment: '2' })), /homologação/);
  assert.throws(() => parseNfeXml(invoiceXml({ status: '101' })), /autorizado/);
  assert.throws(() => parseNfeXml(xml.replace('http://www.portalfiscal.inf.br/nfe', 'https://malicious.invalid/nfe')), /Namespace/);
  assert.throws(() => parseNfeXml(xml.replace('<mod>55</mod>', '<mod>55</mod><mod>55</mod>')), /Estrutura/);
  assert.throws(() => parseNfeXml(xml.replace('<vProd>20.00</vProd>', '<vProd>19.00</vProd>')), /inconsistentes/);
  assert.throws(() => parseNfeXml(invoiceXml({ total: '23.00' })), /duplicatas/);
  assert.throws(() => parseNfeXml(xml.replace(/Id="NFe\d/, 'Id="NFe9')), /verificador|correspondem/);
});

test('XML import requires exact recipient and complete mapping then creates one atomic purchase/stock/payable batch', t => {
  const { business, store } = fixture(t);
  business.saveBranch({ name: 'Matriz', document: '11222333000181' }, 'main');
  const preview = business.previewXml({ xml: invoiceXml(), branchId: 'main' });
  assert.equal(preview.recipientMatches, true); assert.equal(preview.xml, undefined);
  assert.equal(store.list('inventory').length, 1);
  const mappings = [{ line: '1', sku: 'XML-01', salePrice: 40 }];
  assert.throws(() => business.importXml(preview.id, req({ mappings, confirmStructuralOnly: false })), /Confirme/);
  const branch = business.saveBranch({ name: 'Destinatário diferente', document: '99888777000166' });
  assert.throws(() => business.importXml(preview.id, req({ mappings, branchId: branch.id, confirmStructuralOnly: true })), /destinatário/);
  assert.throws(() => business.importXml(preview.id, req({ mappings: [{ line: '1', sku: 'TEST-01' }], confirmStructuralOnly: true })), /já existe/);
  assert.equal(store.list('suppliers').length, 1, 'supplier creation rolls back on failed product mapping');
  assert.equal(business.list('purchases').length, 0);
  const command = req({ mappings, branchId: 'main', confirmStructuralOnly: true, date: day() });
  const result = business.importXml(preview.id, command);
  const created = store.list('inventory').find(i => i.sku === 'XML-01');
  assert.equal(store.branchStock(created.id), 2); assert.equal(created.cost, 11);
  assert.equal(result.purchase.status, 'received'); assert.equal(result.titles.length, 2);
  assert.equal(business.list('titles').reduce((n, r) => n + r.amountCents, 0), 2200);
  assert.equal(business.importXml(preview.id, command).receipt.id, result.receipt.id);
  assert.equal(business.importXml(preview.id, req({ ...command, requestId: randomUUID() })).alreadyImported, true);
  assert.equal(business.previewXml({ xml: invoiceXml(), branchId: 'main' }).status, 'imported');
  assert.equal(business.list('purchases').length, 1); assert.equal(business.list('receipts').length, 1); assert.equal(store.branchStock(created.id), 2);
  assert.equal(business.state().business.xmlImports[0].xml, undefined);
  assert.equal(business.list('fiscalProfiles').find(p => p.entityId === created.id).fields.cfop, '', 'incoming CFOP is never guessed as outgoing CFOP');
});

test('future manual competence is excluded until its period and purchase obligations never become duplicate COGS', t => {
  const { business, supplier, part, bank } = fixture(t);
  business.createTitle(req({ direction: 'receivable', description: 'Competência futura', amount: 100, competenceDate: '2999-01-01' }));
  assert.equal(business.insights().dre.revenue, 0);
  assert.equal(business.insights({ from: '2999-01-01', to: '2999-12-31' }).dre.revenue, 100);
  const p = business.createPurchase(req({ supplierId: supplier.id, items: [{ inventoryId: part.id, quantity: 1, unitCost: 10 }] }));
  const received = business.receivePurchase(p.id, req({ items: [{ itemId: p.items[0].id, quantity: 1 }] }));
  business.settleTitle(received.titles[0].id, req({ accountId: bank.id, amount: 10, method: 'transfer' }));
  assert.equal(business.insights().dre.operatingExpenses, 0); assert.equal(business.insights().dre.goodsCost, 0); assert.equal(business.insights().drd.paid, 10);
});

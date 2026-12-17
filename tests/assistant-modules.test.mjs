import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { createStore } from '../server/db.mjs';
import { createBusinessService } from '../server/business.mjs';
import { createWorkshopService } from '../server/workshop.mjs';
import { registerAssistantRoutes, ASSISTANT_TOOLS } from '../server/assistant.mjs';
import { saveOperationsConfig } from '../server/operations.mjs';

function routesFor(store, directory, services) {
  const routes = new Map();
  const app = Object.fromEntries(['get', 'post', 'patch'].map((method) => [method, (path, handler) => routes.set(`${method} ${path}`, handler)]));
  registerAssistantRoutes(app, store, directory, services);
  return async (method, path, body = {}, params = {}, role) => {
    let status = 200, result;
    const res = { status(value) { status = value; return this; }, json(value) { result = value; return this; } };
    await routes.get(`${method} ${path}`)({ body, params, ...(role ? { oficinaIdentity: { role, id: `test-${role}` } } : {}) }, res, (cause) => { status = cause.status || 500; result = { error: cause.message }; });
    return { status, body: result };
  };
}
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'oficina-assistant-modules-'));
  const store = createStore(directory), business = createBusinessService(store), workshop = createWorkshopService(store, directory);
  const request = routesFor(store, directory, { business, workshop });
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const supplier = store.save('suppliers', { name: 'Fornecedor teste', active: true });
  const customer = store.save('customers', { name: 'Cliente teste' });
  const part = store.save('inventory', { sku: 'F01', name: 'Filtro teste', quantity: 10, cost: 20, salePrice: 50 });
  const branch = business.saveBranch({ name: 'Filial B' });
  store.save('inventory', { quantity: 3, branchId: branch.id }, part.id);
  const makeOrder = () => { const quote = store.save('quotes', { customerId: customer.id, items: [{ kind: 'part', inventoryId: part.id, description: part.name, quantity: 1, unitPrice: 50 }] }); store.approveQuote(quote.id); return store.convertQuote(quote.id); };
  const chat = (message, requestId = randomUUID(), role) => request('post', '/api/chat', { message, requestId }, {}, role);
  const confirm = (id, role) => request('post', '/api/actions/:id/confirm', {}, { id }, role);
  return { directory, store, business, workshop, request, chat, confirm, supplier, customer, part, branch, makeOrder };
}
const operation = (fields) => ({ requestId: randomUUID(), ...fields });
const toolCall = (name, args) => ({ message: { role: 'assistant', content: '', tool_calls: [{ function: { name, arguments: args } }] }, done: true });
const modelText = (content) => ({ message: { role: 'assistant', content }, done: true });
async function ollama(t, responder) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks)); requests.push(body);
    try { const result = await responder(body, requests.length); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(result)); }
    catch (cause) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: cause.message })); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { requests, baseUrl: `http://127.0.0.1:${server.address().port}` };
}
const setModel = (request, baseUrl) => request('patch', '/api/settings', { ai: { provider: 'ollama', baseUrl, model: 'test-model' } });

test('consultas locais usam compras, títulos, relatórios, pista e estoque real por filial sem gravar operação', async (t) => {
  const { store, business, workshop, chat, supplier, part, branch, makeOrder } = fixture(t);
  const order = makeOrder();
  business.createPurchase(operation({ supplierId: supplier.id, branchId: branch.id, items: [{ inventoryId: part.id, quantity: 2, unitCost: 15 }] }));
  business.createTitle(operation({ direction: 'payable', description: 'Aluguel teste', amount: 100, dueDate: '2020-01-01', competenceDate: '2020-01-01' }));
  store.save('records', { type: 'income', description: 'Legado não conciliado', amount: 999, date: '2020-01-01' });
  const template = workshop.saveChecklistTemplate({ name: 'Inspeção', items: [{ id: 'freios', label: 'Freios', type: 'condition', required: true }] });
  workshop.startChecklist(order.id, template.id);
  const purchase = await chat('compras pendentes; filial Filial B');
  assert.equal(purchase.status, 200); assert.match(purchase.body.message.content, /Fornecedor teste/); assert.equal(purchase.body.message.meta.navigation, 'purchases');
  const payable = await chat('contas a pagar'); assert.match(payable.body.message.content, /Aluguel teste/); assert.match(payable.body.message.content, /100,00/);
  const summary = await chat('resumo financeiro'); assert.match(summary.body.message.content, /resultado -?R\$\s*100,00|resultado R\$\s*-100,00/); assert.match(summary.body.message.content, /1 registro\(s\) antigo/); assert.equal(summary.body.message.meta.navigation, 'reports');
  const stock = await chat('estoque na filial Filial B'); assert.match(stock.body.message.content, /físico 3, reservado 0, disponível 3/);
  const floor = await chat('pista'); assert.match(floor.body.message.content, new RegExp(order.number)); assert.match(floor.body.message.content, /Recepção/);
  const checklists = await chat('checklists pendentes'); assert.match(checklists.body.message.content, /Inspeção/);
  assert.equal(business.list('purchases').length, 1); assert.equal(business.list('titles').length, 1); assert.equal(business.list('settlements').length, 0); assert.equal(store.branchStock(part.id, branch.id), 3);
  assert.equal(store.raw.prepare('SELECT COUNT(*) AS n FROM assistant_proposals').get().n, 0);
});

test('pedido interno sempre pede confirmação, persiste uma vez e não recebe estoque nem paga', async (t) => {
  const { store, business, chat, confirm, part, branch } = fixture(t);
  saveOperationsConfig(store, { executionMode: 'automatic' });
  const message = 'criar compra; fornecedor Fornecedor teste; peça F01 2 x 10,50; frete 5; desconto 1; filial Filial B';
  const requestId = randomUUID(), planned = await chat(message, requestId), repeat = await chat(message, requestId);
  assert.equal(planned.status, 200); assert.equal(planned.body.proposal.kind, 'create_purchase'); assert.equal(planned.body.proposal.status, 'pending');
  assert.equal(planned.body.proposal.payload.branchId, branch.id); assert.match(planned.body.proposal.summary, /25,00/);
  assert.equal(repeat.body.proposal.id, planned.body.proposal.id); assert.equal(business.list('purchases').length, 0);
  const id = planned.body.proposal.id, first = await confirm(id), second = await confirm(id);
  assert.equal(first.status, 200); assert.equal(first.body.result.total, 25); assert.equal(second.body.alreadyConfirmed, true); assert.equal(first.body.result.id, second.body.result.id);
  assert.equal(business.list('purchases').length, 1); assert.equal(business.list('titles').length, 0); assert.equal(business.list('settlements').length, 0);
  assert.equal(store.branchStock(part.id, 'main'), 10); assert.equal(store.branchStock(part.id, branch.id), 3);
});

test('comandos de OS e recebimento usam a filial nomeada e mostram saldo físico dessa unidade', async (t) => {
  const { store, chat, part, branch } = fixture(t);
  const created = await chat('Criar OS para cliente Cliente teste; filial Filial B; peça F01 2 x 50');
  assert.equal(created.status, 200); assert.equal(created.body.message.meta.operationResult.order.branchId, branch.id);
  assert.match(created.body.message.content, /filial Filial B/);
  assert.equal(store.inventoryAvailability(part.id, undefined, branch.id).reservedQuantity, 2);
  assert.equal(store.inventoryAvailability(part.id, undefined, 'main').reservedQuantity, 0);
  const receipt = await chat('receber estoque F01; quantidade 4; custo 20; filial Filial B');
  assert.equal(receipt.status, 200); assert.equal(store.branchStock(part.id, branch.id), 7); assert.equal(store.branchStock(part.id, 'main'), 10);
  assert.match(receipt.body.message.content, /Saldo físico nesta filial: 7/); assert.match(receipt.body.message.content, /Disponível após reservas: 5/);
});

test('mudança no estoque da filial ou nas regras invalida confirmação de compra', async (t) => {
  const { store, business, chat, confirm, part, branch } = fixture(t);
  const command = 'criar compra; fornecedor Fornecedor teste; peça F01 2 x 10; filial Filial B';
  const planned = await chat(command); store.save('inventory', { quantity: 5, branchId: branch.id }, part.id);
  assert.equal((await confirm(planned.body.proposal.id)).status, 409);
  const next = await chat(command); saveOperationsConfig(store, { executionMode: 'confirm' });
  assert.equal((await confirm(next.body.proposal.id)).status, 409);
  assert.equal(business.list('purchases').length, 0);
});

test('conta manual conserva parcela, filial e competência sem liquidar; datas inválidas falham antes da proposta', async (t) => {
  const { business, chat, confirm, branch, store } = fixture(t);
  const bad = await chat('registrar conta a pagar; descrição Aluguel; valor 1200; vencimento 2026-02-30');
  assert.equal(bad.status, 400); assert.equal(store.raw.prepare('SELECT COUNT(*) AS n FROM assistant_proposals').get().n, 0);
  const planned = await chat('registrar conta a pagar; descrição Aluguel; valor 1.200,50; vencimento 2026-12-20; competência 2026-12-01; filial Filial B');
  assert.equal(planned.status, 200); assert.equal(planned.body.proposal.kind, 'create_financial_title'); assert.equal(business.list('titles').length, 0);
  const result = await confirm(planned.body.proposal.id); assert.equal(result.status, 200);
  const title = result.body.result.titles[0]; assert.equal(title.amount, 1200.5); assert.equal(title.branchId, branch.id); assert.equal(title.competenceDate, '2026-12-01'); assert.equal(title.dueDate, '2026-12-20'); assert.equal(title.sourceKind, 'manual');
  await confirm(planned.body.proposal.id); assert.equal(business.list('titles').length, 1); assert.equal(business.list('settlements').length, 0); assert.equal(store.list('records').length, 0);
});

test('pista propõe mudança, preserva estado da OS e consegue liberar box explicitamente', async (t) => {
  const { workshop, store, makeOrder, chat, confirm } = fixture(t), order = makeOrder();
  workshop.saveSettings({ bays: [{ id: 'box-a', name: 'Box A', active: true }] });
  const planned = await chat(`mover OS ${order.number} para Em serviço; box Box A; prioridade alta`);
  assert.equal(planned.status, 200); assert.equal(planned.body.proposal.kind, 'update_order_floor'); assert.equal(workshop.list('orderOperations').length, 0);
  const result = await confirm(planned.body.proposal.id); assert.equal(result.status, 200); assert.equal(result.body.result.stage, 'repair'); assert.equal(result.body.result.bayId, 'box-a'); assert.equal(result.body.result.priority, 'high');
  assert.equal(store.get('orders', order.id).status, order.status);
  const cleared = await chat(`mover OS ${order.number} para Aguardando peças; box nenhum`); assert.equal((await confirm(cleared.body.proposal.id)).body.result.bayId, null);
  const stale = await chat(`mover OS ${order.number} para Diagnóstico`); workshop.saveSettings({ requireSignatureOnCompletion: true });
  assert.equal((await confirm(stale.body.proposal.id)).status, 409); assert.equal(workshop.list('orderOperations')[0].stage, 'parts');
});

test('checklist exige confirmação e não inventa respostas, duplicatas ou conclusão de inspeção', async (t) => {
  const { workshop, makeOrder, chat, confirm } = fixture(t), order = makeOrder();
  workshop.saveChecklistTemplate({ name: 'Inspeção de entrada', requiredForCompletion: true, items: [{ id: 'freios', label: 'Condição dos freios', type: 'condition', required: true, blocksCompletion: true }] });
  const planned = await chat(`iniciar checklist Inspeção de entrada na OS ${order.number}`);
  assert.equal(planned.status, 200); assert.equal(workshop.list('checklists').length, 0);
  const result = await confirm(planned.body.proposal.id); assert.equal(result.status, 200); assert.equal(result.body.result.status, 'pending'); assert.deepEqual(result.body.result.answers, {});
  const again = await chat(`iniciar checklist Inspeção de entrada na OS ${order.number}`); await confirm(again.body.proposal.id);
  assert.equal(workshop.list('checklists').length, 1); assert.throws(() => workshop.assertOrderCompletion(order.id), /checklist/);
});

test('perfil operador/financeiro/leitor não lê histórico nem cria, confirma ou cancela propostas', async (t) => {
  const { request, chat, confirm, business } = fixture(t);
  const proposed = await chat('registrar conta a pagar; descrição Aluguel; valor 100; vencimento 2026-12-20');
  for (const role of ['operator', 'finance', 'viewer']) {
    assert.equal((await request('get', '/api/chat', {}, {}, role)).status, 403);
    assert.equal((await chat('resumo financeiro', randomUUID(), role)).status, 403);
    assert.equal((await confirm(proposed.body.proposal.id, role)).status, 403);
    assert.equal((await request('post', '/api/actions/:id/cancel', {}, { id: proposed.body.proposal.id }, role)).status, 403);
  }
  assert.equal(business.list('titles').length, 0);
  assert.equal((await confirm(proposed.body.proposal.id, 'manager')).status, 200);
});

test('IA recebe contexto limitado dos módulos e consulta estoque por filial e relatório real', async (t) => {
  const { store, business, request, chat, branch } = fixture(t);
  store.setSetting('privateSecret', 'TOKEN-NOT-IN-CONTEXT');
  business.createTitle(operation({ direction: 'payable', description: 'Conta modelo', amount: 80, dueDate: '2020-01-01', competenceDate: '2020-01-01' }));
  const outputs = [];
  const mock = await ollama(t, (body, count) => {
    if (count === 1) return toolCall('query_module', { topic: 'branch_stock', branchId: branch.id, search: 'F01', limit: 10, status: null, targetId: null });
    outputs.push(JSON.parse(body.messages.at(-1).content));
    if (count === 2) return toolCall('financial_report', { from: '2020-01-01', to: '2020-12-31', branchId: null });
    if (count === 3) return toolCall('navigate', { view: 'reports' });
    return modelText('Há três filtros na Filial B. O relatório gerencial mostra a conta registrada.');
  });
  await setModel(request, mock.baseUrl);
  const result = await chat('Consulte a Filial B e o relatório de 2020.'); assert.equal(result.status, 200); assert.equal(result.body.message.meta.navigation, 'reports');
  assert.equal(outputs[0].rows[0].quantity, 3); assert.equal(outputs[0].branchId, branch.id); assert.equal(outputs[1].dre.operatingExpenses, 80);
  const system = mock.requests[0].messages[0].content;
  assert.match(system, /"purchases"/); assert.match(system, /"floor"/); assert.match(system, /"checklists"/); assert.match(system, /"newModuleWritesRequireConfirmation":true/); assert.doesNotMatch(system, /TOKEN-NOT-IN-CONTEXT/);
  const provided = mock.requests[0].tools.map((row) => row.function.name); assert.ok(provided.includes('create_purchase')); assert.ok(provided.includes('start_order_checklist'));
});

test('ação tipada da IA é proposta mesmo no automático e campos inválidos não geram efeitos', async (t) => {
  const { store, request, chat, confirm, business, supplier, part } = fixture(t);
  saveOperationsConfig(store, { executionMode: 'automatic' });
  let payload = { supplierId: supplier.id, branchId: 'main', items: [{ inventoryId: part.id, quantity: 2, unitCost: 12 }], charges: null, discount: null, date: null, expectedDate: null, notes: null };
  const mock = await ollama(t, () => toolCall('create_purchase', payload)); await setModel(request, mock.baseUrl);
  const response = await chat('Crie a compra interna de dois filtros a 12 reais.'); assert.equal(response.status, 200); assert.equal(response.body.proposal.kind, 'create_purchase'); assert.equal(business.list('purchases').length, 0);
  assert.equal((await confirm(response.body.proposal.id)).status, 200); assert.equal(business.list('purchases').length, 1);
  for (const invalid of [{ ...payload, url: 'https://unknown.test/pay' }, { ...payload, items: [{ inventoryId: part.id, quantity: 1 }] }, { ...payload, items: [{ inventoryId: part.id, quantity: -1, unitCost: 10 }] }]) {
    payload = invalid; const rejected = await chat('Criar outro pedido interno.'); assert.equal(rejected.status, 200); assert.equal(rejected.body.message.meta.actionRejected, true); assert.equal(rejected.body.proposal, undefined);
  }
  assert.equal(business.list('purchases').length, 1); assert.equal(business.list('settlements').length, 0);
  assert.ok(ASSISTANT_TOOLS.every((tool) => tool.parameters.additionalProperties === false));
});

test('proposta persiste no SQLite, pode ser confirmada após reinício e navegação usa páginas existentes', async (t) => {
  const { directory, chat } = fixture(t);
  const planned = await chat('registrar conta a receber; descrição Recebível teste; valor 40; vencimento 2026-12-20');
  const second = createStore(directory), business = createBusinessService(second), workshop = createWorkshopService(second, directory);
  try {
    const request = routesFor(second, directory, { business, workshop });
    const result = await request('post', '/api/actions/:id/confirm', {}, { id: planned.body.proposal.id });
    assert.equal(result.status, 200); assert.equal(business.list('titles').length, 1);
    for (const [message, navigation] of [['abrir mecânicos', 'team'], ['abrir compras', 'purchases'], ['abrir financeiro', 'records'], ['abrir pista', 'floor'], ['abrir filiais', 'branches'], ['abrir caixa', 'pos']]) {
      const response = await request('post', '/api/chat', { message }); assert.equal(response.body.message.meta.navigation, navigation);
    }
  } finally { second.close(); }
});

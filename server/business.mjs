import { randomUUID, createHash } from 'node:crypto';
import { SaxesParser } from 'saxes';
import { DomainError } from './db.mjs';

const now = () => new Date().toISOString();
const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
const operationDate = value => String(value || '').length === 10 ? value : value ? new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date(value)) : today();
const fail = (message, status = 400, details) => { throw new DomainError(message, status, details); };
const obj = value => { if (!value || typeof value !== 'object' || Array.isArray(value)) fail('Envie um objeto válido.'); return value; };
const txt = (value, label, required = false, max = 5000) => { if (value == null) value = ''; if (typeof value !== 'string' || value.length > max || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(value)) fail(`${label} inválido.`); const result = value.trim(); if (required && !result) fail(`Informe ${label.toLowerCase()}.`); return result; };
const numeric = (value, label, { positive = false, signed = false } = {}) => { if (!['number', 'string'].includes(typeof value) || String(value).trim() === '') fail(`${label} deve ser um número válido.`); const n = Number(value); if (!Number.isFinite(n) || (!signed && n < 0) || (positive && n <= 0)) fail(`${label} deve ser ${positive ? 'positivo' : signed ? 'finito' : 'não negativo'}.`); return n; };
const cents = (value, label = 'Valor', options) => { const n = Math.round(numeric(value, label, options) * 100); if (!Number.isSafeInteger(n)) fail(`${label} excede a precisão monetária suportada.`); return n; };
const reais = value => value / 100;
const qty = (value, label = 'Quantidade', positive = true) => { const n = numeric(value, label, { positive }); const r = Math.round(n * 1e6) / 1e6; if (Math.abs(r - n) > 1e-9 || !Number.isSafeInteger(Math.round(n * 1e6))) fail(`${label} deve ter até seis casas decimais e precisão segura.`); return r; };
const date = (value, label = 'Data') => { const s = txt(value || today(), label, true, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || !Number.isFinite(Date.parse(`${s}T12:00:00Z`)) || new Date(`${s}T12:00:00Z`).toISOString().slice(0, 10) !== s) fail(`${label} inválida.`); return s; };
const enumValue = (value, choices, label) => { if (!choices.includes(value)) fail(`${label} inválido.`); return value; };
const canonical = value => JSON.stringify(value, (_key, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
const digest = value => createHash('sha256').update(typeof value === 'string' ? value : canonical(value)).digest('hex');
const rounded = value => Math.round(value * 1e6) / 1e6;
const sum = (rows, fn) => rows.reduce((n, row) => n + fn(row), 0);
const inPeriod = (value, from, to) => { const d = value ? operationDate(value) : ''; return d && (!from || d >= from) && d <= (to || today()); };
function allocate(total, weights) {
  if (!Number.isSafeInteger(total) || total < 0 || weights.some(v => !Number.isSafeInteger(v) || v < 0)) fail('Rateio monetário inválido.');
  const denominator = weights.reduce((n, v) => n + BigInt(v), 0n);
  if (!denominator) { if (total) fail('Não é possível ratear valor sobre itens sem valor.'); return weights.map(() => 0); }
  const shares = weights.map((v, i) => { const n = BigInt(total) * BigInt(v); return { i, value: Number(n / denominator), remainder: n % denominator }; });
  let left = total - sum(shares, v => v.value);
  for (const row of [...shares].sort((a, b) => a.remainder === b.remainder ? a.i - b.i : a.remainder > b.remainder ? -1 : 1)) if (left-- > 0) row.value++;
  return shares.map(v => v.value);
}

const TABLES = {
  branches: ['biz_branches', {}], accounts: ['biz_accounts', { branch_id: 'branchId' }], categories: ['biz_categories', {}],
  purchases: ['biz_purchases', { supplier_id: 'supplierId', branch_id: 'branchId' }], receipts: ['biz_receipts', { purchase_id: 'purchaseId' }],
  titles: ['biz_titles', { source_key: 'sourceKey', installment: 'installment', branch_id: 'branchId' }],
  settlements: ['biz_settlements', { title_id: 'titleId', account_id: 'accountId', source_record_id: 'sourceRecordId' }],
  cashSessions: ['biz_cash_sessions', { account_id: 'accountId', branch_id: 'branchId', status: 'status' }],
  cashMovements: ['biz_cash_movements', { session_id: 'sessionId', account_id: 'accountId' }],
  sales: ['biz_sales', { branch_id: 'branchId', customer_id: 'customerId' }],
  stockMovements: ['biz_stock_movements', { inventory_id: 'inventoryId', branch_id: 'branchId' }],
  fiscalDrafts: ['biz_fiscal_drafts', { source_key: 'sourceKey' }],
  xmlImports: ['biz_xml_imports', { access_key: 'accessKey' }],
  fiscalProfiles: ['biz_fiscal_profiles', { entity_key: 'entityKey' }],
};

/** Local accounting and stock operations; no bank, card, or tax authority transmission. */
export function createBusinessService(store, { cloud = false } = {}) {
  const db = store.raw;
  db.exec(`
    CREATE TABLE IF NOT EXISTS biz_branches (id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)), created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS biz_accounts (id TEXT PRIMARY KEY, branch_id TEXT NOT NULL REFERENCES biz_branches(id), data TEXT NOT NULL CHECK(json_valid(data)), created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS biz_categories (id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK(json_valid(data)), created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS biz_purchases (id TEXT PRIMARY KEY, supplier_id TEXT NOT NULL REFERENCES suppliers(id), branch_id TEXT NOT NULL REFERENCES biz_branches(id), data TEXT NOT NULL CHECK(json_valid(data)), created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS biz_receipts (id TEXT PRIMARY KEY, purchase_id TEXT NOT NULL REFERENCES biz_purchases(id), data TEXT NOT NULL CHECK(json_valid(data)), created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS biz_titles (id TEXT PRIMARY KEY, source_key TEXT NOT NULL, installment INTEGER NOT NULL CHECK(installment>0), branch_id TEXT NOT NULL REFERENCES biz_branches(id), data TEXT NOT NULL CHECK(json_valid(data)), created_at TEXT NOT NULL, UNIQUE(source_key,installment));
    CREATE TABLE IF NOT EXISTS biz_settlements (id TEXT PRIMARY KEY, title_id TEXT NOT NULL REFERENCES biz_titles(id), account_id TEXT NOT NULL REFERENCES biz_accounts(id), source_record_id TEXT UNIQUE REFERENCES records(id), data TEXT NOT NULL CHECK(json_valid(data)), created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS biz_cash_sessions (id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES biz_accounts(id), branch_id TEXT NOT NULL REFERENCES biz_branches(id), status TEXT NOT NULL CHECK(status IN ('open','closed')), data TEXT NOT NULL CHECK(json_valid(data)), created_at TEXT NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS biz_one_open_cash ON biz_cash_sessions(account_id) WHERE status='open';
    CREATE TABLE IF NOT EXISTS biz_cash_movements (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES biz_cash_sessions(id), account_id TEXT NOT NULL REFERENCES biz_accounts(id), data TEXT NOT NULL CHECK(json_valid(data)), created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS biz_sales (id TEXT PRIMARY KEY, branch_id TEXT NOT NULL REFERENCES biz_branches(id), customer_id TEXT REFERENCES customers(id), data TEXT NOT NULL CHECK(json_valid(data)), created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS biz_stock_movements (id TEXT PRIMARY KEY, inventory_id TEXT NOT NULL REFERENCES inventory(id), branch_id TEXT NOT NULL REFERENCES biz_branches(id), data TEXT NOT NULL CHECK(json_valid(data)), created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS biz_fiscal_drafts (id TEXT PRIMARY KEY, source_key TEXT NOT NULL UNIQUE, data TEXT NOT NULL CHECK(json_valid(data)), created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS biz_xml_imports (id TEXT PRIMARY KEY, access_key TEXT NOT NULL UNIQUE, data TEXT NOT NULL CHECK(json_valid(data)), created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS biz_fiscal_profiles (id TEXT PRIMARY KEY, entity_key TEXT NOT NULL UNIQUE, data TEXT NOT NULL CHECK(json_valid(data)), created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS biz_requests (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT NOT NULL CHECK(json_valid(result)), created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS biz_counters (id TEXT PRIMARY KEY, value INTEGER NOT NULL);
  `);
  const list = kind => db.prepare(`SELECT data FROM ${TABLES[kind]?.[0] || fail('Coleção inválida.')} ORDER BY created_at DESC,rowid DESC`).all().map(row => JSON.parse(row.data));
  const get = (kind, id) => { const row = db.prepare(`SELECT data FROM ${TABLES[kind]?.[0] || fail('Coleção inválida.')} WHERE id=?`).get(txt(id, 'Identificador', true)); if (!row) fail('Registro não encontrado.', 404); return JSON.parse(row.data); };
  const find = (kind, test) => list(kind).find(test);
  function put(kind, item) {
    const [table, extra] = TABLES[kind];
    const fields = ['id', 'data', 'created_at', ...Object.keys(extra)];
    db.prepare(`INSERT INTO ${table} (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')}) ON CONFLICT(id) DO UPDATE SET ${fields.filter(f => f !== 'id').map(f => `${f}=excluded.${f}`).join(',')}`).run(item.id, JSON.stringify(item), item.createdAt, ...Object.values(extra).map(k => item[k] ?? null));
    return item;
  }
  const base = () => ({ id: randomUUID(), createdAt: now(), updatedAt: now() });
  const sequence = prefix => { db.prepare('INSERT INTO biz_counters(id,value) VALUES(?,1) ON CONFLICT(id) DO UPDATE SET value=value+1').run(prefix); return `${prefix}-${String(db.prepare('SELECT value FROM biz_counters WHERE id=?').get(prefix).value).padStart(5, '0')}`; };
  function request(scope, input, fn) {
    obj(input);
    const id = txt(input.requestId, 'Identificador da operação', true, 160);
    if (!/^[\w.:-]+$/.test(id)) fail('Identificador da operação inválido.');
    return store.transaction(() => {
      const key = `${scope}:${id}`, fingerprint = digest(input);
      const previous = db.prepare('SELECT fingerprint,result FROM biz_requests WHERE id=?').get(key);
      if (previous) { if (previous.fingerprint !== fingerprint) fail('Esta operação já foi usada com outros dados. Atualize a tela antes de tentar novamente.', 409); return JSON.parse(previous.result); }
      const result = fn();
      db.prepare('INSERT INTO biz_requests(id,fingerprint,result,created_at) VALUES(?,?,?,?)').run(key, fingerprint, JSON.stringify(result), now());
      return result;
    });
  }
  if (!find('branches', b => b.id === 'main')) put('branches', { ...base(), id: 'main', name: 'Matriz', document: '', stateRegistration: '', municipalityCode: '', state: '', address: '', taxRegime: '', active: true });
  const synchronizeBranches = () => { if (typeof store.registerBranches !== 'function') fail('O núcleo de estoque por filial precisa ser atualizado.', 503); store.registerBranches(list('branches').map(({ id, name, active }) => ({ id, name, active }))); };
  synchronizeBranches();
  const branch = (id = 'main', active = true) => { const row = get('branches', id || 'main'); if (active && !row.active) fail('Esta filial está inativa.', 409); return row; };
  const account = id => { const row = get('accounts', id); if (!row.active) fail('Esta conta financeira está inativa.', 409); return row; };
  const category = (id, direction) => { if (!id) return null; const row = get('categories', id); if (!row.active || ![direction, 'both'].includes(row.direction)) fail('A categoria não está disponível para este lançamento.'); return row; };
  const settledCents = id => sum(list('settlements').filter(v => v.titleId === id), v => v.amountCents);
  const decorateTitle = title => { const paid = settledCents(title.id), remaining = title.amountCents - paid; return { ...title, amount: reais(title.amountCents), settledAmount: reais(paid), remaining: reais(remaining), status: remaining === 0 ? 'settled' : paid ? 'partial' : title.dueDate < today() ? 'overdue' : 'open' }; };
  function balance(accountId) {
    const row = get('accounts', accountId);
    const settlements = sum(list('settlements').filter(v => v.accountId === accountId), v => v.direction === 'receivable' ? v.amountCents : -v.amountCents);
    const movements = sum(list('cashMovements'), v => v.accountId === accountId ? v.deltaCents : v.counterpartyAccountId === accountId ? -v.deltaCents : 0);
    return row.openingBalanceCents + settlements + movements;
  }
  function sessionExpected(session) {
    return session.openingCents + sum(list('settlements').filter(s => s.cashSessionId === session.id), s => s.direction === 'receivable' ? s.amountCents : -s.amountCents) + sum(list('cashMovements').filter(m => m.sessionId === session.id && m.kind !== 'reconciliation'), m => m.deltaCents);
  }
  function saveBranch(input, id) {
    return store.transaction(() => {
      obj(input); const old = id ? get('branches', id) : base();
      const b = { ...old, name: txt(input.name ?? old.name, 'Nome da filial', true, 200), document: txt(input.document ?? old.document, 'CNPJ', false, 30).replace(/\D/g, ''), stateRegistration: txt(input.stateRegistration ?? old.stateRegistration, 'Inscrição estadual', false, 30), municipalityCode: txt(input.municipalityCode ?? old.municipalityCode, 'Código IBGE', false, 7), state: txt(input.state ?? old.state, 'UF', false, 2).toUpperCase(), address: txt(input.address ?? old.address, 'Endereço', false, 500), taxRegime: txt(input.taxRegime ?? old.taxRegime, 'Regime tributário', false, 100), active: input.active ?? old.active ?? true, updatedAt: now() };
      if (b.document && !/^\d{14}$/.test(b.document)) fail('O CNPJ deve conter 14 dígitos.');
      if (b.municipalityCode && !/^\d{7}$/.test(b.municipalityCode)) fail('O código IBGE deve conter sete dígitos.');
      if (b.state && !/^[A-Z]{2}$/.test(b.state)) fail('UF inválida.');
      if (typeof b.active !== 'boolean') fail('Situação da filial inválida.');
      if (!b.active && (b.id === 'main' || list('cashSessions').some(s => s.branchId === b.id && s.status === 'open'))) fail('A matriz ou uma filial com caixa aberto não pode ser desativada.', 409);
      put('branches', b); synchronizeBranches(); store.addActivity('branch_saved', `Filial ${b.name} atualizada`, { branchId: b.id }); return b;
    });
  }
  function saveAccount(input, id) {
    return store.transaction(() => {
      obj(input); const old = id ? get('accounts', id) : base(), branchId = branch(input.branchId ?? old.branchId ?? 'main').id;
      const used = id && (list('settlements').some(v => v.accountId === id) || list('cashSessions').some(v => v.accountId === id) || list('cashMovements').some(v => v.counterpartyAccountId === id));
      const next = { ...old, name: txt(input.name ?? old.name, 'Nome da conta', true, 200), type: enumValue(input.type ?? old.type ?? 'bank', ['cash', 'bank', 'card'], 'Tipo da conta'), branchId, openingBalanceCents: cents(input.openingBalance ?? reais(old.openingBalanceCents || 0), 'Saldo inicial', { signed: true }), openingDate: date(input.openingDate || old.openingDate), active: input.active ?? old.active ?? true, updatedAt: now() };
      if (typeof next.active !== 'boolean') fail('Situação da conta inválida.');
      if (next.openingDate > today()) fail('O saldo inicial não pode ser registrado no futuro.');
      if (used && (next.type !== old.type || next.branchId !== old.branchId || next.openingBalanceCents !== old.openingBalanceCents || next.openingDate !== old.openingDate)) fail('Uma conta movimentada preserva seu tipo, filial e saldo inicial.', 409);
      if (next.type === 'cash' && next.openingBalanceCents < 0) fail('O saldo inicial do caixa não pode ser negativo.');
      if (!next.active && list('cashSessions').some(v => v.accountId === id && v.status === 'open')) fail('Feche o caixa antes de desativar a conta.', 409);
      return put('accounts', next);
    });
  }
  function saveCategory(input, id) {
    return store.transaction(() => {
      obj(input); const old = id ? get('categories', id) : base();
      if (input.active !== undefined && typeof input.active !== 'boolean') fail('Situação da categoria inválida.');
      return put('categories', { ...old, name: txt(input.name ?? old.name, 'Categoria', true, 150), direction: enumValue(input.direction ?? old.direction ?? 'both', ['receivable', 'payable', 'both'], 'Natureza'), economicClass: enumValue(input.economicClass ?? old.economicClass ?? 'operating', ['revenue', 'operating', 'tax', 'financial', 'inventory', 'transfer', 'commission_payment'], 'Classificação gerencial'), active: input.active ?? old.active ?? true, updatedAt: now() });
    });
  }
  function stockMove(inventoryId, delta, branchId, kind, sourceId, detail = {}) {
    const outcome = store.adjustStock(inventoryId, delta, { branchId, reason: kind, sourceId, allowNegative: false });
    return put('stockMovements', { ...base(), inventoryId, branchId, quantity: delta, kind, sourceId, branchBalance: outcome.branchQuantity, ...detail });
  }
  function transferStock(input) {
    return request('stock-transfer', input, () => {
      const from = branch(input.fromBranchId), to = branch(input.toBranchId), inventory = store.get('inventory', input.inventoryId), amount = qty(input.quantity);
      if (from.id === to.id) fail('Selecione duas filiais diferentes.');
      if (store.inventoryAvailability(inventory.id, undefined, from.id).availableQuantity + 1e-8 < amount) fail('Saldo disponível insuficiente na filial de origem; reservas de OS são preservadas.', 409);
      const transferId = randomUUID(), reason = txt(input.reason, 'Motivo', true, 1000);
      stockMove(inventory.id, -amount, from.id, 'transfer_out', transferId, { reason, otherBranchId: to.id });
      stockMove(inventory.id, amount, to.id, 'transfer_in', transferId, { reason, otherBranchId: from.id });
      store.addActivity('stock_transfer', `${inventory.name}: ${amount} de ${from.name} para ${to.name}`, { transferId });
      return { id: transferId, inventoryId: inventory.id, quantity: amount, fromBranchId: from.id, toBranchId: to.id };
    });
  }
  function makeTitles({ sourceKey, sourceKind, sourceId, direction, amountCents, description, branchId, categoryId = null, economicClass, competenceDate, customerId = null, supplierId = null, installments }) {
    if (!amountCents) return [];
    if (installments !== undefined && !Array.isArray(installments)) fail('Parcelas devem ser uma lista.');
    const parts = installments?.length ? installments.map(v => { obj(v); return { dueDate: date(v.dueDate, 'Vencimento'), amountCents: cents(v.amount, 'Valor da parcela', { positive: true }) }; }) : [{ dueDate: date(competenceDate), amountCents }];
    if (sum(parts, p => p.amountCents) !== amountCents) fail('A soma das parcelas deve ser igual ao valor total.');
    if (find('titles', t => t.sourceKey === sourceKey)) fail('As parcelas desta origem já foram geradas.', 409);
    const cat = category(categoryId, direction);
    return parts.map((p, index) => put('titles', { ...base(), number: sequence(direction === 'receivable' ? 'CR' : 'CP'), sourceKey, sourceKind, sourceId, direction, amountCents: p.amountCents, amount: reais(p.amountCents), dueDate: p.dueDate, competenceDate: date(competenceDate), description, branchId, categoryId: cat?.id || null, categoryName: cat?.name || '', economicClass: economicClass || cat?.economicClass || (direction === 'receivable' ? 'revenue' : 'operating'), customerId, supplierId, installment: index + 1, installmentCount: parts.length }));
  }
  function createTitle(input) {
    return request('manual-title', input, () => {
      const direction = enumValue(input.direction, ['receivable', 'payable'], 'Natureza'), id = randomUUID();
      const customerId = input.customerId ? store.get('customers', input.customerId).id : null, supplierId = input.supplierId ? store.get('suppliers', input.supplierId).id : null;
      const titles = makeTitles({ sourceKey: `manual:${id}`, sourceKind: 'manual', sourceId: id, direction, amountCents: cents(input.amount, 'Valor total', { positive: true }), description: txt(input.description, 'Descrição', true, 1000), branchId: branch(input.branchId).id, categoryId: input.categoryId, competenceDate: date(input.competenceDate), customerId, supplierId, installments: input.installments || [{ dueDate: input.dueDate || today(), amount: input.amount }] });
      store.addActivity('finance_title', `${titles.length} parcela(s): ${titles[0].description}`, { sourceId: id }); return { titles };
    });
  }
  function generateOrderTitles(orderId, input) {
    return request(`order-titles:${orderId}`, input, () => {
      const order = store.get('orders', orderId); if (order.status !== 'completed') fail('Conclua a OS antes de gerar contas a receber.', 409);
      const existing = list('titles').filter(t => t.sourceKey === `order:${orderId}`); if (existing.length) return { titles: existing, alreadyGenerated: true };
      const amountCents = cents(order.total, 'Valor da OS', { positive: true });
      const titles = makeTitles({ sourceKey: `order:${orderId}`, sourceKind: 'order', sourceId: orderId, direction: 'receivable', amountCents, description: `${order.number} · ${order.customerName}`, branchId: branch(order.branchId || input.branchId).id, customerId: order.customerId, categoryId: input.categoryId, economicClass: 'revenue', competenceDate: operationDate(order.completedAt), installments: input.installments });
      store.addActivity('order_receivable', `Contas a receber geradas para ${order.number}`, { orderId }); return { titles, alreadyGenerated: false };
    });
  }
  function createPurchaseCore(input, forcedTotalCents) {
    obj(input); const supplier = store.get('suppliers', input.supplierId), branchId = branch(input.branchId).id;
    if (!Array.isArray(input.items) || !input.items.length) fail('Inclua pelo menos um produto no pedido.');
    const items = input.items.map(row => { obj(row); const inventory = store.get('inventory', row.inventoryId), quantity = qty(row.quantity), unitCost = numeric(row.unitCost, 'Custo unitário'); const lineCents = cents(quantity * unitCost, 'Valor da linha'); return { id: randomUUID(), inventoryId: inventory.id, description: inventory.name, sku: inventory.sku, unit: inventory.unit, quantity, unitCost, lineCents, receivedQuantity: 0, receivedCents: 0 }; });
    const subtotal = sum(items, row => row.lineCents), charges = cents(input.charges ?? 0, 'Frete e outros custos'), discount = cents(input.discount ?? 0, 'Desconto');
    const total = forcedTotalCents ?? subtotal + charges - discount;
    if (total < 0 || !Number.isSafeInteger(total)) fail('O desconto não pode superar o valor do pedido.');
    const allocated = allocate(total, subtotal ? items.map(row => row.lineCents) : items.map(() => 1));
    const purchase = put('purchases', { ...base(), number: sequence('PC'), supplierId: supplier.id, supplierName: supplier.name, branchId, date: date(input.date), expectedDate: input.expectedDate ? date(input.expectedDate) : null, notes: txt(input.notes, 'Observações'), subtotal: reais(subtotal), charges: reais(charges), discount: reais(discount), total: reais(total), totalCents: total, items: items.map((row, i) => ({ ...row, allocatedCents: allocated[i] })), status: 'ordered', source: input.source || 'manual', xmlAccessKey: input.xmlAccessKey || null });
    store.addActivity('purchase_created', `${purchase.number} · ${supplier.name}`, { purchaseId: purchase.id }); return purchase;
  }
  const createPurchase = input => request('purchase', input, () => createPurchaseCore(input));
  function receiveCore(purchaseId, input) {
    const purchase = get('purchases', purchaseId); if (purchase.status === 'received') fail('Este pedido já foi recebido integralmente.', 409);
    if (!Array.isArray(input.items) || !input.items.length) fail('Informe as quantidades recebidas.');
    const unique = new Set(), receivedItems = [], updated = purchase.items.map(row => ({ ...row }));
    for (const raw of input.items) {
      obj(raw);
      if (unique.has(raw.itemId)) fail('Uma linha do pedido foi informada duas vezes.'); unique.add(raw.itemId);
      const item = updated.find(row => row.id === raw.itemId); if (!item) fail('Item não pertence ao pedido.');
      const quantity = qty(raw.quantity); if (quantity > rounded(item.quantity - item.receivedQuantity) + 1e-8) fail(`Recebimento de ${item.description} supera a quantidade pendente.`, 409);
      const finished = Math.abs(item.quantity - item.receivedQuantity - quantity) < 1e-8;
      const amountCents = finished ? item.allocatedCents - item.receivedCents : Math.min(item.allocatedCents - item.receivedCents, Math.round(item.allocatedCents * quantity / item.quantity));
      receivedItems.push({ itemId: item.id, inventoryId: item.inventoryId, description: item.description, quantity, amountCents, unitCost: quantity ? reais(amountCents) / quantity : 0 });
      item.receivedQuantity = rounded(item.receivedQuantity + quantity); item.receivedCents += amountCents;
    }
    const id = randomUUID(), receivedDate = date(input.date), totalCents = sum(receivedItems, row => row.amountCents);
    if (receivedDate > today()) fail('Um recebimento físico não pode ser registrado no futuro.');
    for (const row of receivedItems) {
      const old = store.get('inventory', row.inventoryId), totalQuantity = rounded(old.quantity + row.quantity);
      const cost = totalQuantity ? Math.round((old.quantity * Number(old.cost || 0) + reais(row.amountCents)) / totalQuantity * 100) / 100 : 0;
      stockMove(row.inventoryId, row.quantity, purchase.branchId, 'purchase_receipt', id, { purchaseId, amount: reais(row.amountCents), unitCost: row.unitCost });
      store.save('inventory', { cost, costKnown: true, supplierId: purchase.supplierId, supplier: purchase.supplierName }, row.inventoryId);
    }
    const titles = makeTitles({ sourceKey: `receipt:${id}`, sourceKind: 'purchase_receipt', sourceId: id, direction: 'payable', amountCents: totalCents, description: `${purchase.number} · ${purchase.supplierName}`, branchId: purchase.branchId, supplierId: purchase.supplierId, categoryId: input.categoryId, economicClass: 'inventory', competenceDate: receivedDate, installments: input.installments || (totalCents ? [{ dueDate: input.dueDate || receivedDate, amount: reais(totalCents) }] : []) });
    const receipt = put('receipts', { ...base(), id, number: sequence('REC'), purchaseId, branchId: purchase.branchId, date: receivedDate, items: receivedItems, total: reais(totalCents), titleIds: titles.map(t => t.id), notes: txt(input.notes, 'Observações') });
    const complete = updated.every(row => Math.abs(row.quantity - row.receivedQuantity) < 1e-8);
    put('purchases', { ...purchase, items: updated, status: complete ? 'received' : 'partial', updatedAt: now() });
    store.addActivity('purchase_received', `${purchase.number} · recebimento ${receipt.number}`, { purchaseId, receiptId: id, total: receipt.total });
    return { receipt, titles, purchase: get('purchases', purchaseId) };
  }
  const receivePurchase = (id, input) => request(`receive:${id}`, input, () => receiveCore(id, input));
  function settleCore(titleId, input) {
    const title = get('titles', titleId), a = account(input.accountId), amountCents = cents(input.amount, 'Valor da liquidação', { positive: true });
    if (amountCents > title.amountCents - settledCents(titleId)) fail('O valor supera o saldo em aberto da parcela.', 409);
    const paymentDate = date(input.date), method = enumValue(input.method || (a.type === 'cash' ? 'cash' : 'transfer'), ['cash', 'pix', 'transfer', 'debit', 'credit', 'other'], 'Forma de pagamento');
    if (paymentDate > today()) fail('A liquidação deve representar um pagamento realizado, sem data futura.');
    if (paymentDate < a.openingDate) fail('A liquidação não pode ser anterior ao saldo inicial da conta.');
    if ((method === 'cash') !== (a.type === 'cash')) fail('Pagamentos em dinheiro devem usar uma conta do tipo caixa.');
    let cashSessionId = null;
    if (a.type === 'cash') {
      const session = input.cashSessionId ? get('cashSessions', input.cashSessionId) : find('cashSessions', s => s.accountId === a.id && s.status === 'open');
      if (!session || session.status !== 'open' || session.accountId !== a.id || session.branchId !== title.branchId) fail('Abra o caixa da mesma filial e conta antes de registrar dinheiro.', 409);
      if (paymentDate < session.openedDate || paymentDate !== today()) fail('Liquidações em caixa aberto devem usar a data de hoje.');
      if (title.direction === 'payable' && sessionExpected(session) < amountCents) fail('Saldo físico insuficiente no caixa.', 409);
      cashSessionId = session.id;
    }
    let sourceRecordId = null;
    if (input.sourceRecordId) {
      const record = store.get('records', input.sourceRecordId);
      if (find('settlements', s => s.sourceRecordId === record.id)) fail('Este registro histórico já foi conciliado.', 409);
      if ((record.type === 'income' ? 'receivable' : 'payable') !== title.direction || cents(record.amount) !== amountCents || record.date !== paymentDate) fail('Data, natureza e valor precisam coincidir com o registro histórico.');
      sourceRecordId = record.id;
    }
    const settlement = put('settlements', { ...base(), titleId, accountId: a.id, cashSessionId, branchId: title.branchId, direction: title.direction, amountCents, amount: reais(amountCents), date: paymentDate, method, reference: txt(input.reference, 'Comprovante/referência', false, 500), notes: txt(input.notes, 'Observações'), sourceRecordId });
    store.addActivity('finance_settlement', `${title.number} · ${title.direction === 'receivable' ? 'recebimento' : 'pagamento'} de R$ ${settlement.amount.toFixed(2)}`, { titleId, settlementId: settlement.id });
    return { settlement, title: decorateTitle(title) };
  }
  const settleTitle = (id, input) => request(`settle:${id}`, input, () => settleCore(id, input));
  function openCash(input) {
    return request('open-cash', input, () => {
      const a = account(input.accountId); if (a.type !== 'cash') fail('Selecione uma conta do tipo caixa.');
      if (find('cashSessions', s => s.accountId === a.id && s.status === 'open')) fail('Esta conta já possui um caixa aberto.', 409);
      const openingCents = cents(input.openingAmount, 'Valor contado na abertura'), bookOpeningCents = balance(a.id);
      const session = put('cashSessions', { ...base(), number: sequence('CX'), branchId: a.branchId, accountId: a.id, status: 'open', openingCents, openingAmount: reais(openingCents), bookOpeningCents, openingVariance: reais(openingCents - bookOpeningCents), openedDate: today(), operator: txt(input.operator, 'Operador', true, 200), notes: txt(input.notes, 'Observações') });
      store.addActivity('cash_opened', `${session.number} · caixa aberto`, { sessionId: session.id }); return session;
    });
  }
  function cashMovement(id, input) {
    return request(`cash-movement:${id}`, input, () => {
      const session = get('cashSessions', id); if (session.status !== 'open') fail('O caixa já está fechado.', 409);
      const kind = enumValue(input.kind, ['supply', 'withdrawal'], 'Movimento de caixa'), amountCents = cents(input.amount, 'Valor', { positive: true }), deltaCents = kind === 'supply' ? amountCents : -amountCents;
      if (deltaCents < 0 && sessionExpected(session) < amountCents) fail('A sangria supera o dinheiro disponível no caixa.', 409);
      const counterparty = input.counterpartyAccountId ? account(input.counterpartyAccountId) : null;
      if (counterparty?.id === session.accountId || counterparty?.type === 'cash') fail('Para transferência, selecione uma conta bancária ou de cartões diferente do caixa.');
      const movement = put('cashMovements', { ...base(), sessionId: id, accountId: session.accountId, branchId: session.branchId, counterpartyAccountId: counterparty?.id || null, kind, amount: reais(amountCents), deltaCents, date: today(), reason: txt(input.reason, 'Motivo', true, 1000) });
      store.addActivity('cash_movement', `${session.number} · ${kind === 'supply' ? 'suprimento' : 'sangria'}`, { movementId: movement.id }); return movement;
    });
  }
  function closeCash(id, input) {
    return request(`close-cash:${id}`, input, () => {
      const session = get('cashSessions', id); if (session.status === 'closed') return session;
      const counted = cents(input.countedAmount, 'Dinheiro contado no fechamento'), expected = sessionExpected(session), variance = counted - expected;
      const accountingVariance = counted - balance(session.accountId), note = txt(input.notes, 'Justificativa da conciliação', accountingVariance !== 0, 2000);
      if (accountingVariance) put('cashMovements', { ...base(), sessionId: id, accountId: session.accountId, branchId: session.branchId, counterpartyAccountId: null, kind: 'reconciliation', deltaCents: accountingVariance, amount: reais(Math.abs(accountingVariance)), date: today(), reason: note });
      const result = put('cashSessions', { ...session, status: 'closed', expectedAmount: reais(expected), countedAmount: reais(counted), variance: reais(variance), accountingVariance: reais(accountingVariance), closingNotes: note, closedAt: now(), updatedAt: now() });
      store.addActivity('cash_closed', `${session.number} · fechamento conciliado`, { sessionId: id, variance: result.variance, accountingVariance: result.accountingVariance }); return result;
    });
  }
  function createSale(input, { source = 'pos', storeOrderId = null } = {}) {
    return request(source === 'storefront' ? 'storefront-sale' : 'pos-sale', input, () => {
      const branchId = branch(input.branchId).id, customer = input.customerId ? store.get('customers', input.customerId) : null;
      if (!Array.isArray(input.items) || !input.items.length) fail('Adicione produtos ou serviços à venda.');
      const requirements = new Map();
      const items = input.items.map(raw => {
        obj(raw);
        const kind = enumValue(raw.kind || 'part', ['part', 'service'], 'Tipo do item'), item = kind === 'part' ? store.get('inventory', raw.inventoryId) : null;
        const serviceId = kind === 'service' && raw.serviceId ? store.get('services', raw.serviceId).id : null;
        const quantity = qty(raw.quantity), unitPrice = numeric(raw.unitPrice, 'Preço unitário'), totalCents = cents(quantity * unitPrice);
        if (item) requirements.set(item.id, rounded((requirements.get(item.id) || 0) + quantity));
        return { id: randomUUID(), kind, inventoryId: item?.id || null, serviceId, description: txt(raw.description || item?.name, 'Descrição', true, 500), quantity, unitPrice, totalCents, unitCost: item?.cost || 0, costKnown: kind === 'service' || item?.costKnown !== false, costCents: item ? cents(quantity * item.cost) : 0, commissionPercent: numeric(raw.commissionPercent ?? item?.commissionPercent ?? 0, 'Comissão (%)') };
      });
      if (items.some(row => row.commissionPercent > 100)) fail('Comissão não pode superar 100%.');
      for (const [id, quantity] of requirements) if (store.inventoryAvailability(id, undefined, branchId).availableQuantity + 1e-8 < quantity) fail(`Saldo disponível insuficiente para ${store.get('inventory', id).name} nesta filial. As reservas das OS são preservadas.`, 409);
      const subtotal = sum(items, row => row.totalCents), discount = cents(input.discount ?? 0, 'Desconto'); if (discount > subtotal) fail('O desconto supera o total da venda.');
      if (!Number.isSafeInteger(subtotal)) fail('O total excede a precisão monetária suportada.');
      const totalCents = subtotal - discount; if (!totalCents) fail('A venda precisa ter valor maior que zero.');
      const discounts = allocate(discount, items.map(row => row.totalCents));
      const lines = items.map((row, i) => ({ ...row, discountCents: discounts[i], netCents: row.totalCents - discounts[i], commissionCents: Math.round((row.totalCents - discounts[i]) * row.commissionPercent / 100) }));
      if (input.payments !== undefined && !Array.isArray(input.payments)) fail('Pagamentos devem ser uma lista.');
      const payments = input.payments || []; const paid = sum(payments, p => cents(obj(p).amount, 'Pagamento', { positive: true }));
      if (paid > totalCents) fail('Os pagamentos superam o total. Informe somente o valor recebido pela venda, sem o troco.');
      if (paid < totalCents && !customer) fail('Selecione o cliente para uma venda com saldo a receber.');
      const id = randomUUID(), sale = put('sales', { ...base(), id, number: sequence('VD'), status: 'completed', source, storeOrderId, branchId, customerId: customer?.id || null, customerName: customer?.name || 'Consumidor não identificado', date: today(), items: lines, subtotal: reais(subtotal), discount: reais(discount), total: reais(totalCents), totalCents, costCents: sum(lines, row => row.costCents), commissionCents: sum(lines, row => row.commissionCents), notes: txt(input.notes, 'Observações'), stockApplied: true, fiscalStatus: 'not_issued' });
      for (const [inventoryId, quantity] of requirements) stockMove(inventoryId, -quantity, branchId, source === 'storefront' ? 'storefront_sale' : 'pos_sale', id);
      const titles = makeTitles({ sourceKey: `sale:${id}`, sourceKind: 'sale', sourceId: id, direction: 'receivable', amountCents: totalCents, description: sale.number, branchId, customerId: customer?.id || null, economicClass: 'revenue', competenceDate: today(), installments: input.installments });
      let currentTitle = 0;
      for (const payment of payments) {
        let remaining = cents(payment.amount);
        while (remaining > 0) {
          const title = titles[currentTitle], open = title.amountCents - settledCents(title.id), value = Math.min(open, remaining);
          if (!value) { currentTitle++; continue; }
          settleCore(title.id, { ...payment, amount: reais(value), date: today() }); remaining -= value;
        }
      }
      store.addActivity('pos_sale', `${sale.number} · venda concluída`, { saleId: id, total: sale.total }); return { sale, titles: titles.map(decorateTitle), received: reais(paid), remaining: reais(totalCents - paid) };
    });
  }
  function fulfillStoreOrder(entry) {
    obj(entry); obj(entry.customer);
    const storeOrderId = txt(entry.id, 'Pedido da loja', true, 100), requestId = `storefront:${storeOrderId}`;
    if (entry.status !== 'fulfilled') fail('Confirme a entrega do pedido antes de gerar a venda.', 409);
    if (!Array.isArray(entry.items) || !entry.items.length) fail('O pedido da loja não tem produtos.');
    const customer = { name: txt(entry.customer.name, 'Nome do cliente', true, 200), phone: txt(entry.customer.phone, 'Telefone do cliente', true, 40), email: txt(entry.customer.email, 'E-mail do cliente', false, 254) };
    const items = entry.items.map(row => {
      obj(row); const quantity = qty(row.quantity), unitPrice = numeric(row.unitPrice, 'Preço registrado no pedido');
      if (row.total !== undefined && cents(row.total) !== cents(quantity * unitPrice)) fail('O total de um produto diverge do preço registrado no pedido.', 409);
      return { kind: 'part', inventoryId: txt(row.inventoryId, 'Produto', true, 100), description: txt(row.name, 'Descrição do produto', true, 500), quantity, unitPrice };
    });
    const totalCents = cents(entry.total, 'Total do pedido', { positive: true });
    if (sum(items, row => cents(row.quantity * row.unitPrice)) !== totalCents) fail('O total do pedido diverge dos produtos registrados.', 409);
    const input = { requestId, storeOrderId, number: txt(entry.number, 'Número do pedido', true, 100), branchId: txt(entry.branchId || 'main', 'Filial', true, 100), customer, items, totalCents, notes: txt(entry.notes, 'Observações') };
    return request('storefront-fulfillment', input, () => {
      // Name/contact data supplied by a public order do not establish identity with an existing customer.
      // Keep a traceable customer for this order; the enclosing request prevents duplicates on retries.
      const identified = store.save('customers', { ...customer, source: `storefront:${storeOrderId}` });
      return createSale({ requestId, branchId: input.branchId, customerId: identified.id, items, payments: [], notes: `${input.number}${input.notes ? ` · ${input.notes}` : ''}` }, { source: 'storefront', storeOrderId });
    });
  }
  function profile(kind, id) { return find('fiscalProfiles', p => p.entityKey === `${kind}:${id}`)?.fields || {}; }
  function saveFiscalProfile(input) {
    return store.transaction(() => {
      obj(input); const type = enumValue(input.entityType, ['customer', 'supplier', 'inventory', 'service', 'branch'], 'Cadastro fiscal');
      const id = txt(input.entityId, 'Cadastro', true); if (type === 'branch') branch(id, false); else store.get({ customer: 'customers', supplier: 'suppliers', inventory: 'inventory', service: 'services' }[type], id);
      const allowed = ['document', 'stateRegistration', 'address', 'municipalityCode', 'state', 'ncm', 'cest', 'cfop', 'taxSituation', 'origin', 'serviceCode', 'municipalServiceCode', 'taxRegime', 'notes'];
      const fields = {}; for (const key of allowed) fields[key] = txt(input.fields?.[key], key, false, key === 'notes' ? 2000 : 500);
      for (const [key, pattern] of Object.entries({ ncm: /^\d{8}$/, cest: /^\d{7}$/, cfop: /^\d{4}$/, municipalityCode: /^\d{7}$/, document: /^(\d{11}|\d{14})$/, origin: /^[0-8]$/ })) if (fields[key] && !pattern.test(fields[key])) fail(`Campo fiscal ${key} inválido.`);
      const old = find('fiscalProfiles', p => p.entityKey === `${type}:${id}`);
      return put('fiscalProfiles', { ...(old || base()), entityKey: `${type}:${id}`, entityType: type, entityId: id, fields, updatedAt: now() });
    });
  }
  function prepareFiscal(input) {
    return request('fiscal-draft', input, () => {
      const type = enumValue(input.documentType, ['nfe', 'nfse', 'nfce', 'conjugated'], 'Documento'), sourceKind = enumValue(input.sourceKind, ['order', 'sale'], 'Origem');
      const source = sourceKind === 'order' ? store.get('orders', input.sourceId) : get('sales', input.sourceId); if (source.status !== 'completed') fail('A origem precisa estar concluída.', 409);
      const branchId = source.branchId || 'main', b = branch(branchId, false), company = { ...b, ...profile('branch', branchId) };
      const customer = source.customerId ? store.get('customers', source.customerId) : null, customerFiscal = { ...(customer || {}), ...(customer ? profile('customer', customer.id) : {}) };
      const missing = [], need = (value, label) => { if (!String(value || '').trim()) missing.push(label); };
      need(company.document, 'CNPJ da filial'); need(company.address, 'Endereço da filial'); need(company.municipalityCode, 'Código IBGE da filial'); need(company.taxRegime, 'Regime tributário');
      need(customerFiscal.document, 'CPF/CNPJ do destinatário'); need(customerFiscal.address, 'Endereço do destinatário'); need(customerFiscal.municipalityCode, 'Código IBGE do destinatário');
      if (['nfe', 'nfce', 'conjugated'].includes(type)) need(company.stateRegistration, 'Inscrição estadual da filial');
      const original = source.items, gross = original.map(row => row.totalCents ?? cents(row.quantity * row.unitPrice)), allocations = allocate(cents(source.discount || 0), gross);
      const lines = original.map((row, index) => ({ description: row.description, kind: row.kind, inventoryId: row.inventoryId || null, serviceId: row.serviceId || null, quantity: row.quantity, unitPrice: row.unitPrice, gross: reais(gross[index]), discount: reais(allocations[index]), total: reais(gross[index] - allocations[index]), fiscal: profile(row.kind === 'part' ? 'inventory' : 'service', row.kind === 'part' ? row.inventoryId : row.serviceId) })).filter(row => type === 'nfse' ? row.kind === 'service' : type === 'conjugated' ? true : row.kind === 'part');
      if (!lines.length) fail('A origem não possui itens compatíveis com esse documento.');
      for (const line of lines) {
        if (line.kind === 'part') { need(line.fiscal.ncm, `${line.description}: NCM`); need(line.fiscal.cfop, `${line.description}: CFOP de saída`); need(line.fiscal.taxSituation, `${line.description}: CST/CSOSN`); need(line.fiscal.origin, `${line.description}: origem da mercadoria`); }
        else { need(line.fiscal.serviceCode || store.getSetting('serviceCode'), `${line.description}: código tributário do serviço`); need(line.fiscal.municipalServiceCode, `${line.description}: código municipal do serviço`); }
      }
      if (type === 'conjugated') missing.push('Regras e autorização do município/UF para emissão conjugada');
      const sourceKey = `${type}:${sourceKind}:${source.id}`, old = find('fiscalDrafts', row => row.sourceKey === sourceKey);
      const draft = put('fiscalDrafts', { ...(old || base()), number: old?.number || sequence('FISC'), sourceKey, documentType: type, sourceKind, sourceId: source.id, sourceNumber: source.number, branchId, customerId: customer?.id || null, company, customer: customerFiscal, items: lines, total: reais(sum(lines, row => cents(row.total))), missingFields: [...new Set(missing)], status: 'draft', fiscalDocument: false, transmitted: false, authorization: null, integrationStatus: 'pending_contract', notices: ['Preparação gerencial sem validade fiscal.', 'Assinatura, cálculos tributários, certificado e transmissão dependem de emissor homologado e configuração fiscal.', ...(type !== 'conjugated' ? [`Itens de ${type === 'nfse' ? 'mercadorias' : 'serviços'} são excluídos deste rascunho.`] : [])], updatedAt: now() });
      store.addActivity('fiscal_prepared', `${draft.number} · rascunho ${type.toUpperCase()}`, { draftId: draft.id }); return draft;
    });
  }
  function previewXml(input) {
    obj(input); const parsed = parseNfeXml(input.xml), branchId = branch(input.branchId).id, existing = find('xmlImports', row => row.accessKey === parsed.accessKey);
    if (existing && existing.xmlDigest !== digest(input.xml)) fail('Já existe outra versão de XML com essa chave. Confira o documento de origem.', 409);
    if (existing?.status === 'imported') return publicXml(existing);
    const target = branch(branchId), recipientMatches = Boolean(target.document) && target.document === parsed.recipientDocument;
    const inventory = store.list('inventory');
    const data = { ...(existing || base()), ...parsed, branchId, xmlDigest: digest(input.xml), xml: input.xml, status: 'preview', recipientMatches, warnings: [...parsed.warnings, ...(!target.document ? ['Cadastre o CNPJ da filial para confirmar o destinatário.'] : !recipientMatches ? ['O CNPJ do destinatário difere da filial selecionada.'] : [])], items: parsed.items.map(row => ({ ...row, suggestedInventoryId: inventory.find(v => v.sku.toUpperCase() === row.code.toUpperCase())?.id || null })), updatedAt: now() };
    store.transaction(() => put('xmlImports', data)); return publicXml(data);
  }
  const publicXml = row => { const { xml, ...safe } = row; return safe; };
  function importXml(id, input) {
    return request(`xml-import:${id}`, input, () => {
      const preview = get('xmlImports', id); if (preview.status === 'imported') return { import: publicXml(preview), purchase: get('purchases', preview.purchaseId), alreadyImported: true };
      const b = branch(input.branchId || preview.branchId); if (!b.document || b.document !== preview.recipientDocument) fail('O CNPJ da filial precisa coincidir com o destinatário do XML.', 409);
      if (input.confirmStructuralOnly !== true) fail('Confirme a conferência do documento: assinatura e situação atual na SEFAZ não foram consultadas.');
      if (!Array.isArray(input.mappings) || input.mappings.length !== preview.items.length) fail('Mapeie todos os produtos antes de importar.');
      const mapped = new Map(input.mappings.map(v => [String(v.line), v])); if (mapped.size !== preview.items.length) fail('Mapeamento de produtos repetido.');
      let supplier;
      if (input.supplierId) supplier = store.get('suppliers', input.supplierId);
      else { const matched = find('fiscalProfiles', p => p.entityType === 'supplier' && p.fields.document === preview.supplier.document); supplier = matched ? store.get('suppliers', matched.entityId) : store.save('suppliers', { name: preview.supplier.name, phone: preview.supplier.phone, email: preview.supplier.email, notes: `Fornecedor cadastrado a partir da NF-e ${preview.number}.` }); }
      const oldFiscal = profile('supplier', supplier.id); if (oldFiscal.document && oldFiscal.document !== preview.supplier.document) fail('O CNPJ do fornecedor selecionado difere do XML.');
      saveFiscalProfile({ entityType: 'supplier', entityId: supplier.id, fields: { ...oldFiscal, document: preview.supplier.document, address: preview.supplier.address, stateRegistration: preview.supplier.stateRegistration } });
      const items = preview.items.map(row => {
        const mapping = mapped.get(String(row.line)); if (!mapping) fail('Mapeamento incompleto.');
        let item;
        if (mapping.inventoryId) item = store.get('inventory', mapping.inventoryId);
        else {
          const sku = txt(mapping.sku || row.code, 'SKU do novo produto', true, 100).toUpperCase();
          if (store.list('inventory').some(v => v.sku.toUpperCase() === sku)) fail(`O SKU ${sku} já existe. Vincule o produto existente.`, 409);
          item = store.save('inventory', { sku, name: txt(mapping.name || row.description, 'Produto', true, 250), quantity: 0, unit: row.unit, cost: row.unitPrice, salePrice: numeric(mapping.salePrice ?? 0, 'Preço de venda'), supplierId: supplier.id, supplier: supplier.name });
        }
        const p = profile('inventory', item.id); if (!p.ncm && row.ncm) saveFiscalProfile({ entityType: 'inventory', entityId: item.id, fields: { ...p, ncm: row.ncm, ...(row.cest ? { cest: row.cest } : {}) } });
        return { inventoryId: item.id, quantity: row.quantity, unitCost: row.unitPrice };
      });
      const purchase = createPurchaseCore({ supplierId: supplier.id, branchId: b.id, items, date: preview.issuedDate, notes: `Entrada pela chave NF-e ${preview.accessKey}. Custo gerencial rateado; créditos tributários não calculados.`, source: 'nfe_xml', xmlAccessKey: preview.accessKey }, preview.totalCents);
      const received = receiveCore(purchase.id, { date: input.date || today(), dueDate: input.dueDate || preview.issuedDate, items: purchase.items.map(row => ({ itemId: row.id, quantity: row.quantity })), installments: input.installments?.length ? input.installments : preview.installments.length ? preview.installments : undefined });
      const imported = put('xmlImports', { ...preview, status: 'imported', branchId: b.id, supplierId: supplier.id, purchaseId: purchase.id, receiptId: received.receipt.id, importedAt: now(), updatedAt: now() });
      store.addActivity('nfe_xml_imported', `NF-e ${preview.number} importada`, { accessKey: preview.accessKey, purchaseId: purchase.id }); return { import: publicXml(imported), ...received, alreadyImported: false };
    });
  }
  function insights({ from, to, branchId } = {}) {
    if (from) date(from); if (to) date(to); if (from && to && from > to) fail('O início do período deve ser anterior ao fim.'); if (branchId) branch(branchId, false);
    const fits = row => !branchId || (row.branchId || 'main') === branchId;
    const orders = store.list('orders').filter(row => row.status === 'completed' && fits(row) && inPeriod(row.completedAt, from, to));
    const sales = list('sales').filter(row => fits(row) && inPeriod(row.date, from, to));
    const titles = list('titles'), manual = titles.filter(row => row.sourceKind === 'manual' && fits(row) && inPeriod(row.competenceDate, from, to));
    const orderRevenue = sum(orders, row => cents(row.total)), saleRevenue = sum(sales, row => row.totalCents);
    const manualRevenue = sum(manual.filter(row => row.direction === 'receivable' && !['transfer', 'inventory', 'commission_payment'].includes(row.economicClass)), row => row.amountCents);
    const orderCost = sum(orders, row => cents(row.commissionSnapshot?.partsCost ?? sum(row.items.filter(v => v.kind === 'part'), v => v.quantity * Number(v.unitCost || 0)))) , saleCost = sum(sales, row => row.costCents);
    const commissions = sum(orders, row => cents(row.commissionSnapshot?.totalCommission || 0)) + sum(sales, row => row.commissionCents);
    const expenses = sum(manual.filter(row => row.direction === 'payable' && !['transfer', 'inventory', 'commission_payment'].includes(row.economicClass)), row => row.amountCents);
    const receipts = list('settlements').filter(row => fits(row) && inPeriod(row.date, from, to)), received = sum(receipts.filter(row => row.direction === 'receivable'), row => row.amountCents), paid = sum(receipts.filter(row => row.direction === 'payable'), row => row.amountCents);
    const cashMoves = list('cashMovements').filter(row => fits(row) && inPeriod(row.date, from, to));
    const financing = sum(cashMoves.filter(row => row.kind !== 'reconciliation' && !row.counterpartyAccountId), row => row.deltaCents), reconciliation = sum(cashMoves.filter(row => row.kind === 'reconciliation'), row => row.deltaCents);
    const reconciledRecordIds = new Set(list('settlements').map(row => row.sourceRecordId).filter(Boolean));
    const historical = store.list('records').filter(row => !reconciledRecordIds.has(row.id) && inPeriod(row.date, from, to));
    const groups = new Map(); for (const movement of receipts) { const t = titles.find(row => row.id === movement.titleId); const key = `${movement.direction}:${t?.categoryName || (t?.sourceKind === 'purchase_receipt' ? 'Compra de estoque' : t?.sourceKind === 'order' ? 'Ordens de serviço' : t?.sourceKind === 'sale' ? 'Vendas PDV' : 'Sem categoria')}`; const current = groups.get(key) || { direction: movement.direction, category: key.split(':').slice(1).join(':'), amountCents: 0 }; current.amountCents += movement.amountCents; groups.set(key, current); }
    const revenue = orderRevenue + saleRevenue + manualRevenue, cost = orderCost + saleCost, result = revenue - cost - commissions - expenses;
    return { period: { from: from || null, to: to || null, branchId: branchId || null }, dre: { revenue: reais(revenue), orderRevenue: reais(orderRevenue), saleRevenue: reais(saleRevenue), otherRevenue: reais(manualRevenue), goodsCost: reais(cost), commissions: reais(commissions), operatingExpenses: reais(expenses), result: reais(result), marginPercent: revenue ? Math.round(result / revenue * 10000) / 100 : 0 }, drd: { received: reais(received), paid: reais(paid), operatingCash: reais(received - paid), funding: reais(financing), reconciliation: reais(reconciliation), netChange: reais(received - paid + financing + reconciliation), categories: [...groups.values()].map(row => ({ ...row, amount: reais(row.amountCents) })) }, kpis: { completedOrders: orders.length, completedSales: sales.length, averageSale: sales.length ? reais(Math.round(saleRevenue / sales.length)) : 0, openReceivable: reais(sum(titles.filter(row => row.direction === 'receivable' && fits(row)), row => row.amountCents - settledCents(row.id))), openPayable: reais(sum(titles.filter(row => row.direction === 'payable' && fits(row)), row => row.amountCents - settledCents(row.id))) }, historical: { count: historical.length, income: sum(historical.filter(row => row.type === 'income'), row => Number(row.amount)), expense: sum(historical.filter(row => row.type === 'expense'), row => Number(row.amount)), excludedFromReports: true }, explanations: ['DRE gerencial por competência: OS concluídas e vendas são reconhecidas uma vez; suas contas a receber não somam receita novamente.', 'Compra de estoque gera obrigação e saída realizada quando paga; o custo entra na DRE quando a mercadoria é vendida ou usada em OS.', 'Comissões das operações usam os valores registrados na conclusão. A categoria Pagamento de comissão não gera nova despesa por competência.', 'DRD/fluxo de caixa usa somente liquidações efetivas. Suprimentos, sangrias e diferenças de caixa são mostrados separados; transferências internas não alteram o caixa consolidado.', 'Registros financeiros antigos ficam separados até serem vinculados a uma parcela pela conciliação. Nenhum registro antigo é copiado ou somado duas vezes.', 'Relatório gerencial, sem escrituração contábil ou apuração tributária oficial. Custos desconhecidos e tributos não cadastrados reduzem a precisão do resultado.'], warnings: [...new Set(orders.flatMap(row => row.commissionSnapshot?.warnings || []).concat(sales.some(row => row.items.some(item => !item.costKnown)) ? ['Há vendas com custo de mercadoria não informado.'] : []))] };
  }
  function state() {
    const collections = Object.fromEntries(Object.keys(TABLES).map(kind => [kind, list(kind)]));
    collections.accounts = collections.accounts.map(row => ({ ...row, openingBalance: reais(row.openingBalanceCents), balance: reais(balance(row.id)) }));
    collections.titles = collections.titles.map(decorateTitle);
    collections.cashSessions = collections.cashSessions.map(row => ({ ...row, expectedAmount: row.status === 'open' ? reais(sessionExpected(row)) : row.expectedAmount }));
    collections.xmlImports = collections.xmlImports.map(publicXml);
    const inventory = store.list('inventory');
    collections.branchStock = collections.branches.flatMap(b => inventory.map(item => ({ branchId: b.id, inventoryId: item.id, sku: item.sku, name: item.name, ...store.inventoryAvailability(item.id, undefined, b.id) })));
    const linked = new Set(collections.settlements.map(row => row.sourceRecordId).filter(Boolean));
    collections.unreconciledRecords = store.list('records').filter(row => !linked.has(row.id));
    return { business: { ...collections, insights: insights(), capabilities: { stockByBranch: true, taxIssuance: 'pending_contract', banking: 'pending_contract', tef: 'pending_contract', sintegra: 'pending_homologation', persistence: cloud ? 'cloud' : 'local' } } };
  }
  return { state, list, get, saveBranch, saveAccount, saveCategory, createPurchase, receivePurchase, createTitle, generateOrderTitles, settleTitle, openCash, cashMovement, closeCash, createSale, fulfillStoreOrder, transferStock, saveFiscalProfile, prepareFiscal, previewXml, importXml, insights, balance, publicXml };
}

export function registerBusinessRoutes(app, store, _dataDir, { cloud = false } = {}) {
  const service = createBusinessService(store, { cloud });
  app.get('/api/business/state', (_req, res) => res.json(service.state()));
  for (const [collection, method] of [['branches', 'saveBranch'], ['accounts', 'saveAccount'], ['categories', 'saveCategory']]) {
    app.post(`/api/business/${collection}`, (req, res) => res.status(201).json(service[method](req.body)));
    app.patch(`/api/business/${collection}/:id`, (req, res) => res.json(service[method](req.body, req.params.id)));
  }
  app.post('/api/business/purchases', (req, res) => res.status(201).json(service.createPurchase(req.body)));
  app.post('/api/business/purchases/:id/receive', (req, res) => res.json(service.receivePurchase(req.params.id, req.body)));
  app.post('/api/business/titles', (req, res) => res.status(201).json(service.createTitle(req.body)));
  app.post('/api/business/orders/:id/receivable', (req, res) => res.json(service.generateOrderTitles(req.params.id, req.body)));
  app.post('/api/business/titles/:id/settle', (req, res) => res.json(service.settleTitle(req.params.id, req.body)));
  app.post('/api/business/cash/sessions', (req, res) => res.status(201).json(service.openCash(req.body)));
  app.post('/api/business/cash/sessions/:id/movements', (req, res) => res.json(service.cashMovement(req.params.id, req.body)));
  app.post('/api/business/cash/sessions/:id/close', (req, res) => res.json(service.closeCash(req.params.id, req.body)));
  app.post('/api/business/sales', (req, res) => res.status(201).json(service.createSale(req.body)));
  app.post('/api/business/stock/transfers', (req, res) => res.json(service.transferStock(req.body)));
  app.get('/api/business/reports', (req, res) => res.json(service.insights(req.query)));
  app.post('/api/business/fiscal/profiles', (req, res) => res.json(service.saveFiscalProfile(req.body)));
  app.post('/api/business/fiscal/drafts', (req, res) => res.json(service.prepareFiscal(req.body)));
  app.get('/api/business/fiscal/drafts/:id/export', (req, res) => { const row = service.get('fiscalDrafts', req.params.id); res.attachment(`${row.number}-rascunho.json`).type('application/json').send(JSON.stringify(row, null, 2)); });
  app.post('/api/business/fiscal/xml/preview', (req, res) => res.json(service.previewXml(req.body)));
  app.post('/api/business/fiscal/xml/:id/import', (req, res) => res.json(service.importXml(req.params.id, req.body)));
  app.get('/api/business/fiscal/sintegra', (_req, res) => res.json({ status: 'pending_homologation', fiscalFile: false, missingFields: ['Contrato e leiaute aplicável à UF e ao período', 'Validação da escrituração pelo responsável fiscal', 'Homologação do gerador e do validador fiscal'], message: 'Nenhum arquivo Sintegra fiscal foi gerado. A preparação exige configuração e validação específicas.' }));
  return service;
}

// NF-e MOC 7.0: https://www.nfe.fazenda.gov.br/portal/principal.aspx
// Structural validation only. No remote entities, signatures, or SEFAZ calls.
export function parseNfeXml(xml) {
  if (typeof xml !== 'string' || !xml.trim() || Buffer.byteLength(xml, 'utf8') > 4 * 1024 * 1024) fail('Envie um XML NF-e de até 4 MB.');
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) fail('XML com DTD ou entidades externas não é aceito.');
  const ns = 'http://www.portalfiscal.inf.br/nfe', signatureNs = 'http://www.w3.org/2000/09/xmldsig#';
  const parser = new SaxesParser({ xmlns: true }), stack = []; let root;
  parser.on('doctype', () => fail('DTD não permitido.'));
  parser.on('processinginstruction', () => fail('Instruções de processamento não são permitidas.'));
  parser.on('opentag', tag => {
    if (stack.length > 64) fail('XML possui profundidade inválida.');
    if (![ns, signatureNs].includes(tag.uri)) fail('Namespace XML não reconhecido.');
    const node = { name: tag.local, uri: tag.uri, attrs: Object.fromEntries(Object.values(tag.attributes).map(a => [a.local, a.value])), children: [], text: '' };
    if (stack.length) stack.at(-1).children.push(node); else if (root) fail('XML deve ter uma única raiz.'); else root = node;
    stack.push(node);
  });
  parser.on('text', value => { if (stack.length) stack.at(-1).text += value; });
  parser.on('cdata', () => fail('CDATA não é permitido neste importador NF-e.'));
  parser.on('closetag', () => stack.pop());
  parser.on('error', () => fail('XML malformado; confira o arquivo original.'));
  try { parser.write(xml).close(); } catch (error) { if (error instanceof DomainError) throw error; fail('Não foi possível interpretar o XML NF-e.'); }
  const children = (node, name) => node?.children.filter(n => n.name === name && n.uri === ns) || [];
  const one = (node, name, required = true) => { const matches = children(node, name); if (matches.length > 1 || (required && matches.length !== 1)) fail(`Estrutura XML inválida: ${name}.`); return matches[0]; };
  const value = (node, name, required = false) => one(node, name, required)?.text.trim() || '';
  if (root?.name !== 'nfeProc' || root.uri !== ns) fail('Envie o XML processado nfeProc com o protocolo de autorização.');
  const nfe = one(root, 'NFe'), info = one(nfe, 'infNFe'), protocol = one(one(root, 'protNFe'), 'infProt'), ide = one(info, 'ide'), emit = one(info, 'emit'), dest = one(info, 'dest');
  if (info.attrs.versao !== '4.00') fail('Este importador aceita o leiaute NF-e 4.00.');
  const accessKey = (info.attrs.Id || '').replace(/^NFe/, '');
  if (!/^\d{44}$/.test(accessKey)) fail('Chave de acesso inválida.');
  let weight = 2, checksum = 0; for (let i = 42; i >= 0; i--) { checksum += Number(accessKey[i]) * weight; weight = weight === 9 ? 2 : weight + 1; }
  const digit = 11 - checksum % 11; if (Number(accessKey[43]) !== (digit >= 10 ? 0 : digit)) fail('Dígito verificador da chave de acesso inválido.');
  if (value(protocol, 'chNFe', true) !== accessKey || !['100', '150'].includes(value(protocol, 'cStat', true))) fail('O XML não contém um protocolo de uso autorizado correspondente.');
  if (value(ide, 'tpAmb', true) !== '1' || value(protocol, 'tpAmb', true) !== '1') fail('XML de homologação não gera estoque ou contas reais.');
  if (value(ide, 'mod', true) !== '55' || value(ide, 'tpNF', true) !== '1') fail('Importe uma NF-e modelo 55 de saída do fornecedor.');
  const supplierDocument = value(emit, 'CNPJ', true), recipientDocument = value(dest, 'CNPJ', true), number = value(ide, 'nNF', true), series = value(ide, 'serie', true), issued = value(ide, 'dhEmi') || value(ide, 'dEmi');
  const issuedDate = date(issued.slice(0, 10), 'Emissão da NF-e');
  if (!/^\d{14}$/.test(supplierDocument) || !/^\d{14}$/.test(recipientDocument)) fail('CNPJ do emitente ou destinatário inválido.');
  if (accessKey.slice(6, 20) !== supplierDocument || accessKey.slice(20, 22) !== '55' || accessKey.slice(22, 25) !== series.padStart(3, '0') || accessKey.slice(25, 34) !== number.padStart(9, '0') || accessKey.slice(2, 6) !== issuedDate.slice(2, 7).replace('-', '') || accessKey.slice(0, 2) !== value(ide, 'cUF', true) || accessKey.slice(34, 35) !== value(ide, 'tpEmis', true) || accessKey.slice(35, 43) !== value(ide, 'cNF', true) || accessKey.slice(43) !== value(ide, 'cDV', true)) fail('Os dados da nota não correspondem à chave de acesso.');
  const total = one(one(info, 'total'), 'ICMSTot'), totalCents = cents(value(total, 'vNF', true), 'Total da NF-e');
  const details = children(info, 'det'); if (!details.length) fail('NF-e sem produtos.'); const seen = new Set();
  const items = details.map(det => {
    const p = one(det, 'prod'), line = det.attrs.nItem; if (!/^\d+$/.test(line || '') || Number(line) <= 0 || seen.has(line)) fail('Numeração dos produtos inválida.'); seen.add(line);
    const quantity = qty(value(p, 'qCom', true)), unitPrice = numeric(value(p, 'vUnCom', true), 'Custo unitário'), lineCents = cents(value(p, 'vProd', true), 'Valor do produto');
    if (Math.abs(cents(quantity * unitPrice) - lineCents) > 1) fail('Quantidade, valor unitário e total de produto inconsistentes.');
    return { line, code: txt(value(p, 'cProd', true), 'Código do produto', true, 100), description: txt(value(p, 'xProd', true), 'Descrição', true, 250), quantity, unit: txt(value(p, 'uCom', true), 'Unidade', true, 20), unitPrice, lineCents, ncm: value(p, 'NCM'), cest: value(p, 'CEST'), sourceCfop: value(p, 'CFOP') };
  });
  if (Math.abs(sum(items, i => i.lineCents) - cents(value(total, 'vProd', true))) > 1) fail('A soma dos produtos não confere com o total de produtos da NF-e.');
  const charge = one(info, 'cobr', false), installments = children(charge, 'dup').map(row => ({ dueDate: date(value(row, 'dVenc', true)), amount: reais(cents(value(row, 'vDup', true), 'Duplicata', { positive: true })) }));
  if (installments.length && sum(installments, i => cents(i.amount)) !== totalCents) fail('As duplicatas não conferem com o total da NF-e. Ajuste o documento antes de importar.');
  const address = one(emit, 'enderEmit', false);
  return { accessKey, number, series, issuedDate, recipientDocument, supplier: { document: supplierDocument, name: value(emit, 'xNome', true), stateRegistration: value(emit, 'IE'), address: address ? ['xLgr', 'nro', 'xBairro', 'xMun', 'UF', 'CEP'].map(k => value(address, k)).filter(Boolean).join(', ') : '', phone: address ? value(address, 'fone') : '', email: '' }, items, total: reais(totalCents), totalCents, installments, protocol: value(protocol, 'nProt', true), warnings: ['Validação estrutural e aritmética. Assinatura digital e situação atual na SEFAZ não foram consultadas.', 'Custo de aquisição gerencial rateado pelo valor da nota; créditos tributários não são calculados.'] };
}

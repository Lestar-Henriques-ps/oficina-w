import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {matchCommissionCriterion, validateSupplierDetails} from './criteria.mjs';

const COLLECTIONS = new Set(['customers', 'vehicles', 'inventory', 'quotes', 'orders', 'invoices', 'records', 'activities', 'chatMessages', 'mechanics', 'suppliers', 'supplierOffers', 'services', 'contactRequests']);
const TABLE = { chatMessages: 'chat_messages' };
const now = () => new Date().toISOString();
const today = () => now().slice(0, 10);
const money = (value) => Math.round((value + Number.EPSILON) * 100) / 100;

export class DomainError extends Error {
  constructor(message, status = 400, details) {
    super(message);
    this.name = 'DomainError';
    this.status = status;
    if (details) this.details = details;
  }
}

function fail(message, status = 400, details) { throw new DomainError(message, status, details); }
function text(value, label, { required = false, max = 500 } = {}) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string') fail(`${label} deve ser texto.`);
  const result = value.trim();
  if (required && !result) fail(`Informe ${label.toLowerCase()}.`);
  if (result.length > max) fail(`${label} deve ter até ${max} caracteres.`);
  return result;
}
function number(value, label, { min = 0, max = 1e12, fallback } = {}) {
  if ((value === undefined || value === null || value === '') && fallback !== undefined) return fallback;
  if (!['number', 'string'].includes(typeof value) || (typeof value === 'string' && !value.trim())) fail(`${label} deve ser um número válido.`);
  const result = Number(value);
  if (!Number.isFinite(result) || result < min || result > max) fail(`${label} deve ser um número entre ${min} e ${max}.`);
  return result;
}
function date(value, label = 'Data') {
  const result = text(value || today(), label, { required: true, max: 10 });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(result) || Number.isNaN(Date.parse(`${result}T12:00:00Z`)) || new Date(`${result}T12:00:00Z`).toISOString().slice(0, 10) !== result) fail(`${label} inválida.`);
  return result;
}
function imageCredits(value) {
  if(value===undefined||value===null)return null;
  object(value);const sourceUrl=text(value.sourceUrl,'Origem da imagem',{required:true,max:1500});
  try{const url=new URL(sourceUrl);if(url.protocol!=='https:'||url.username||url.password)throw new Error();}catch{fail('A origem da imagem deve ser um endereço HTTPS.');}
  return{sourceUrl,author:text(value.author,'Autor',{required:true,max:180}),license:text(value.license,'Licença',{required:true,max:100}),illustrative:value.illustrative===true};
}
function document(value) {
  const result = text(value, 'CPF/CNPJ', { max: 25 }).replace(/[.\-\/\s]/g, '');
  if (result && !/^(\d{11}|\d{14})$/.test(result)) fail('CPF/CNPJ deve conter 11 ou 14 dígitos.');
  return result;
}
function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('Envie um objeto válido.');
  return value;
}
function optionalNumber(value, label, options = {}) {
  return value === undefined || value === null || value === '' ? null : number(value, label, options);
}
function ids(value, label, max = 5) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > max) fail(`${label} deve conter até ${max} arquivos.`);
  return [...new Set(value.map((id) => text(id, label, { required: true, max: 100 })))];
}
function url(value, label) {
  const result = text(value, label, { max: 1500 });
  if (result) {
    let parsed;
    try { parsed = new URL(result); } catch { fail(`${label} inválida.`); }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) fail(`${label} deve ser um endereço HTTP ou HTTPS sem credenciais.`);
  }
  return result;
}
function commissionRules(value) {
  if (value === undefined || value === null) return null;
  object(value);
  const serviceMode = value.serviceMode || 'percent';
  if (!['percent', 'hourly', 'both'].includes(serviceMode)) fail('Modalidade de comissão inválida.');
  return { productPercent: number(value.productPercent, 'Comissão por produto', { fallback: 0, max: 100 }), servicePercent: number(value.servicePercent, 'Comissão por serviço', { fallback: 0, max: 100 }), hourlyRate: money(number(value.hourlyRate, 'Comissão por hora', { fallback: 0, max: 1000000 })), serviceMode };
}

function discountAllocation(items, discount) {
  const cents = items.map((item) => Math.round(item.total * 100));
  const total = cents.reduce((sum, value) => sum + value, 0);
  const discountCents = Math.round(discount * 100);
  if (!total) return cents.map(() => 0);
  const totalInteger = BigInt(total);
  const shares = cents.map((value, index) => {
    const numerator = BigInt(value) * BigInt(discountCents);
    return { index, remainder: numerator % totalInteger, allocated: Number(numerator / totalInteger) };
  });
  let remaining = discountCents - shares.reduce((sum, share) => sum + share.allocated, 0);
  for (const share of [...shares].sort((a, b) => a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1)) if (remaining-- > 0) share.allocated++;
  return shares.map((share) => share.allocated / 100);
}

export function calculateCommissionSummary(store, input) {
  const configured = store.getSetting('operationsConfig')?.commission || {};
  const config = { commission: { productPercent: 0, servicePercent: 0, hourlyRate: 0, serviceMode: 'percent', ...configured } };
  const mechanic = input.mechanic || (input.mechanicId ? store.get('mechanics', input.mechanicId) : null);
  const rules = { ...config.commission, ...(mechanic?.commission || {}) };
  const discounts = discountAllocation(input.items, input.discount || 0);
  const warnings = [];
  if (!mechanic) warnings.push('Mecânico ainda não atribuído: as comissões estão zeradas até a atribuição.');
  const lines = input.items.map((item, index) => {
    const inventory = item.inventoryId ? store.get('inventory', item.inventoryId) : null;
    const service = item.serviceId ? store.get('services', item.serviceId) : null;
    const netRevenue = money(item.total - discounts[index]);
    const unitCost = item.kind === 'part' ? item.unitCost ?? inventory?.cost ?? 0 : 0;
    const costKnown = item.kind === 'service' || item.costKnown === true;
    const partsCost = item.kind === 'part' ? money(unitCost * item.quantity) : 0;
    if (!costKnown) warnings.push(`Custo de “${item.description}” não informado; o resultado da oficina está superestimado.`);
    const conditional = matchCommissionCriterion(store.getSetting('operationsConfig')?.commissionCriteria, {input,item,inventory,service,netRevenue,mechanic});
    const productPercent = conditional?.productPercent ?? inventory?.commissionPercent ?? rules.productPercent;
    const serviceOverrides = service?.commissionMode && service.commissionMode !== 'inherit';
    const servicePercent = conditional?.servicePercent ?? (serviceOverrides ? service.commissionPercent ?? rules.servicePercent : rules.servicePercent);
    const hourlyRate = conditional?.hourlyRate ?? (serviceOverrides ? service.hourlyRate ?? rules.hourlyRate : rules.hourlyRate);
    const mode = conditional?.serviceMode ?? (serviceOverrides ? service.commissionMode : rules.serviceMode);
    const productCommission = mechanic && item.kind === 'part' ? money(netRevenue * productPercent / 100) : 0;
    const serviceCommission = mechanic && item.kind === 'service' && ['percent', 'both'].includes(mode) ? money(netRevenue * servicePercent / 100) : 0;
    const hourCommission = mechanic && item.kind === 'service' && ['hourly', 'both'].includes(mode) ? money((item.hours || 0) * hourlyRate) : 0;
    if (mechanic && item.kind === 'service' && ['hourly', 'both'].includes(mode) && !item.hours) warnings.push(`Informe as horas de “${item.description}” para calcular a comissão por hora.`);
    return { itemId: item.id || null, description: item.description, kind: item.kind, quantity: item.quantity, grossRevenue: item.total, discount: discounts[index], netRevenue, unitCost, partsCost, costKnown, hours: item.hours || 0, productCommission, serviceCommission, hourCommission, totalCommission: money(productCommission + serviceCommission + hourCommission), appliedRules: { productPercent, servicePercent, hourlyRate, serviceMode: mode, ...(conditional ? {criterionId:conditional.id,criterionName:conditional.name} : {}) } };
  });
  const sum = (key, kind) => money(lines.filter((line) => !kind || line.kind === kind).reduce((total, line) => total + line[key], 0));
  const revenue = money(input.total ?? sum('netRevenue'));
  const partsCost = sum('partsCost');
  const totalCommission = sum('totalCommission');
  const grossContribution = money(revenue - partsCost - totalCommission);
  if (grossContribution < 0) warnings.push('O custo das peças e as comissões superam a receita desta OS.');
  return { revenue, partsRevenue: sum('netRevenue', 'part'), servicesRevenue: sum('netRevenue', 'service'), partsCost, productCommission: sum('productCommission'), serviceCommission: sum('serviceCommission'), hourCommission: sum('hourCommission'), totalCommission, grossContribution, grossContributionPercent: revenue ? money(grossContribution / revenue * 100) : 0, mechanicId: mechanic?.id || null, mechanicName: mechanic?.name || '', lines, warnings: [...new Set(warnings)], estimate: true, calculatedAt: now(), explanation: 'Resultado estimado após custo das peças e comissões. Não inclui impostos, despesas fixas, taxas ou outras despesas. Comissão sobre receita após desconto; horas são o total de cada linha.' };
}


export function createStore(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, 'app.sqlite'));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS customers (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS vehicles (id TEXT PRIMARY KEY, customer_id TEXT NOT NULL REFERENCES customers(id), plate TEXT NOT NULL UNIQUE, data TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS inventory (id TEXT PRIMARY KEY, sku TEXT NOT NULL UNIQUE COLLATE NOCASE, data TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS quotes (id TEXT PRIMARY KEY, customer_id TEXT NOT NULL REFERENCES customers(id), vehicle_id TEXT REFERENCES vehicles(id), data TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, quote_id TEXT NOT NULL UNIQUE REFERENCES quotes(id), customer_id TEXT NOT NULL REFERENCES customers(id), vehicle_id TEXT REFERENCES vehicles(id), data TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS invoices (id TEXT PRIMARY KEY, order_id TEXT NOT NULL UNIQUE REFERENCES orders(id), data TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS records (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS activities (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS chat_messages (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS counters (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS mechanics (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS suppliers (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS supplierOffers (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS services (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS contactRequests (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS operation_requests (id TEXT PRIMARY KEY, kind TEXT NOT NULL, fingerprint TEXT NOT NULL, result TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS stock_balances (inventory_id TEXT NOT NULL REFERENCES inventory(id), branch_id TEXT NOT NULL, quantity REAL NOT NULL CHECK(quantity>=0), PRIMARY KEY(inventory_id,branch_id));
    CREATE INDEX IF NOT EXISTS activities_created ON activities(created_at);
    CREATE INDEX IF NOT EXISTS chat_created ON chat_messages(created_at);
  `);
  db.exec("INSERT INTO stock_balances(inventory_id,branch_id,quantity) SELECT id,'main',CAST(json_extract(data,'$.quantity') AS REAL) FROM inventory WHERE NOT EXISTS(SELECT 1 FROM stock_balances WHERE inventory_id=inventory.id)");
  let txDepth = 0;
  const reservationProviders = [];

  const table = (collection) => {
    if (!COLLECTIONS.has(collection)) fail('Coleção não disponível.', 404);
    return TABLE[collection] || collection;
  };
  const parse = (row) => row ? JSON.parse(row.data) : undefined;
  const list = (collection) => db.prepare(`SELECT data FROM ${table(collection)} ORDER BY created_at DESC, rowid DESC`).all().map(parse);
  const get = (collection, id) => {
    if (typeof id !== 'string' || !id) fail('Identificador inválido.');
    const result = parse(db.prepare(`SELECT data FROM ${table(collection)} WHERE id=?`).get(id));
    if (!result) fail('Registro não encontrado.', 404);
    return result;
  };
  function transaction(fn) {
    const outermost = txDepth === 0;
    if (outermost) db.exec('BEGIN IMMEDIATE');
    txDepth++;
    try {
      const result = fn();
      if (result && typeof result.then === 'function') fail('A transação deve ser síncrona.');
      if (outermost) db.exec('COMMIT');
      return result;
    } catch (error) {
      if (outermost) {
        try { db.exec('ROLLBACK'); } catch { /* Preserve the original transaction error. */ }
      }
      if (/UNIQUE constraint failed: inventory.sku/.test(error.message)) fail('Já existe um item com esse código/SKU.', 409);
      if (/UNIQUE constraint failed: vehicles.plate/.test(error.message)) fail('Já existe um veículo com essa placa.', 409);
      throw error;
    } finally {
      txDepth--;
    }
  }
  function persist(collection, item) {
    const extra = collection === 'vehicles' ? { customer_id: item.customerId, plate: item.plate }
      : collection === 'inventory' ? { sku: item.sku }
      : collection === 'quotes' ? { customer_id: item.customerId, vehicle_id: item.vehicleId || null }
      : collection === 'orders' ? { quote_id: item.quoteId, customer_id: item.customerId, vehicle_id: item.vehicleId || null }
      : collection === 'invoices' ? { order_id: item.orderId }
      : {};
    const fields = ['id', 'data', 'created_at', ...Object.keys(extra)];
    const values = [item.id, JSON.stringify(item), item.createdAt, ...Object.values(extra)];
    db.prepare(`INSERT INTO ${table(collection)} (${fields.join(',')}) VALUES (${fields.map(() => '?').join(',')}) ON CONFLICT(id) DO UPDATE SET ${fields.filter((f) => f !== 'id').map((f) => `${f}=excluded.${f}`).join(',')}`).run(...values);
    return item;
  }
  function sequence(prefix) {
    db.prepare('INSERT INTO counters(key,value) VALUES(?,1) ON CONFLICT(key) DO UPDATE SET value=value+1').run(prefix);
    return `${prefix}-${String(db.prepare('SELECT value FROM counters WHERE key=?').get(prefix).value).padStart(4, '0')}`;
  }
  function addActivity(type, title, detail = '') {
    return persist('activities', { id: randomUUID(), type: text(type, 'Tipo', { required: true, max: 100 }), title: text(title, 'Título', { required: true, max: 300 }), detail, createdAt: now() });
  }
  function getSetting(key) {
    const row = db.prepare('SELECT value FROM settings WHERE key=?').get(key);
    return row ? JSON.parse(row.value) : undefined;
  }
  function setSetting(key, value) {
    text(key, 'Chave da configuração', { required: true, max: 100 });
    const serialized = JSON.stringify(value);
    if (serialized === undefined || serialized.length > 100000) fail('Configuração inválida.');
    db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, serialized);
    return value;
  }
  if (getSetting('companyName') === undefined) setSetting('companyName', 'Minha oficina');

  function validateBranch(value = 'main') {
    const id = text(value || 'main', 'Filial', { required: true, max: 100 });
    const branches = getSetting('branchCatalog') || [{ id: 'main', name: 'Matriz', active: true }];
    if (!branches.some(branch => branch.id === id && branch.active !== false)) fail('Selecione uma filial ativa.', 400);
    return id;
  }
  function registerBranches(branches) {
    if (!Array.isArray(branches) || !branches.some(branch => branch.id === 'main')) fail('O cadastro de filiais precisa incluir a matriz.');
    const value = branches.map(branch => ({ id: text(branch.id, 'Filial', { required: true, max: 100 }), name: text(branch.name, 'Nome da filial', { required: true, max: 200 }), active: branch.active !== false }));
    if (JSON.stringify(getSetting('branchCatalog')) !== JSON.stringify(value)) setSetting('branchCatalog', value);
  }
  function branchStock(inventoryId, branchId = 'main') {
    get('inventory', inventoryId);
    return Number(db.prepare('SELECT quantity FROM stock_balances WHERE inventory_id=? AND branch_id=?').get(inventoryId, branchId)?.quantity || 0);
  }
  function adjustStock(inventoryId, delta, { branchId = 'main', reason = '', sourceId = '', excludeOrderId } = {}) {
    branchId = validateBranch(branchId);
    delta = number(delta, 'Movimentação', { min: -1e9, max: 1e9 });
    return transaction(() => {
      const item = get('inventory', inventoryId);
      const balance = Math.round((branchStock(inventoryId, branchId) + delta) * 1e6) / 1e6;
      if (balance < 0 || balance + 1e-8 < reservedQuantity(inventoryId, excludeOrderId, branchId)) fail('Saldo insuficiente na filial, considerando as reservas.', 409);
      db.prepare('INSERT INTO stock_balances(inventory_id,branch_id,quantity) VALUES(?,?,?) ON CONFLICT(inventory_id,branch_id) DO UPDATE SET quantity=excluded.quantity').run(inventoryId, branchId, balance);
      const total = Number(db.prepare('SELECT SUM(quantity) AS quantity FROM stock_balances WHERE inventory_id=?').get(inventoryId).quantity || 0);
      const updated = persist('inventory', { ...item, quantity: Number(total.toFixed(6)), updatedAt: now() });
      addActivity('stock_movement', `${item.name} · ${delta > 0 ? '+' : ''}${delta} ${item.unit}`, { inventoryId, branchId, quantity: delta, reason: text(reason, 'Motivo', { max: 500 }), sourceId: text(sourceId, 'Origem', { max: 200 }) });
      return { item: updated, branchQuantity: balance };
    });
  }
  function registerReservationProvider(provider) {
    if (typeof provider !== 'function') fail('Provedor de reservas inválido.');
    reservationProviders.push(provider);
  }

  function quoteValues(input) {
    const customerId = text(input.customerId, 'Cliente', { required: true });
    const customer = get('customers', customerId);
    const vehicleId = text(input.vehicleId, 'Veículo');
    const vehicle = vehicleId ? get('vehicles', vehicleId) : undefined;
    if (vehicle && vehicle.customerId !== customerId) fail('O veículo selecionado não pertence ao cliente.');
    if (!Array.isArray(input.items) || !input.items.length || input.items.length > 200) fail('Inclua entre 1 e 200 peças ou serviços no orçamento.');
    const items = input.items.map((raw, index) => {
      object(raw);
      const kind = raw.kind;
      if (!['part', 'service'].includes(kind)) fail(`Tipo inválido no item ${index + 1}.`);
      const inventoryId = text(raw.inventoryId, 'Item do estoque');
      if (inventoryId && kind !== 'part') fail('Somente peças podem ser vinculadas ao estoque.');
      const inventory = inventoryId ? get('inventory', inventoryId) : undefined;
      const serviceId = text(raw.serviceId, 'Serviço cadastrado');
      if (serviceId && kind !== 'service') fail('Somente serviços podem ser vinculados ao catálogo de serviços.');
      if (serviceId) get('services', serviceId);
      const quantity = number(raw.quantity, `Quantidade do item ${index + 1}`, { min: 0.000001, max: 1000000 });
      const unitPrice = money(number(raw.unitPrice, `Preço do item ${index + 1}`, { max: 1e9 }));
      return { id: typeof raw.id === 'string' && raw.id.length < 100 ? raw.id : randomUUID(), kind, inventoryId: inventoryId || null, serviceId: serviceId || null, description: text(raw.description, `Descrição do item ${index + 1}`, { required: true }), quantity, unitPrice, total: money(quantity * unitPrice), hours: number(raw.hours, 'Horas do serviço', { fallback: 0, max: 100000 }), unitCost: optionalNumber(raw.unitCost ?? inventory?.cost, 'Custo unitário', { max: 1e9 }), costKnown: raw.costKnown !== undefined ? raw.costKnown === true : Boolean(inventory && inventory.costKnown !== false), attachmentIds: ids(raw.attachmentIds, 'Imagens do item') };
    });
    const subtotal = money(items.reduce((sum, item) => sum + item.total, 0));
    if (!Number.isSafeInteger(Math.round(subtotal * 100))) fail('O valor do orçamento excede o limite suportado.');
    const discount = money(number(input.discount, 'Desconto', { fallback: 0, max: subtotal }));
    const mechanicId = text(input.mechanicId, 'Mecânico');
    const mechanic = mechanicId ? get('mechanics', mechanicId) : null;
    if (mechanic && !mechanic.active) fail('O mecânico selecionado está inativo.');
    return { branchId: validateBranch(input.branchId), customerId, customerName: customer.name, vehicleId: vehicleId || null, vehicleLabel: vehicle ? `${vehicle.make} ${vehicle.model}`.trim() : '', plate: vehicle?.plate || '', mechanicId: mechanic?.id || null, mechanicName: mechanic?.name || '', items, subtotal, discount, total: money(subtotal - discount), notes: text(input.notes, 'Observações', { max: 5000 }) };
  }

  function fillUnknownOrderCosts(inventoryId, cost) {
    for (const order of list('orders').filter((row) => row.status !== 'completed')) {
      if (!order.items.some((line) => line.inventoryId === inventoryId && line.costKnown === false)) continue;
      const items = order.items.map((line) => line.inventoryId === inventoryId && line.costKnown === false ? { ...line, unitCost: cost, costKnown: true } : line);
      const refreshed = { ...order, items, updatedAt: now() };
      const previous = order.commissionSnapshot;
      let summary;
      if (previous) {
        const lines = previous.lines.map((line, index) => {
          const current = items[index];
          return current.inventoryId === inventoryId && line.costKnown === false ? { ...line, unitCost: cost, partsCost: money(cost * current.quantity), costKnown: true } : line;
        });
        const partsCost = money(lines.reduce((total, line) => total + line.partsCost, 0));
        const grossContribution = money(previous.revenue - partsCost - previous.totalCommission);
        const warnings = previous.warnings.filter((warning) => !warning.startsWith('Custo de “') && warning !== 'O custo das peças e as comissões superam a receita desta OS.');
        for (const line of lines.filter((entry) => !entry.costKnown)) warnings.push(`Custo de “${line.description}” não informado; o resultado da oficina está superestimado.`);
        if (grossContribution < 0) warnings.push('O custo das peças e as comissões superam a receita desta OS.');
        summary = { ...previous, lines, partsCost, grossContribution, grossContributionPercent: previous.revenue ? money(grossContribution / previous.revenue * 100) : 0, warnings, costsUpdatedAt: now() };
      } else summary = calculateCommissionSummary({ get, getSetting }, refreshed);
      persist('orders', { ...refreshed, commissionSnapshot: summary });
    }
  }

  function save(collection, payload, id) {
    if (!['customers', 'vehicles', 'inventory', 'quotes', 'orders', 'records', 'mechanics', 'suppliers', 'supplierOffers', 'services'].includes(collection)) fail('Esta coleção não permite alteração direta.', 400);
    object(payload);
    return transaction(() => {
      const old = id ? get(collection, id) : undefined;
      const input = { ...old, ...payload };
      const base = { id: old?.id || randomUUID(), createdAt: old?.createdAt || now(), updatedAt: now(), source: text(input.source || 'local', 'Origem', { max: 300 }) };
      let value;
      if (collection === 'customers') {
        const email = text(input.email, 'E-mail', { max: 254 });
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail('Informe um e-mail válido.');
        value = { ...base, name: text(input.name, 'Nome do cliente', { required: true, max: 200 }), document: document(input.document), phone: text(input.phone, 'Telefone', { max: 40 }), email, notes: text(input.notes, 'Observações', { max: 2000 }) };
      } else if (collection === 'vehicles') {
        const customerId = text(input.customerId, 'Cliente', { required: true });
        get('customers', customerId);
        const plate = text(input.plate, 'Placa', { required: true, max: 12 }).toUpperCase().replace(/[\s-]/g, '');
        if (!/^[A-Z0-9]{5,10}$/.test(plate)) fail('Informe uma placa válida.');
        const year = input.year === undefined || input.year === '' || input.year === null ? null : number(input.year, 'Ano', { min: 1900, max: new Date().getUTCFullYear() + 2 });
        if (year !== null && !Number.isInteger(year)) fail('Ano deve ser inteiro.');
        value = { ...base, customerId, plate, make: text(input.make, 'Marca', { max: 100 }), model: text(input.model, 'Modelo', { required: true, max: 150 }), color: text(input.color, 'Cor', {max:80}), fuel: text(input.fuel, 'Combustível', {max:100}), imageIds: ids(input.imageIds, 'Imagens do veículo'), imageCredits: imageCredits(input.imageCredits), year, km: number(input.km, 'Quilometragem', { fallback: 0, max: 10000000 }) };
      } else if (collection === 'inventory') {
        const supplierId = text(input.supplierId, 'Fornecedor vinculado');
        if (supplierId) get('suppliers', supplierId);
        value = { ...base, sku: text(input.sku, 'Código/SKU', { required: true, max: 100 }).toUpperCase(), name: text(input.name, 'Nome do item', { required: true, max: 250 }), category: text(input.category, 'Categoria', { max: 100 }), quantity: number(input.quantity, 'Quantidade', { fallback: 0, max: 1e9 }), minQuantity: number(input.minQuantity, 'Estoque mínimo', { fallback: 0, max: 1e9 }), unit: text(input.unit || 'un', 'Unidade', { max: 20 }), cost: money(number(input.cost, 'Custo', { fallback: 0, max: 1e9 })), costKnown: Object.hasOwn(payload, 'costKnown') ? payload.costKnown === true : Object.hasOwn(payload, 'cost') && payload.cost !== undefined && payload.cost !== null && payload.cost !== '' ? true : Boolean(old && old.costKnown !== false), salePrice: money(number(input.salePrice, 'Preço de venda', { fallback: 0, max: 1e9 })), location: text(input.location, 'Localização', { max: 150 }), supplier: text(input.supplier, 'Fornecedor', { max: 200 }), supplierId: supplierId || null, imageIds: ids(input.imageIds, 'Imagens da peça'), imageCredits: imageCredits(input.imageCredits), commissionPercent: optionalNumber(input.commissionPercent, 'Comissão da peça', { max: 100 }) };
        if (!old || Object.hasOwn(payload, 'quantity')) {
          const branchId = validateBranch(payload.branchId);
          const branchQuantity = value.quantity;
          if (old && branchQuantity + 1e-8 < reservedQuantity(old.id, undefined, branchId)) fail('A quantidade não pode ficar abaixo do estoque reservado nas ordens abertas.', 409);
          const other = old ? Number(db.prepare('SELECT COALESCE(SUM(quantity),0) AS quantity FROM stock_balances WHERE inventory_id=? AND branch_id<>?').get(old.id, branchId).quantity) : 0;
          value.quantity = Number((branchQuantity + other).toFixed(6));
          value._stockWrite = { branchId, quantity: branchQuantity };
        }
      } else if (collection === 'mechanics') {
        value = { ...base, name: text(input.name, 'Nome do mecânico', { required: true, max: 200 }), phone: text(input.phone, 'Telefone', { max: 40 }), active: input.active !== false, commission: commissionRules(input.commission), notes: text(input.notes, 'Observações', { max: 2000 }) };
      } else if (collection === 'suppliers') {
        const email = text(input.email, 'E-mail', { max: 254 });
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail('Informe um e-mail válido.');
        value = { ...base, ...validateSupplierDetails(input, list('suppliers'), id), name: text(input.name, 'Nome do fornecedor', { required: true, max: 200 }), email: email.toLowerCase(), website: url(input.website, 'Site do fornecedor'), notes: text(input.notes, 'Observações', { max: 2000 }), active: input.active !== false };
      } else if (collection === 'supplierOffers') {
        const supplierId = text(input.supplierId, 'Fornecedor', { required: true });
        get('suppliers', supplierId);
        const inventoryId = text(input.inventoryId, 'Peça vinculada');
        const inventory = inventoryId ? get('inventory', inventoryId) : undefined;
        const checkedAt = text(input.checkedAt || now(), 'Data da cotação', { max: 40 });
        if (!Number.isFinite(Date.parse(checkedAt))) fail('Data da cotação inválida.');
        value = { ...base, supplierId, inventoryId: inventoryId || null, productName: text(input.productName || inventory?.name, 'Peça cotada', { required: true, max: 250 }), unitPrice: money(number(input.unitPrice, 'Preço do fornecedor', { max: 1e9 })), deliveryDays: number(input.deliveryDays, 'Prazo em dias', { fallback: 0, max: 365 }), stockQuantity: optionalNumber(input.stockQuantity, 'Estoque do fornecedor', { max: 1e9 }), shippingCost: money(number(input.shippingCost, 'Frete', { fallback: 0, max: 1e8 })), sourceUrl: url(input.sourceUrl, 'Origem da cotação'), checkedAt: new Date(checkedAt).toISOString(), compatibility: text(input.compatibility, 'Compatibilidade', { max: 500 }), active: input.active !== false };
      } else if (collection === 'services') {
        const commissionMode = input.commissionMode || 'inherit';
        if (!['inherit', 'percent', 'hourly', 'both'].includes(commissionMode)) fail('Modalidade de comissão do serviço inválida.');
        value = { ...base, name: text(input.name, 'Nome do serviço', { required: true, max: 200 }), price: money(number(input.price, 'Preço do serviço', { fallback: 0, max: 1e9 })), defaultHours: number(input.defaultHours, 'Horas previstas', { fallback: 0, max: 100000 }), commissionMode, commissionPercent: optionalNumber(input.commissionPercent, 'Comissão do serviço', { max: 100 }), hourlyRate: optionalNumber(input.hourlyRate, 'Comissão por hora', { max: 1e6 }), active: input.active !== false, notes: text(input.notes, 'Observações', { max: 2000 }) };
      } else if (collection === 'quotes') {
        if (old && ['approved', 'converted'].includes(old.status)) fail('Orçamentos aprovados não podem ser alterados. Crie outro orçamento para registrar uma revisão.', 409);
        const status = input.status || 'draft';
        if (!['draft', 'awaiting_approval'].includes(status)) fail('Use a ação de aprovação para autorizar o orçamento.');
        value = { ...base, ...quoteValues(input), number: old?.number || sequence('ORC'), status, approvedAt: null, orderId: null };
      } else if (collection === 'orders') {
        if (!old) fail('Crie a ordem de serviço a partir de um orçamento aprovado.');
        if (Object.keys(payload).some((key) => !['notes'].includes(key))) fail('Use a ação de mudança de etapa para atualizar a ordem de serviço.');
        if (old.status === 'completed') fail('Uma ordem concluída não pode ser alterada.', 409);
        value = { ...old, notes: text(input.notes, 'Observações', { max: 5000 }), updatedAt: now() };
      } else if (collection === 'records') {
        if (!['income', 'expense'].includes(input.type)) fail('Selecione entrada ou saída para o registro.');
        value = { ...base, date: date(input.date), description: text(input.description, 'Descrição', { required: true, max: 500 }), amount: money(number(input.amount, 'Valor', { max: 1e12 })), type: input.type, category: text(input.category, 'Categoria', { max: 150 }) };
      }
      const stockWrite = value._stockWrite; delete value._stockWrite;
      persist(collection, value);
      if (stockWrite) db.prepare('INSERT INTO stock_balances(inventory_id,branch_id,quantity) VALUES(?,?,?) ON CONFLICT(inventory_id,branch_id) DO UPDATE SET quantity=excluded.quantity').run(value.id, stockWrite.branchId, stockWrite.quantity);
      if (collection === 'inventory' && value.costKnown && (!old || old.costKnown === false || old.cost !== value.cost)) fillUnknownOrderCosts(value.id, value.cost);
      addActivity(old ? 'updated' : 'created', `${old ? 'Atualização' : 'Cadastro'}: ${value.number || value.name || value.plate || value.description || collection}`, { collection, id: value.id });
      return value;
    });
  }

  function approveQuote(id) {
    return transaction(() => {
      const quote = get('quotes', id);
      if (['approved', 'converted'].includes(quote.status)) return quote;
      if (!['draft', 'awaiting_approval'].includes(quote.status)) fail('O orçamento não pode ser aprovado nesta etapa.', 409);
      const updated = persist('quotes', { ...quote, status: 'approved', approvedAt: now(), updatedAt: now() });
      addActivity('quote_approved', `Aprovação registrada · ${quote.number}`, { quoteId: id, source: 'user' });
      return updated;
    });
  }
  function reservedQuantity(inventoryId, excludeOrderId, branchId) {
    const orders = list('orders').filter((order) => order.id !== excludeOrderId && order.status !== 'completed' && (!branchId || (order.branchId || 'main') === branchId)).reduce((total, order) => total + (order.reservations || []).filter((reservation) => reservation.inventoryId === inventoryId).reduce((sum, reservation) => sum + reservation.quantity, 0), 0);
    const external = reservationProviders.reduce((sum, provider) => sum + number(provider(inventoryId, { branchId, excludeOrderId }) || 0, 'Reserva externa', { max: 1e12 }), 0);
    return Number((orders + external).toFixed(6));
  }
  function inventoryAvailability(inventoryId, excludeOrderId, branchId) {
    const item = get('inventory', inventoryId);
    const quantity = branchId ? branchStock(inventoryId, branchId) : item.quantity;
    const reserved = reservedQuantity(inventoryId, excludeOrderId, branchId);
    return { inventoryId, quantity, reservedQuantity: reserved, availableQuantity: Math.max(0, Number((quantity - reserved).toFixed(6))) };
  }
  function orderReservations(items, branchId = 'main') {
    const requirements = new Map();
    for (const item of items) if (item.kind === 'part' && item.inventoryId) requirements.set(item.inventoryId, (requirements.get(item.inventoryId) || 0) + item.quantity);
    return [...requirements].map(([inventoryId, quantity]) => ({ inventoryId, quantity: Math.min(quantity, inventoryAvailability(inventoryId, undefined, branchId).availableQuantity) })).filter((entry) => entry.quantity > 0);
  }
  function convertQuote(id) {
    return transaction(() => {
      const quote = get('quotes', id);
      const existing = parse(db.prepare('SELECT data FROM orders WHERE quote_id=?').get(id));
      if (existing) return existing;
      if (quote.status !== 'approved') fail('Registre a aprovação do cliente antes de criar a ordem de serviço.', 409);
      const timestamp = now();
      const initial = { ...quote, branchId: quote.branchId || 'main', id: randomUUID(), number: sequence('OS'), quoteId: id, status: 'waiting', stockApplied: false, reservations: orderReservations(quote.items, quote.branchId || 'main'), createdAt: timestamp, updatedAt: timestamp, completedAt: null, integrationStatus: 'local', externalId: null, untrackedParts: quote.items.filter((item) => item.kind === 'part' && !item.inventoryId).map((item) => item.description) };
      const order = persist('orders', { ...initial, commissionSnapshot: calculateCommissionSummary({ get, getSetting }, initial), commissionStatus: 'estimated' });
      persist('quotes', { ...quote, status: 'converted', orderId: order.id, updatedAt: timestamp });
      addActivity('order_created', `${order.number} criada a partir de ${quote.number}`, { orderId: order.id, quoteId: id });
      return order;
    });
  }
  function transitionOrder(id, status) {
    if (!['waiting', 'in_progress', 'completed'].includes(status)) fail('Etapa de ordem de serviço inválida.');
    return transaction(() => {
      const order = get('orders', id);
      if (order.status === status) return order;
      if (order.status === 'completed') fail('Ordens concluídas não podem voltar a uma etapa anterior.', 409);
      if (order.status === 'in_progress' && status === 'waiting') fail('Uma ordem em execução não pode voltar para a fila.', 409);
      if (status === 'completed' && !order.stockApplied) {
        const requirements = new Map();
        for (const item of order.items) {
          if (item.kind === 'part' && item.inventoryId) requirements.set(item.inventoryId, (requirements.get(item.inventoryId) || 0) + item.quantity);
        }
        for (const [inventoryId, quantity] of requirements) {
          const item = get('inventory', inventoryId);
          const available = inventoryAvailability(inventoryId, order.id, order.branchId || 'main').availableQuantity;
          if (available + 1e-8 < quantity) fail(`Estoque insuficiente: ${item.name}. Disponível para esta OS: ${available}; necessário: ${quantity}.`, 409, { inventoryId, available, required: quantity });
        }
        for (const [inventoryId, quantity] of requirements) {
          const item = get('inventory', inventoryId);
          const remaining = Math.max(0, Number((item.quantity - quantity).toFixed(6)));
          adjustStock(inventoryId, -quantity, { branchId: order.branchId || 'main', sourceId: order.id, reason: 'Conclusão da OS', excludeOrderId: order.id });
          addActivity('stock_consumed', `${order.number} · baixa de ${quantity} ${item.unit} de ${item.name}`, { inventoryId, orderId: id, quantity, balance: remaining });
        }
      }
      let updated = persist('orders', { ...order, commissionSnapshot: order.commissionSnapshot || calculateCommissionSummary({ get, getSetting }, order), status, stockApplied: status === 'completed' ? true : order.stockApplied, reservations: status === 'completed' ? [] : order.reservations || [], commissionStatus: status === 'completed' ? 'payable' : 'estimated', completedAt: status === 'completed' ? now() : null, updatedAt: now() });
      addActivity('order_status', `${order.number} · ${status === 'completed' ? 'concluída' : status === 'in_progress' ? 'em execução' : 'na fila'}`, { orderId: id, status, untrackedParts: order.untrackedParts });
      if (status === 'completed' && getSetting('operationsConfig')?.autoPrepareInvoice && order.items.some((item) => item.kind === 'service')) {
        const invoice = prepareInvoice(id);
        updated = persist('orders', { ...updated, invoiceId: invoice.id, fiscalStatus: 'draft' });
      }
      return updated;
    });
  }
  function prepareInvoice(orderId) {
    return transaction(() => {
      const order = get('orders', orderId);
      if (order.status !== 'completed') fail('Conclua a ordem de serviço antes de preparar o rascunho fiscal.', 409);
      const customer = get('customers', order.customerId);
      const services = order.items.filter((item) => item.kind === 'service');
      if (!services.length) fail('Esta ordem não possui serviços para uma NFS-e. Peças não são incluídas neste rascunho.');
      const servicesSubtotal = money(services.reduce((sum, item) => sum + item.total, 0));
      const serviceDiscount = order.subtotal ? money(order.discount * servicesSubtotal / order.subtotal) : 0;
      const missingFields = [];
      if (!customer.document) missingFields.push('CPF/CNPJ do cliente');
      if (!getSetting('companyDocument')) missingFields.push('CNPJ da oficina');
      if (!getSetting('companyMunicipality')) missingFields.push('Município da prestação');
      if (!getSetting('companyMunicipalRegistration')) missingFields.push('Inscrição municipal da oficina');
      if (!getSetting('serviceCode')) missingFields.push('Código tributário do serviço');
      missingFields.push('Configuração do emissor fiscal e revisão tributária');
      const old = parse(db.prepare('SELECT data FROM invoices WHERE order_id=?').get(orderId));
      const invoice = persist('invoices', { id: old?.id || randomUUID(), number: old?.number || sequence('PRE'), orderId, orderNumber: order.number, customerId: customer.id, customerName: customer.name, customerDocument: customer.document, status: 'draft', services, servicesSubtotal, serviceDiscount, serviceTotal: money(servicesSubtotal - serviceDiscount), partsExcluded: money(order.items.filter((item) => item.kind === 'part').reduce((sum, item) => sum + item.total, 0)), discountPolicy: 'Desconto rateado proporcionalmente entre peças e serviços.', missingFields, fiscalDocument: false, warning: 'Rascunho de preparação. Não é nota fiscal, não foi transmitido e não possui validade fiscal.', createdAt: old?.createdAt || now(), updatedAt: now() });
      if (!old) addActivity('invoice_prepared', `${invoice.number} · rascunho fiscal preparado`, { orderId, invoiceId: invoice.id });
      return invoice;
    });
  }
  function addChat(role, content, meta = {}) {
    if (!['user', 'assistant', 'system'].includes(role)) fail('Papel da mensagem inválido.');
    return persist('chatMessages', { id: randomUUID(), role, content: text(content, 'Mensagem', { required: true, max: 50000 }), meta, createdAt: now() });
  }
  function state() {
    const customers = list('customers');
    const vehicles = list('vehicles');
    const quotes = list('quotes');
    const orders = list('orders');
    const inventory = list('inventory').map((item) => ({ ...item, imageIds: item.imageIds || [], ...inventoryAvailability(item.id), branchBalances: db.prepare('SELECT branch_id AS branchId,quantity FROM stock_balances WHERE inventory_id=? ORDER BY branch_id').all(item.id).map(balance => ({ ...balance, ...inventoryAvailability(item.id, undefined, balance.branchId) })) }));
    const invoices = list('invoices');
    const records = list('records');
    const settings = Object.fromEntries(['companyName', 'companyDocument', 'companyMunicipality', 'companyMunicipalRegistration', 'serviceCode'].map((key) => [key, getSetting(key) || '']));
    const completed = orders.filter((order) => order.status === 'completed');
    return { customers, vehicles, quotes, orders, inventory, invoices, records, activities: list('activities').slice(0, 120), settings, chatMessages: list('chatMessages').slice(0, 200).reverse(), dashboard: { activeOrders: orders.filter((order) => order.status !== 'completed').length, pendingQuotes: quotes.filter((quote) => ['draft', 'awaiting_approval'].includes(quote.status)).length, completedOrders: completed.length, completedValue: money(completed.reduce((sum, order) => sum + order.total, 0)), inventoryValue: money(inventory.reduce((sum, item) => sum + item.quantity * item.cost, 0)), lowStock: inventory.filter((item) => item.quantity <= item.minQuantity).length, customers: customers.length, cashBalance: money(records.reduce((sum, item) => sum + (item.type === 'income' ? item.amount : -item.amount), 0)) } };
  }

  return { raw: db, dataDir, list, get, save, transaction, state, approveQuote, convertQuote, transitionOrder, prepareInvoice, addActivity, getSetting, setSetting, addChat, inventoryAvailability, branchStock, adjustStock, registerBranches, validateBranch, registerReservationProvider, persistDomain: persist, close: () => db.close() };
}

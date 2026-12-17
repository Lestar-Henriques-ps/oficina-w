import { createHash, randomUUID } from 'node:crypto';
import { DomainError, calculateCommissionSummary } from './db.mjs';
import { createOrderPdf } from './order-pdf.mjs';
import {validateCommissionCriteria} from './criteria.mjs';

const now = () => new Date().toISOString();
const normalize = (value) => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim().replace(/\s+/g, ' ');
const money = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
const amount = (value) => Number(value || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const fail = (message, status = 400, details) => { throw new DomainError(message, status, details); };
const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);
const DEFAULT_CONFIG = Object.freeze({ executionMode: 'automatic', commission: { productPercent: 0, servicePercent: 0, hourlyRate: 0, serviceMode: 'percent' }, autoPrepareInvoice: false, supplierRanking: 'price', commissionCriteria: [] });

function text(value, label, { required = false, max = 500 } = {}) {
  if (value == null) value = '';
  if (typeof value !== 'string') fail(`${label} deve ser texto.`);
  const result = value.trim();
  if (required && !result) fail(`Informe ${label.toLowerCase()}.`);
  if (result.length > max) fail(`${label} deve ter até ${max} caracteres.`);
  return result;
}
function number(value, label, { min = 0, max = 1e9, fallback } = {}) {
  if ((value === '' || value == null) && fallback !== undefined) return fallback;
  if (!['number', 'string'].includes(typeof value) || value === '') fail(`${label} inválido.`);
  const result = Number(value);
  if (!Number.isFinite(result) || result < min || result > max) fail(`${label} deve estar entre ${min} e ${max}.`);
  return result;
}
function optionalNumber(value, label, options) { return value === '' || value == null ? null : number(value, label, options); }
function attachmentIds(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 5) fail('Cada item aceita até cinco imagens.');
  return [...new Set(value.map((id) => text(id, 'Imagem', { required: true, max: 100 })))];
}

export function getOperationsConfig(store) {
  const config = store.getSetting('operationsConfig') || {};
  return { ...structuredClone(DEFAULT_CONFIG), ...config, commission: { ...DEFAULT_CONFIG.commission, ...config.commission }, fiscalEmissionAvailable: false, supplierMessagingAvailable: false };
}

export function saveOperationsConfig(store, input) {
  if (!isObject(input)) fail('Configuração inválida.');
  if (input.commission !== undefined && !isObject(input.commission)) fail('Regras de comissão inválidas.');
  const prior = getOperationsConfig(store);
  const next = { ...prior, ...input, commission: { ...prior.commission, ...(input.commission || {}) } };
  if (!['confirm', 'automatic'].includes(next.executionMode)) fail('Modo de execução inválido.');
  if (!['price', 'delivery'].includes(next.supplierRanking)) fail('Critério de fornecedores inválido.');
  if (!['percent', 'hourly', 'both'].includes(next.commission.serviceMode)) fail('Modalidade de comissão inválida.');
  if (typeof next.autoPrepareInvoice !== 'boolean') fail('A preparação fiscal automática deve ser ativada ou desativada.');
  const config = {
    executionMode: next.executionMode,
    commission: {
      productPercent: number(next.commission.productPercent, 'Comissão por produto', { max: 100 }),
      servicePercent: number(next.commission.servicePercent, 'Comissão por serviço', { max: 100 }),
      hourlyRate: money(number(next.commission.hourlyRate, 'Comissão por hora', { max: 1e6 })),
      serviceMode: next.commission.serviceMode,
    },
    autoPrepareInvoice: next.autoPrepareInvoice,
    supplierRanking: next.supplierRanking,
    commissionCriteria: validateCommissionCriteria(store, next.commissionCriteria || []),
  };
  return store.transaction(() => {
    store.setSetting('operationsConfig', config);
    store.addActivity('operations_configured', 'Regras da Oficina atualizadas', { executionMode: config.executionMode, autoPrepareInvoice: config.autoPrepareInvoice });
    return getOperationsConfig(store);
  });
}

function exactMatch(store, collection, field, value, label) {
  const term = normalize(value);
  if (!term) return null;
  const matches = store.list(collection).filter((row) => normalize(row[field]) === term);
  if (matches.length > 1) fail(`Há mais de um ${label} chamado “${value}”. Informe o cadastro correto.`, 409, { candidates: matches.map(({ id, name, phone }) => ({ id, name, phone })) });
  return matches[0] || null;
}

function resolveCustomer(store, raw) {
  if (!isObject(raw)) fail('Informe o cliente do atendimento.');
  const id = text(raw.id, 'Cliente', { max: 100 });
  if (id) return { ...store.get('customers', id), isNew: false };
  const name = text(raw.name, 'Nome do cliente', { required: true, max: 200 });
  const doc = text(raw.document, 'CPF/CNPJ', { max: 25 }).replace(/[.\-/\s]/g, '');
  if (doc && !/^(\d{11}|\d{14})$/.test(doc)) fail('CPF/CNPJ deve conter 11 ou 14 dígitos.');
  const byDocument = doc ? store.list('customers').filter((row) => row.document === doc) : [];
  if (byDocument.length > 1) fail('Há mais de um cliente com esse CPF/CNPJ. Informe o cadastro correto.', 409);
  const existing = byDocument[0] || exactMatch(store, 'customers', 'name', name, 'cliente');
  if (existing) {
    if (doc && existing.document && doc !== existing.document) fail('O nome corresponde a um cliente com outro CPF/CNPJ. Informe o cadastro correto.', 409);
    return { ...existing, isNew: false };
  }
  const email = text(raw.email, 'E-mail', { max: 254 });
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail('Informe um e-mail válido para o cliente.');
  return { id: null, name, phone: text(raw.phone, 'Telefone', { max: 40 }), email, document: doc, isNew: true };
}

function resolveVehicle(store, raw, customer) {
  if (raw == null) return null;
  if (!isObject(raw)) fail('Veículo inválido.');
  const id = text(raw.id, 'Veículo', { max: 100 });
  const plate = text(raw.plate, 'Placa', { max: 12 }).toUpperCase().replace(/[\s-]/g, '');
  if (!id && !plate && !raw.model) return null;
  if (plate && !/^[A-Z0-9]{5,10}$/.test(plate)) fail('Informe uma placa válida.');
  const existing = id ? store.get('vehicles', id) : plate ? exactMatch(store, 'vehicles', 'plate', plate, 'veículo') : null;
  if (existing) {
    if (plate && existing.plate !== plate) fail('A placa e o cadastro do veículo não correspondem.', 409);
    if (customer.id !== existing.customerId) fail('O veículo informado pertence a outro cliente. Confira o cadastro antes de abrir a OS.', 409);
    return { ...existing, isNew: false };
  }
  if (!plate) fail('Informe a placa para cadastrar o veículo.');
  const year = optionalNumber(raw.year, 'Ano', { min: 1900, max: new Date().getUTCFullYear() + 2 });
  if (year !== null && !Number.isInteger(year)) fail('O ano deve ser inteiro.');
  return { id: null, plate, model: text(raw.model, 'Modelo do veículo', { required: true, max: 150 }), make: text(raw.make, 'Marca', { max: 100 }), year, km: number(raw.km, 'Quilometragem', { fallback: 0, max: 1e7 }), isNew: true };
}

function resolveMechanic(store, raw) {
  if (raw == null || (isObject(raw) && !raw.id && !raw.name)) return null;
  if (!isObject(raw)) fail('Mecânico inválido.');
  const mechanic = raw.id ? store.get('mechanics', text(raw.id, 'Mecânico', { required: true, max: 100 })) : exactMatch(store, 'mechanics', 'name', text(raw.name, 'Mecânico', { required: true, max: 200 }), 'mecânico');
  if (!mechanic) fail(`Cadastre o mecânico “${raw.name}” e suas regras de comissão antes de atribuir o serviço.`, 409);
  if (!mechanic.active) fail('O mecânico informado está inativo.', 409);
  return mechanic;
}

function resolveItems(store, rawItems) {
  if (!Array.isArray(rawItems) || !rawItems.length || rawItems.length > 200) fail('Informe entre 1 e 200 peças ou serviços.');
  return rawItems.map((raw, index) => {
    if (!isObject(raw) || !['part', 'service'].includes(raw.kind)) fail(`Tipo inválido no item ${index + 1}.`);
    const kind = raw.kind;
    const description = text(raw.description, 'Descrição', { max: 500 });
    const sku = text(raw.sku, 'Código da peça', { max: 100 }).toUpperCase();
    let inventory = null;
    let service = null;
    if (kind === 'part') {
      if (raw.serviceId) fail('Uma peça não pode ter código de serviço.');
      inventory = raw.inventoryId ? store.get('inventory', text(raw.inventoryId, 'Peça', { required: true, max: 100 })) : sku ? exactMatch(store, 'inventory', 'sku', sku, 'peça') : description ? exactMatch(store, 'inventory', 'name', description, 'peça') : null;
      if (inventory && sku && normalize(sku) !== normalize(inventory.sku)) fail('O código e a peça informados não correspondem ao mesmo cadastro.', 409);
    } else {
      if (raw.inventoryId || sku) fail('Um serviço não pode ser vinculado a uma peça do estoque.');
      service = raw.serviceId ? store.get('services', text(raw.serviceId, 'Serviço', { required: true, max: 100 })) : description ? exactMatch(store, 'services', 'name', description, 'serviço') : null;
      if (service && !service.active) fail(`O serviço “${service.name}” está inativo.`, 409);
    }
    const name = description || inventory?.name || service?.name;
    if (!name) fail(`Informe a descrição do item ${index + 1}.`);
    const quantity = number(raw.quantity, 'Quantidade', { min: 0.000001, max: 1e6 });
    const price = raw.unitPrice == null || raw.unitPrice === '' ? inventory?.salePrice ?? service?.price : raw.unitPrice;
    if (price == null) fail(`Informe o preço de venda de “${name}”.`);
    const unitPrice = money(number(price, 'Preço de venda', { max: 1e9 }));
    const costProvided = raw.unitCost !== undefined && raw.unitCost !== null && raw.unitCost !== '';
    const unitCost = kind === 'part' ? optionalNumber(costProvided ? raw.unitCost : inventory?.cost, 'Custo unitário', { max: 1e9 }) : 0;
    const hours = kind === 'service' ? number(raw.hours, 'Horas totais do serviço', { fallback: (service?.defaultHours || 0) * quantity, max: 100000 }) : 0;
    return { kind, description: name, inventoryId: inventory?.id || null, serviceId: service?.id || null, sku: inventory?.sku || sku, quantity, unitPrice, total: money(quantity * unitPrice), hours, unitCost, costKnown: kind === 'service' || costProvided || Boolean(inventory && inventory.costKnown !== false), newInventory: kind === 'part' && !inventory, attachmentIds: attachmentIds(raw.attachmentIds) };
  });
}

export const calculateOrderSummary = calculateCommissionSummary;

export function findSupplierOptions(store, raw = {}) {
  if (!isObject(raw)) fail('Consulta de fornecedores inválida.');
  let inventoryId = text(raw.inventoryId, 'Peça', { max: 100 });
  const requestedName = text(raw.productName, 'Peça procurada', { max: 500 });
  let item = inventoryId ? store.get('inventory', inventoryId) : null;
  if (!item && requestedName) {
    const term = normalize(requestedName);
    const matches = store.list('inventory').filter((entry) => normalize(entry.sku) === term || normalize(entry.name) === term);
    if (matches.length > 1) fail(`Mais de uma peça corresponde a “${requestedName}”. Informe o código/SKU ou o cadastro correto.`, 409, { candidates: matches.map(({ id, sku, name }) => ({ id, sku, name })) });
    if (matches.length === 1) { item = matches[0]; inventoryId = item.id; }
  }
  const productName = text(item?.name || requestedName, 'Peça procurada', { required: true, max: 500 });
  const productTerms = new Set([productName, requestedName, item?.sku].filter(Boolean).map(normalize));
  const quantity = number(raw.quantity, 'Quantidade', { fallback: 1, min: 0.000001, max: 1e6 });
  const query = { inventoryId: inventoryId || null, productName, quantity, vehicle: text(raw.vehicle, 'Veículo', { max: 500 }) };
  const config = getOperationsConfig(store);
  const suppliers = new Map(store.list('suppliers').filter((supplier) => supplier.active).map((supplier) => [supplier.id, supplier]));
  const candidates = store.list('supplierOffers').filter((offer) => offer.active && suppliers.has(offer.supplierId) && ((inventoryId && offer.inventoryId === inventoryId) || (!offer.inventoryId && productTerms.has(normalize(offer.productName)))) && (offer.stockQuantity == null || offer.stockQuantity >= quantity)).map((offer) => {
    const supplier = suppliers.get(offer.supplierId);
    return { ...offer, supplierName: supplier.name, supplierPhone: supplier.phone, supplierWebsite: supplier.website, totalPrice: money(offer.unitPrice * quantity + offer.shippingCost), quantity, stockConfirmed: offer.stockQuantity != null, stale: Date.now() - Date.parse(offer.checkedAt) > 7 * 24 * 60 * 60 * 1000, source: 'registered_offer', compatibilityConfirmed: false };
  });
  candidates.sort((a, b) => config.supplierRanking === 'delivery' ? a.deliveryDays - b.deliveryDays || a.totalPrice - b.totalPrice : a.totalPrice - b.totalPrice || a.deliveryDays - b.deliveryDays);
  const unique = [];
  for (const candidate of candidates) if (!unique.some((option) => option.supplierId === candidate.supplierId)) unique.push(candidate);
  const options = unique.slice(0, 3);
  const warnings = [];
  if (options.length < 3) warnings.push(`Há ${options.length} fornecedor(es) com cotação cadastrada para esta peça. Cadastre mais cotações para comparar três opções.`);
  if (options.some((option) => option.stale)) warnings.push('Há cotações com mais de sete dias; confirme preço e prazo com o fornecedor.');
  if (options.some((option) => !option.stockConfirmed)) warnings.push('Confirme a disponibilidade das opções sem quantidade em estoque informada.');
  if (options.length) warnings.push('Confirme a aplicação e o código da peça para o veículo antes de comprar.');
  return { query, options, totalCandidates: unique.length, source: 'registered_offers', ranking: config.supplierRanking, warnings };
}

function stockForItems(store, items, vehicle, orderId, branchId = 'main') {
  const groups = new Map();
  for (const item of items.filter((line) => line.kind === 'part')) {
    const key = item.inventoryId || normalize(item.sku || item.description);
    const group = groups.get(key) || { inventoryId: item.inventoryId, sku: item.sku, description: item.description, required: 0, itemIds: [] };
    group.required = Number((group.required + item.quantity).toFixed(6));
    if (item.id) group.itemIds.push(item.id);
    groups.set(key, group);
  }
  return [...groups.values()].map((item) => {
    const available = item.inventoryId ? store.inventoryAvailability(item.inventoryId, orderId, branchId) : { quantity: 0, reservedQuantity: 0, availableQuantity: 0 };
    const shortage = Math.max(0, Number((item.required - available.availableQuantity).toFixed(6)));
    return { ...item, ...available, shortage, status: shortage ? 'shortage' : 'available', supplierOptions: shortage ? findSupplierOptions(store, { inventoryId: item.inventoryId, productName: item.description, quantity: shortage, vehicle }) : null };
  });
}

export function previewIntake(store, payload) {
  if (!isObject(payload)) fail('Atendimento inválido.');
  const branchId = store.validateBranch(payload.branchId);
  const customer = resolveCustomer(store, payload.customer || (payload.customerId ? { id: payload.customerId } : null));
  const vehicle = resolveVehicle(store, payload.vehicle || (payload.vehicleId ? { id: payload.vehicleId } : null), customer);
  const mechanic = resolveMechanic(store, payload.mechanic || (payload.mechanicId ? { id: payload.mechanicId } : null));
  const items = resolveItems(store, payload.items);
  const subtotal = money(items.reduce((sum, item) => sum + item.total, 0));
  if (!Number.isSafeInteger(Math.round(subtotal * 100))) fail('O valor da OS excede o limite suportado.');
  const discount = money(number(payload.discount, 'Desconto', { fallback: 0, max: subtotal }));
  const total = money(subtotal - discount);
  const notes = text(payload.notes, 'Observações', { max: 5000 });
  const summary = calculateOrderSummary(store, { mechanic, items, subtotal, discount, total, branchId });
  const stock = stockForItems(store, items, vehicle ? [vehicle.make, vehicle.model, vehicle.plate].filter(Boolean).join(' ') : '', undefined, branchId);
  const shortages = stock.filter((item) => item.shortage > 0);
  const warnings = [...summary.warnings];
  if (shortages.length) warnings.push('Há peças faltantes. A OS pode ser aberta, mas só poderá ser concluída após registrar a entrada das peças no estoque.');
  if (items.some((item) => item.newInventory)) warnings.push('As peças ainda não cadastradas serão criadas no estoque com saldo zero.');
  if (!vehicle) warnings.push('Veículo não informado para este atendimento.');
  return { branchId, customer, vehicle, mechanic, items, subtotal, discount, total, notes, summary, stock, shortages, warnings: [...new Set(warnings)], input: { branchId, customer: customer.id ? { id: customer.id } : { name: customer.name, phone: customer.phone, email: customer.email, document: customer.document }, vehicle: vehicle ? vehicle.id ? { id: vehicle.id } : { plate: vehicle.plate, make: vehicle.make, model: vehicle.model, year: vehicle.year, km: vehicle.km } : null, mechanic: mechanic ? { id: mechanic.id } : null, items, discount, notes } };
}

function requestRecord(store, kind, key, payload, fn) {
  const requestId = text(key, 'Identificador da solicitação', { required: true, max: 200 });
  const fingerprint = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const old = store.raw.prepare('SELECT kind,fingerprint,result FROM operation_requests WHERE id=?').get(requestId);
  if (old) {
    if (old.kind !== kind || old.fingerprint !== fingerprint) fail('A identificação desta solicitação já foi usada com outro conteúdo.', 409);
    return JSON.parse(old.result);
  }
  const result = fn();
  store.raw.prepare('INSERT INTO operation_requests(id,kind,fingerprint,result,created_at) VALUES(?,?,?,?,?)').run(requestId, kind, fingerprint, JSON.stringify(result), now());
  return result;
}

export function createIntake(store, payload, { idempotencyKey } = {}) {
  return store.transaction(() => requestRecord(store, 'intake', idempotencyKey || payload?.requestId || randomUUID(), payload, () => {
    const preview = previewIntake(store, payload);
    const customer = preview.customer.isNew ? store.save('customers', { ...preview.customer, source: 'assistant_intake' }) : store.get('customers', preview.customer.id);
    const vehicle = preview.vehicle?.isNew ? store.save('vehicles', { ...preview.vehicle, customerId: customer.id, source: 'assistant_intake' }) : preview.vehicle;
    const newParts = new Map();
    const createdInventory = [];
    const items = preview.items.map((item) => {
      if (!item.newInventory) return item;
      const key = normalize(item.sku || item.description);
      let inventory = newParts.get(key);
      if (!inventory) {
        inventory = store.save('inventory', { name: item.description, sku: item.sku || `PECA-${randomUUID().slice(0, 8).toUpperCase()}`, quantity: 0, salePrice: item.unitPrice, cost: item.unitCost || 0, costKnown: item.costKnown, imageIds: item.attachmentIds, source: 'assistant_intake' });
        newParts.set(key, inventory);
        createdInventory.push(inventory.id);
      }
      return { ...item, inventoryId: inventory.id, sku: inventory.sku, newInventory: false };
    });
    const quote = store.save('quotes', { branchId: preview.branchId, customerId: customer.id, vehicleId: vehicle?.id || null, mechanicId: preview.mechanic?.id || null, items, discount: preview.discount, notes: preview.notes, source: 'service_intake' });
    store.approveQuote(quote.id);
    const initial = store.convertQuote(quote.id);
    const summary = calculateOrderSummary(store, initial);
    const order = store.persistDomain('orders', { ...initial, intakeSource: 'operator_instruction', commissionSnapshot: summary, commissionStatus: 'estimated' });
    store.addActivity('service_intake', `${order.number} · atendimento organizado`, { orderId: order.id, mechanicId: order.mechanicId, total: order.total, totalCommission: summary.totalCommission, createdCustomer: preview.customer.isNew, createdVehicle: Boolean(preview.vehicle?.isNew), createdInventory });
    const stock = stockForItems(store, order.items, [order.vehicleLabel, order.plate].filter(Boolean).join(' '), order.id, order.branchId || 'main');
    return { order, summary, stock, shortages: stock.filter((item) => item.shortage > 0), warnings: preview.warnings, pdfUrl: `/api/orders/${order.id}/pdf`, createdCustomer: preview.customer.isNew, createdVehicle: Boolean(preview.vehicle?.isNew), createdInventory };
  }));
}

export function orderSummary(store, orderId) {
  const order = store.get('orders', orderId);
  const summary = order.commissionSnapshot || calculateOrderSummary(store, order);
  const stock = order.status === 'completed' ? order.items.filter((item) => item.kind === 'part').map((item) => ({ inventoryId: item.inventoryId, description: item.description, required: item.quantity, shortage: 0, status: 'consumed', supplierOptions: null })) : stockForItems(store, order.items, [order.vehicleLabel, order.plate].filter(Boolean).join(' '), order.id, order.branchId || 'main');
  return { order, summary: { ...summary, commissionStatus: order.status === 'completed' ? 'payable' : 'estimated' }, stock, shortages: stock.filter((item) => item.shortage > 0), pdfUrl: `/api/orders/${order.id}/pdf` };
}

export function assignMechanic(store, orderId, mechanicInput) {
  return store.transaction(() => {
    const order = store.get('orders', orderId);
    if (order.status === 'completed') fail('Uma ordem concluída mantém o comissionamento registrado.', 409);
    const mechanic = resolveMechanic(store, mechanicInput);
    const updated = { ...order, mechanicId: mechanic?.id || null, mechanicName: mechanic?.name || '', updatedAt: now() };
    const summary = calculateOrderSummary(store, updated);
    store.persistDomain('orders', { ...updated, commissionSnapshot: summary });
    store.addActivity('mechanic_assigned', `${order.number} · ${mechanic?.name || 'sem mecânico'}`, { orderId, mechanicId: mechanic?.id || null, totalCommission: summary.totalCommission });
    return orderSummary(store, orderId);
  });
}

export function receiveStock(store, payload) {
  if (!isObject(payload)) fail('Entrada de estoque inválida.');
  return store.transaction(() => requestRecord(store, 'stock_receipt', payload.requestId || randomUUID(), payload, () => {
    const item = store.get('inventory', text(payload.inventoryId, 'Peça', { required: true, max: 100 }));
    const quantity = number(payload.quantity, 'Quantidade recebida', { min: 0.000001, max: 1e9 });
    const supplier = payload.supplierId ? store.get('suppliers', text(payload.supplierId, 'Fornecedor', { max: 100 })) : null;
    const cost = optionalNumber(payload.unitCost, 'Custo unitário', { max: 1e9 });
    const branchId = store.validateBranch(payload.branchId);
    store.adjustStock(item.id, quantity, { branchId, reason: 'Recebimento de peças', sourceId: payload.requestId || '' });
    const updated = store.save('inventory', { ...(cost !== null ? { cost, costKnown: true } : {}), ...(supplier ? { supplierId: supplier.id, supplier: supplier.name } : {}) }, item.id);
    store.addActivity('stock_received', `Entrada de ${quantity} ${item.unit} de ${item.name}`, { inventoryId: item.id, quantity, unitCost: cost, supplierId: supplier?.id || null, balance: updated.quantity });
    return { item: updated, received: quantity, branchId, availability: store.inventoryAvailability(item.id, undefined, branchId) };
  }));
}

export function prepareSupplierRequest(store, payload) {
  if (!isObject(payload)) fail('Solicitação de compra inválida.');
  return store.transaction(() => requestRecord(store, 'supplier_request', payload.requestId || randomUUID(), payload, () => {
    const supplier = store.get('suppliers', text(payload.supplierId, 'Fornecedor', { required: true, max: 100 }));
    if (!supplier.active) fail('O fornecedor está inativo.', 409);
    const order = payload.orderId ? store.get('orders', text(payload.orderId, 'Ordem de serviço', { max: 100 })) : null;
    const item = payload.inventoryId ? store.get('inventory', text(payload.inventoryId, 'Peça', { max: 100 })) : null;
    const productName = text(payload.productName || item?.name, 'Peça solicitada', { required: true, max: 500 });
    const quantity = number(payload.quantity, 'Quantidade', { min: 0.000001, max: 1e6, fallback: 1 });
    const notes = text(payload.notes, 'Detalhes da solicitação', { max: 2000 });
    const company = store.getSetting('companyName') || 'Minha oficina';
    const content = [`Olá, ${supplier.name}. Aqui é da ${company}.`, `Precisamos de ${quantity} ${item?.unit || 'un'} de ${productName}${item?.sku ? ` (código interno: ${item.sku})` : ''}.`, order ? `Aplicação: ${[order.vehicleLabel, order.plate].filter(Boolean).join(' · ') || 'confirmar aplicação'}. Referência: ${order.number}.` : '', 'Por favor, confirme código/aplicação da peça, disponibilidade, valor total com frete e prazo de entrega.', notes].filter(Boolean).join('\n');
    const digits = supplier.phone.replace(/\D/g, '');
    const phone = [10, 11].includes(digits.length) ? `55${digits}` : digits;
    const whatsappUrl = /^\d{12,15}$/.test(phone) ? `https://wa.me/${phone}?text=${encodeURIComponent(content)}` : null;
    const request = { id: randomUUID(), supplierId: supplier.id, supplierName: supplier.name, orderId: order?.id || null, orderNumber: order?.number || null, inventoryId: item?.id || null, productName, quantity, content, whatsappUrl, status: 'draft', sent: false, createdAt: now(), warning: 'Mensagem preparada. O WhatsApp abrirá para revisão e envio pelo usuário; nenhum pedido foi enviado automaticamente.' };
    store.persistDomain('contactRequests', request);
    store.addActivity('supplier_request_prepared', `Solicitação preparada · ${supplier.name}`, { requestId: request.id, orderId: order?.id || null, productName, quantity, sent: false });
    return request;
  }));
}

export function operationsState(store) {
  const rows = store.list('orders').map((order) => ({ order, summary: order.commissionSnapshot || calculateOrderSummary(store, order) }));
  const sum = (filter) => money(rows.filter(filter).reduce((total, row) => total + row.summary.totalCommission, 0));
  const mechanics = store.list('mechanics');
  return {
    mechanics, suppliers: store.list('suppliers'), supplierOffers: store.list('supplierOffers'), services: store.list('services'), contactRequests: store.list('contactRequests').slice(0, 100), operationsSettings: getOperationsConfig(store),
    commissions: { total: sum(() => true), pending: sum(({ order }) => order.status !== 'completed'), completed: sum(({ order }) => order.status === 'completed'), mechanics: mechanics.map((mechanic) => ({ id: mechanic.id, name: mechanic.name, orders: rows.filter(({ order }) => order.mechanicId === mechanic.id).length, pending: sum(({ order }) => order.mechanicId === mechanic.id && order.status !== 'completed'), payable: sum(({ order }) => order.mechanicId === mechanic.id && order.status === 'completed') })), note: 'Comissões estimadas nas ordens abertas e a pagar nas concluídas. Pagamentos não são enviados automaticamente.' },
  };
}

export function registerOperationsRoutes(app, store, _dataDir) {
  const collections = new Set(['mechanics', 'suppliers', 'supplierOffers', 'services']);
  app.get('/api/operations/settings', (_req, res) => res.json(getOperationsConfig(store)));
  app.patch('/api/operations/settings', (req, res) => res.json(saveOperationsConfig(store, req.body)));
  app.post('/api/operations/intake/preview', (req, res) => res.json(previewIntake(store, req.body)));
  app.post('/api/operations/intake', (req, res) => res.status(201).json(createIntake(store, req.body, { idempotencyKey: req.get('Idempotency-Key') })));
  app.post('/api/operations/suppliers/search', (req, res) => res.json(findSupplierOptions(store, req.body)));
  app.post('/api/operations/supplier-request', (req, res) => res.status(201).json(prepareSupplierRequest(store, req.body)));
  app.post('/api/operations/stock/receive', (req, res) => res.json(receiveStock(store, req.body)));
  app.get('/api/orders/:id/summary', (req, res) => res.json(orderSummary(store, req.params.id)));
  app.post('/api/orders/:id/mechanic', (req, res) => res.json(assignMechanic(store, req.params.id, req.body)));
  app.get('/api/orders/:id/pdf', async (req, res) => {
    const result = orderSummary(store, req.params.id);
    const customer = store.get('customers', result.order.customerId);
    const company = { name: store.getSetting('companyName') || 'Minha oficina', document: store.getSetting('companyDocument') || '', municipality: store.getSetting('companyMunicipality') || '' };
    const buffer = await createOrderPdf({ ...result, customer, company, internal: req.query.internal === '1' });
    res.setHeader('Content-Disposition', `attachment; filename="${result.order.number}${req.query.internal === '1' ? '-interno' : ''}.pdf"`);
    res.setHeader('Cache-Control', 'no-store');
    res.type('application/pdf').send(buffer);
  });
  app.get('/api/contactRequests', (_req, res) => res.json(store.list('contactRequests')));
  app.get('/api/:collection', (req, res, next) => collections.has(req.params.collection) ? res.json(store.list(req.params.collection)) : next());
  app.get('/api/:collection/:id', (req, res, next) => collections.has(req.params.collection) ? res.json(store.get(req.params.collection, req.params.id)) : next());
  app.post('/api/:collection', (req, res, next) => collections.has(req.params.collection) ? res.status(201).json(store.save(req.params.collection, req.body)) : next());
  app.patch('/api/:collection/:id', (req, res, next) => collections.has(req.params.collection) ? res.json(store.save(req.params.collection, req.body, req.params.id)) : next());
  return { state: () => operationsState(store) };
}

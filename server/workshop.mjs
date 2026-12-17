import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import multer from 'multer';
import { PDFDocument, registerStdFonts } from 'pdfkit';
import Helvetica from 'pdfkit/standard-fonts/Helvetica';
import HelveticaBold from 'pdfkit/standard-fonts/HelveticaBold';
import { DomainError } from './db.mjs';
import { inspectImage } from './attachments.mjs';
import { createOrderPdf } from './order-pdf.mjs';

registerStdFonts(Helvetica, HelveticaBold);
const fail = (message, status = 400, details) => { throw new DomainError(message, status, details); };
const obj = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const money = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
const hash = (value) => createHash('sha256').update(value).digest('hex');
const stable = (value) => JSON.stringify(value, (_key, item) => obj(item) ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item);
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const KINDS = new Set(['settings', 'orderOperations', 'checklistTemplates', 'checklists', 'files', 'timeEntries', 'laborRates', 'serviceTimes', 'similarGroups', 'labelTemplates', 'customFields', 'customValues', 'signatures', 'storeProducts', 'storeOrders']);
const ENTITY_TYPES = new Set(['customers', 'vehicles', 'inventory', 'orders']);
const FIELD_TYPES = new Set(['text', 'number', 'date', 'boolean', 'select']);
export const WORKSHOP_STAGES = Object.freeze([{ id: 'arrival', name: 'Recepção' }, { id: 'diagnosis', name: 'Diagnóstico' }, { id: 'parts', name: 'Aguardando peças' }, { id: 'repair', name: 'Em serviço' }, { id: 'quality', name: 'Conferência' }, { id: 'ready', name: 'Pronto para entrega' }, { id: 'closed', name: 'Encerrado' }]);
const CONSENT = 'Li a ordem de serviço apresentada e concordo com os itens, valores e condições descritos.';
function text(value, label, max = 500, required = false) {
  if (value == null) value = '';
  if (typeof value !== 'string' || value.length > max) fail(`${label} deve ser texto de até ${max} caracteres.`);
  const result = value.trim(); if (required && !result) fail(`Informe ${label.toLowerCase()}.`); return result;
}
function number(value, label, min = 0, max = 1e9, fallback) {
  if ((value == null || value === '') && fallback !== undefined) return fallback;
  if (!['string', 'number'].includes(typeof value) || value === '') fail(`${label} inválido.`);
  const result = Number(value); if (!Number.isFinite(result) || result < min || result > max) fail(`${label} deve estar entre ${min} e ${max}.`); return result;
}
function ids(value, label, max = 30) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > max) fail(`${label} aceita até ${max} registros.`);
  return [...new Set(value.map((id) => text(id, label, 100, true)))];
}
function iso(value, label, optional = true) {
  if (optional && (value == null || value === '')) return null;
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) fail(`${label} inválida.`);
  return new Date(value).toISOString();
}
function bool(value, fallback = false) { return value === undefined ? fallback : value === true; }
const currency = (value) => Number(value || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

export function inspectWorkshopFile(buffer, originalName, { cloud = false } = {}) {
  const maxBytes = (cloud ? 3 : 20) * 1024 * 1024;
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > maxBytes) fail(`O arquivo deve ter até ${cloud ? 3 : 20} MB.`, 413);
  const extension = String(originalName).split('.').at(-1)?.toLowerCase();
  if (['jpg', 'jpeg', 'png', 'webp'].includes(extension)) return inspectImage(buffer);
  if (extension === 'pdf') {
    if (!/^%PDF-[12]\.\d/.test(buffer.toString('ascii', 0, 8)) || !buffer.subarray(-2048).includes(Buffer.from('%%EOF'))) fail('O PDF está incompleto ou tem conteúdo inválido.');
    if (/\/(?:JavaScript|JS|Launch|EmbeddedFile|OpenAction)\b/.test(buffer.toString('latin1'))) fail('Use um PDF sem scripts, ações automáticas ou arquivos incorporados.');
    return { mimeType: 'application/pdf', extension: 'pdf' };
  }
  if (extension === 'mp4') {
    let offset = 0; const boxes = new Set();
    while (offset + 8 <= buffer.length) {
      let size = buffer.readUInt32BE(offset); const kind = buffer.toString('ascii', offset + 4, offset + 8);
      if (size === 1) { if (offset + 16 > buffer.length) fail('Vídeo MP4 incompleto.'); const large = buffer.readBigUInt64BE(offset + 8); if (large > BigInt(buffer.length)) fail('Vídeo MP4 inválido.'); size = Number(large); }
      if (size === 0) size = buffer.length - offset;
      if (size < 8 || size > buffer.length - offset) fail('Vídeo MP4 incompleto.');
      boxes.add(kind); offset += size;
    }
    if (offset !== buffer.length || buffer.toString('ascii', 4, 8) !== 'ftyp' || !boxes.has('moov') || !boxes.has('mdat')) fail('Use um vídeo MP4 completo.');
    return { mimeType: 'video/mp4', extension: 'mp4' };
  }
  if (extension === 'webm' && buffer.length > 24 && buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) && buffer.subarray(0, 4096).includes(Buffer.from('webm'))) return { mimeType: 'video/webm', extension: 'webm' };
  fail('Envie JPG, PNG, WebP, PDF, MP4 ou WebM. HTML, SVG e executáveis não são aceitos.');
}

export function createWorkshopService(store, dataDir, { cloud = false, clock = () => new Date(), onStoreFulfillment } = {}) {
  const now = () => new Date(clock()).toISOString();
  const time = () => new Date(clock()).getTime();
  const directory = join(dataDir, 'attachments');
  store.raw.exec(`CREATE TABLE IF NOT EXISTS ws_records(kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(kind,id));
    CREATE TABLE IF NOT EXISTS ws_requests(id TEXT PRIMARY KEY,kind TEXT NOT NULL,fingerprint TEXT NOT NULL,result TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS ws_one_running_timer ON ws_records(json_extract(data,'$.mechanicId')) WHERE kind='timeEntries' AND json_extract(data,'$.status')='running';`);
  const list = (kind) => { if (!KINDS.has(kind)) fail('Cadastro indisponível.', 404); return store.raw.prepare('SELECT data FROM ws_records WHERE kind=? ORDER BY created_at DESC,id').all(kind).map((row) => JSON.parse(row.data)); };
  const find = (kind, id) => { const row = store.raw.prepare('SELECT data FROM ws_records WHERE kind=? AND id=?').get(kind, String(id)); return row ? JSON.parse(row.data) : null; };
  const get = (kind, id) => { const value = find(kind, id); if (!value) fail('Registro não encontrado.', 404); return value; };
  const put = (kind, value) => {
    if (!KINDS.has(kind) || !value.id) fail('Cadastro inválido.');
    const old = find(kind, value.id); const updated = { ...value, createdAt: old?.createdAt || value.createdAt || now(), updatedAt: now() };
    store.raw.prepare('INSERT INTO ws_records(kind,id,data,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at').run(kind, updated.id, JSON.stringify(updated), updated.createdAt, updated.updatedAt); return updated;
  };
  const defaults = { id: 'workshop', bays: [], requireSignatureOnCompletion: false, defaultHourlyCost: 0, dailyCapacityHours: 8, storefront: { enabled: false, title: 'Peças da oficina', description: '', pickupInstructions: 'Retirada a combinar na oficina.', reservationHours: 24 } };
  const settings = () => { const saved = find('settings', 'workshop') || {}; return { ...defaults, ...saved, storefront: { ...defaults.storefront, ...saved.storefront } }; };
  const order = (id, writable = false) => { const value = store.get('orders', text(id, 'OS', 100, true)); if (writable && value.status === 'completed') fail('A OS concluída mantém os registros operacionais encerrados.', 409); return value; };
  const audit = (title, detail) => store.addActivity('workshop', title, detail);
  function idempotent(kind, requestId, payload, operation) {
    const key = text(requestId, 'Identificador da solicitação', 120, true);
    if (!/^[a-zA-Z0-9:_-]{8,120}$/.test(key)) fail('Identificador de solicitação inválido.');
    const fingerprint = hash(stable(payload)); const old = store.raw.prepare('SELECT kind,fingerprint,result FROM ws_requests WHERE id=?').get(key);
    if (old) { if (old.kind !== kind || old.fingerprint !== fingerprint) fail('Esta solicitação já foi usada com outro conteúdo.', 409); return JSON.parse(old.result); }
    const result = operation(); store.raw.prepare('INSERT INTO ws_requests(id,kind,fingerprint,result,created_at) VALUES(?,?,?,?,?)').run(key, kind, fingerprint, JSON.stringify(result), now()); return result;
  }
  const publicFile = ({ filename, ...value }) => ({ ...value, url: `/api/workshop/files/${value.id}/content` });
  const signaturePublic = ({ snapshot, strokes, pdfFilename, ...value }) => ({ ...value, documentUrl: `/api/workshop/signatures/${value.id}/document`, certificateUrl: `/api/workshop/signatures/${value.id}/certificate` });
  function activeStoreOrders() { return list('storeOrders').filter((entry) => entry.status === 'reserved' && Date.parse(entry.expiresAt) > time()); }
  function retailReserved(inventoryId, { branchId } = {}) { return activeStoreOrders().filter((entry) => !branchId || (entry.branchId || 'main') === branchId).reduce((sum, entry) => sum + entry.items.filter((item) => item.inventoryId === inventoryId).reduce((qty, item) => qty + item.quantity, 0), 0); }
  if (typeof store.registerReservationProvider === 'function') store.registerReservationProvider(retailReserved);
  function saveSettings(payload) {
    if (!obj(payload)) fail('Configurações inválidas.');
    return store.transaction(() => {
      const current = settings(); const next = { ...current, ...payload, storefront: { ...current.storefront, ...payload.storefront } };
      if (!Array.isArray(next.bays) || next.bays.length > 100) fail('Cadastre até cem boxes.');
      const bays = next.bays.map((bay) => ({ id: text(bay.id || randomUUID(), 'Identificador do box', 100, true), name: text(bay.name, 'Nome do box', 100, true), active: bay.active !== false }));
      if (new Set(bays.map((bay) => bay.id)).size !== bays.length) fail('Há boxes com o mesmo identificador.');
      for (const operation of list('orderOperations')) if (operation.bayId && order(operation.orderId).status !== 'completed' && !bays.some((bay) => bay.id === operation.bayId && bay.active)) fail('Libere as OS do box antes de desativá-lo.', 409);
      const result = put('settings', { id: 'workshop', bays, requireSignatureOnCompletion: bool(next.requireSignatureOnCompletion), defaultHourlyCost: money(number(next.defaultHourlyCost, 'Custo por hora', 0, 1e6, 0)), dailyCapacityHours: number(next.dailyCapacityHours, 'Capacidade diária', 0.1, 24, 8), storefront: { enabled: bool(next.storefront.enabled), title: text(next.storefront.title, 'Título da loja', 150, true), description: text(next.storefront.description, 'Descrição da loja', 2000), pickupInstructions: text(next.storefront.pickupInstructions, 'Retirada', 1000), reservationHours: number(next.storefront.reservationHours, 'Prazo da reserva', 0.25, 168, 24) } });
      audit('Configurações da operação atualizadas', { bays: bays.length, storefrontEnabled: result.storefront.enabled }); return result;
    });
  }
  function saveFloor(orderId, payload) {
    return store.transaction(() => {
      const currentOrder = order(orderId); const existing = find('orderOperations', orderId) || {}; const next = { ...existing, ...payload };
      const stage = next.stage || (currentOrder.status === 'completed' ? 'closed' : 'arrival');
      if (!WORKSHOP_STAGES.some((row) => row.id === stage)) fail('Etapa operacional inválida.');
      if (currentOrder.status === 'completed' && stage !== 'closed') fail('A etapa de uma OS concluída deve permanecer encerrada.', 409);
      if (currentOrder.status !== 'completed' && stage === 'closed') fail('Conclua a OS para encerrar a etapa operacional.', 409);
      const priority = next.priority || 'normal'; if (!['low', 'normal', 'high', 'urgent'].includes(priority)) fail('Prioridade inválida.');
      const bayId = text(next.bayId, 'Box', 100) || null;
      if (bayId && !settings().bays.some((bay) => bay.id === bayId && bay.active)) fail('Selecione um box ativo.');
      if (bayId && currentOrder.status !== 'completed' && list('orderOperations').some((entry) => entry.orderId !== orderId && entry.bayId === bayId && order(entry.orderId).status !== 'completed')) fail('Este box já está ocupado por outra OS.', 409);
      const value = put('orderOperations', { id: orderId, orderId, bayId, priority, stage, dueAt: iso(next.dueAt, 'Prazo'), notes: text(next.notes, 'Observações da pista', 2000) });
      audit(`${currentOrder.number} · pista atualizada`, { orderId, stage, bayId, priority }); return value;
    });
  }
  function saveChecklistTemplate(payload, id) {
    return store.transaction(() => {
      const old = id ? get('checklistTemplates', id) : {}; const next = { ...old, ...payload };
      if (!Array.isArray(next.items) || !next.items.length || next.items.length > 100) fail('Inclua entre um e cem itens no checklist.');
      const items = next.items.map((item) => { const type = item.type || 'condition'; if (!['condition', 'text', 'number', 'checkbox', 'photo'].includes(type)) fail('Tipo de item inválido.'); return { id: text(item.id || randomUUID(), 'Item', 100, true), label: text(item.label, 'Descrição do item', 300, true), type, required: bool(item.required, true), blocksCompletion: bool(item.blocksCompletion), instructions: text(item.instructions, 'Instruções', 500) }; });
      if (new Set(items.map((item) => item.id)).size !== items.length) fail('Há itens repetidos no modelo.');
      const value = put('checklistTemplates', { id: id || randomUUID(), name: text(next.name, 'Nome do checklist', 150, true), active: next.active !== false, requiredForCompletion: bool(next.requiredForCompletion), autoApply: bool(next.autoApply), items });
      audit('Modelo de checklist salvo', { templateId: value.id, name: value.name }); return value;
    });
  }
  function startChecklist(orderId, templateId) {
    return store.transaction(() => {
      order(orderId, true); const template = get('checklistTemplates', templateId); if (!template.active) fail('O modelo de checklist está inativo.');
      const existing = list('checklists').find((entry) => entry.orderId === orderId && entry.templateId === templateId); if (existing) return existing;
      const run = put('checklists', { id: randomUUID(), orderId, templateId, name: template.name, items: structuredClone(template.items), requiredForCompletion: template.requiredForCompletion, answers: {}, notes: '', status: 'pending', completedAt: null });
      audit('Checklist iniciado', { orderId, checklistId: run.id }); return run;
    });
  }
  function validateEvidence(orderId, values, imagesOnly = false) {
    const result = ids(values, 'Evidências', 10);
    for (const id of result) { const file = get('files', id); if (file.orderId !== orderId || file.archived || (imagesOnly && !file.mimeType.startsWith('image/'))) fail('A evidência deve ser um arquivo da própria OS.'); }
    return result;
  }
  function saveChecklist(id, payload) {
    return store.transaction(() => {
      const existing = get('checklists', id); order(existing.orderId, true); if (existing.status === 'completed') fail('O checklist concluído mantém seu registro original.', 409);
      if (!obj(payload.answers || {})) fail('Respostas inválidas.');
      const answers = { ...existing.answers };
      for (const [itemId, raw] of Object.entries(payload.answers || {})) {
        const item = existing.items.find((entry) => entry.id === itemId); if (!item || !obj(raw)) fail('Item de checklist inválido.');
        let value = raw.value;
        if (item.type === 'condition') { if (value !== '' && value != null && !['pass', 'fail', 'na'].includes(value)) fail('Resultado do checklist inválido.'); value ||= null; }
        if (item.type === 'text') value = text(value, item.label, 2000);
        if (item.type === 'number') value = value === '' || value == null ? null : number(value, item.label, -1e9, 1e9);
        if (item.type === 'checkbox') { if (typeof value !== 'boolean' && value != null) fail('Marcação inválida.'); value = value === true; }
        const evidenceIds = validateEvidence(existing.orderId, raw.evidenceIds || [], item.type === 'photo');
        if (item.type === 'photo') value = evidenceIds.length ? 'attached' : null;
        answers[itemId] = { value, notes: text(raw.notes, 'Observação da resposta', 1000), evidenceIds, answeredAt: now() };
      }
      if (payload.complete) for (const item of existing.items) {
        const answer = answers[item.id]; const empty = !answer || answer.value == null || answer.value === '' || (item.type === 'checkbox' && !answer.value) || (item.type === 'photo' && !answer.evidenceIds?.length);
        if (item.required && empty) fail(`Preencha o item obrigatório: ${item.label}.`);
        if (item.blocksCompletion && answer?.value === 'fail') fail(`Resolva a pendência antes de concluir: ${item.label}.`, 409);
      }
      const result = put('checklists', { ...existing, answers, notes: text(payload.notes ?? existing.notes, 'Observações', 2000), status: payload.complete ? 'completed' : 'in_progress', completedAt: payload.complete ? now() : null });
      audit(payload.complete ? 'Checklist concluído' : 'Checklist atualizado', { orderId: existing.orderId, checklistId: id }); return result;
    });
  }
  const elapsed = (entry) => entry.elapsedSeconds + (entry.status === 'running' ? Math.max(0, (time() - Date.parse(entry.runningSince)) / 1000) : 0);
  function timer(payload) {
    return store.transaction(() => idempotent('timer', payload.requestId || randomUUID(), payload, () => {
      const action = payload.action; if (!['start', 'pause', 'resume', 'finish'].includes(action)) fail('Ação de apontamento inválida.');
      let entry = payload.id ? get('timeEntries', payload.id) : null;
      if (!entry) {
        if (action !== 'start') fail('Selecione um apontamento existente.');
        const currentOrder = order(payload.orderId, true); const mechanic = store.get('mechanics', text(payload.mechanicId, 'Mecânico', 100, true)); if (!mechanic.active) fail('O mecânico está inativo.');
        entry = { id: randomUUID(), orderId: currentOrder.id, mechanicId: mechanic.id, mechanicName: mechanic.name, orderNumber: currentOrder.number, elapsedSeconds: 0, runningSince: null, startedAt: now(), status: 'paused', notes: text(payload.notes, 'Descrição do trabalho', 1000), events: [] };
      }
      if (entry.status === 'finished') fail('O apontamento já foi finalizado.', 409);
      if (['start', 'resume'].includes(action)) {
        order(entry.orderId, true);
        if (entry.status === 'running') return { ...entry, currentSeconds: elapsed(entry) };
        if (list('timeEntries').some((row) => row.id !== entry.id && row.mechanicId === entry.mechanicId && row.status === 'running')) fail('Este mecânico já tem um apontamento em andamento. Pause-o antes de iniciar outro.', 409);
        entry = { ...entry, status: 'running', runningSince: now() };
      } else {
        if (action === 'pause' && entry.status !== 'running') fail('O apontamento não está em andamento.', 409);
        entry = { ...entry, elapsedSeconds: elapsed(entry), status: action === 'finish' ? 'finished' : 'paused', runningSince: null, endedAt: action === 'finish' ? now() : null };
      }
      entry.events = [...entry.events, { action, at: now() }].slice(-200);
      const saved = put('timeEntries', entry); audit(`Apontamento: ${action}`, { entryId: entry.id, orderId: entry.orderId, mechanicId: entry.mechanicId }); return { ...saved, currentSeconds: elapsed(saved) };
    }));
  }
  function saveLaborRate(payload) {
    const mechanic = store.get('mechanics', text(payload.mechanicId, 'Mecânico', 100, true));
    return store.transaction(() => { const result = put('laborRates', { id: mechanic.id, mechanicId: mechanic.id, hourlyCost: money(number(payload.hourlyCost, 'Custo por hora', 0, 1e6)), dailyCapacityHours: number(payload.dailyCapacityHours, 'Capacidade por dia', 0.1, 24, settings().dailyCapacityHours) }); audit('Custo de mão de obra atualizado', { mechanicId: mechanic.id }); return result; });
  }
  function saveServiceTime(payload) {
    const service = store.get('services', text(payload.serviceId, 'Serviço', 100, true));
    return store.transaction(() => { const result = put('serviceTimes', { id: service.id, serviceId: service.id, serviceName: service.name, standardMinutes: number(payload.standardMinutes, 'Tempo padrão em minutos', 1, 60000), notes: text(payload.notes, 'Referência do tempo', 1000), reference: text(payload.reference, 'Fonte informada', 200) }); audit('Tempo de serviço atualizado', { serviceId: service.id }); return result; });
  }
  function productivity() {
    const entries = list('timeEntries'); const allOrders = store.list('orders'); const config = settings();
    const rows = store.list('mechanics').map((mechanic) => {
      const own = entries.filter((entry) => entry.mechanicId === mechanic.id); const seconds = own.reduce((total, entry) => total + elapsed(entry), 0);
      const worked = new Set(own.map((entry) => entry.orderId)); const assigned = allOrders.filter((entry) => worked.has(entry.id) && entry.mechanicId === mechanic.id);
      const plannedHours = assigned.reduce((sum, entry) => sum + entry.items.filter((item) => item.kind === 'service').reduce((hours, item) => hours + (find('serviceTimes', item.serviceId || '')?.standardMinutes ? find('serviceTimes', item.serviceId).standardMinutes / 60 * item.quantity : item.hours || 0), 0), 0);
      const rate = find('laborRates', mechanic.id); const hourlyCost = rate?.hourlyCost ?? config.defaultHourlyCost;
      return { mechanicId: mechanic.id, name: mechanic.name, workedSeconds: Math.round(seconds), workedHours: Number((seconds / 3600).toFixed(4)), plannedHours: Number(plannedHours.toFixed(4)), hourlyCost, laborCost: money(seconds / 3600 * hourlyCost), dailyCapacityHours: rate?.dailyCapacityHours ?? config.dailyCapacityHours, activeTimer: own.find((entry) => entry.status === 'running')?.id || null, completedOrders: allOrders.filter((entry) => worked.has(entry.id) && entry.status === 'completed').length, efficiencyPercent: seconds > 0 && plannedHours > 0 ? money(plannedHours / (seconds / 3600) * 100) : null };
    });
    return { rows, totalHours: Number((rows.reduce((sum, row) => sum + row.workedSeconds, 0) / 3600).toFixed(4)), totalLaborCost: money(rows.reduce((sum, row) => sum + row.laborCost, 0)), explanation: 'Horas efetivamente apontadas. Eficiência compara as horas previstas dos serviços atribuídos ao mecânico com as horas trabalhadas; não é uma avaliação automática de qualidade.' };
  }
  function saveSimilarGroup(payload, id) {
    return store.transaction(() => {
      const old = id ? get('similarGroups', id) : {}; const next = { ...old, ...payload }; const inventoryIds = ids(next.inventoryIds, 'Produtos similares', 100);
      if (inventoryIds.length < 2) fail('Selecione ao menos dois produtos para o grupo de similares.');
      for (const inventoryId of inventoryIds) store.get('inventory', inventoryId);
      const result = put('similarGroups', { id: id || randomUUID(), name: text(next.name, 'Nome do grupo', 150, true), inventoryIds, notes: text(next.notes, 'Aplicação e observações', 1500), active: next.active !== false });
      audit('Grupo de produtos similares salvo', { groupId: result.id }); return result;
    });
  }
  function saveLabelTemplate(payload, id) {
    return store.transaction(() => {
      const old = id ? get('labelTemplates', id) : {}; const next = { ...old, ...payload }; const fields = ids(next.fields || ['name', 'sku', 'salePrice'], 'Campos da etiqueta', 5);
      if (!fields.length || fields.some((field) => !['name', 'sku', 'salePrice', 'location', 'company'].includes(field))) fail('Selecione campos válidos para a etiqueta.');
      const result = put('labelTemplates', { id: id || randomUUID(), name: text(next.name, 'Nome da etiqueta', 100, true), widthMm: number(next.widthMm, 'Largura em mm', 25, 210), heightMm: number(next.heightMm, 'Altura em mm', 15, 297), fields, footer: text(next.footer, 'Rodapé da etiqueta', 150) });
      audit('Modelo de etiqueta salvo', { templateId: result.id }); return result;
    });
  }
  async function labelsPdf(payload) {
    const template = get('labelTemplates', text(payload.templateId, 'Modelo da etiqueta', 100, true));
    const inventoryIds = ids(payload.inventoryIds, 'Produtos', 100); if (!inventoryIds.length) fail('Selecione ao menos um produto.');
    const copies = number(payload.copies, 'Quantidade de cópias', 1, 100, 1); if (!Number.isInteger(copies) || copies * inventoryIds.length > 200) fail('Gere até duzentas etiquetas por arquivo.');
    const items = inventoryIds.map((id) => store.get('inventory', id)); const width = template.widthMm * 72 / 25.4; const height = template.heightMm * 72 / 25.4;
    return renderPdf({ size: [width, height], margin: 0, autoFirstPage: false, info: { Title: 'Etiquetas de produtos · Oficina' } }, (doc) => {
      for (const item of items) for (let copy = 0; copy < copies; copy++) {
        doc.addPage({ size: [width, height], margin: 0 }); let y = 6;
        const lines = template.fields.map((field) => field === 'salePrice' ? currency(item.salePrice) : field === 'company' ? store.getSetting('companyName') || 'Oficina' : item[field] || '');
        if (template.footer) lines.push(template.footer);
        let fontSize = Math.min(12, (height - 12) / (lines.length * 1.4)); fontSize = Math.max(5, fontSize);
        for (let index = 0; index < lines.length; index++) {
          doc.font(template.fields[index] === 'salePrice' || template.fields[index] === 'sku' ? 'Helvetica-Bold' : 'Helvetica').fontSize(fontSize).fillColor('#202631');
          const remaining = height - y - 5; if (remaining < fontSize) break;
          const textHeight = Math.min(doc.heightOfString(String(lines[index]), { width: width - 12 }), remaining);
          doc.text(String(lines[index]), 6, y, { width: width - 12, height: textHeight, ellipsis: true }); y += textHeight + 2;
        }
      }
    });
  }
  function saveCustomField(payload, id) {
    return store.transaction(() => {
      const old = id ? get('customFields', id) : {}; const next = { ...old, ...payload };
      const entity = next.entity; if (!ENTITY_TYPES.has(entity)) fail('Entidade de campo personalizado inválida.');
      const key = text(next.key, 'Chave do campo', 50, true); if (!/^[a-z][a-z0-9_]*$/.test(key)) fail('Use uma chave com letras minúsculas, números e sublinhado.');
      const type = next.type; if (!FIELD_TYPES.has(type)) fail('Tipo de campo inválido.');
      if (old.id && (old.entity !== entity || old.key !== key || old.type !== type) && list('customValues').some((row) => row.entity === old.entity && Object.hasOwn(row.values, old.key))) fail('Um campo com valores registrados mantém sua entidade, chave e tipo. Crie outro campo para mudar a estrutura.', 409);
      if (list('customFields').some((field) => field.id !== id && field.entity === entity && field.key === key)) fail('Já existe um campo com esta chave nesta entidade.', 409);
      const options = type === 'select' ? ids(next.options, 'Opções', 100) : []; if (type === 'select' && !options.length) fail('Inclua ao menos uma opção.');
      const result = put('customFields', { id: id || randomUUID(), entity, key, label: text(next.label, 'Rótulo do campo', 150, true), type, required: bool(next.required), options, active: next.active !== false });
      audit('Campo personalizado salvo', { fieldId: result.id, entity, key }); return result;
    });
  }
  function validateCustom(entity, values) {
    if (!ENTITY_TYPES.has(entity) || !obj(values)) fail('Valores personalizados inválidos.');
    const knownFields = list('customFields').filter((field) => field.entity === entity); const fields = knownFields.filter((field) => field.active); const result = {};
    for (const key of Object.keys(values)) if (!knownFields.some((field) => field.key === key)) fail(`Campo personalizado indisponível: ${key}.`);
    for (const field of fields) {
      const raw = values[field.key]; const empty = raw == null || raw === '';
      if (empty && field.required) fail(`Preencha o campo obrigatório: ${field.label}.`);
      if (empty) { result[field.key] = null; continue; }
      if (field.type === 'text') result[field.key] = text(raw, field.label, 4000, field.required);
      if (field.type === 'number') result[field.key] = number(raw, field.label, -1e12, 1e12);
      if (field.type === 'boolean') { if (typeof raw !== 'boolean') fail(`${field.label} deve ser sim ou não.`); result[field.key] = raw; }
      if (field.type === 'select') { if (!field.options.includes(raw)) fail(`Opção inválida para ${field.label}.`); result[field.key] = raw; }
      if (field.type === 'date') { if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || !Number.isFinite(Date.parse(`${raw}T12:00:00Z`)) || new Date(`${raw}T12:00:00Z`).toISOString().slice(0, 10) !== raw) fail(`Data inválida em ${field.label}.`); result[field.key] = raw; }
    }
    return result;
  }
  function saveCustomValues(entity, entityId, payload) {
    return store.transaction(() => {
      if (!ENTITY_TYPES.has(entity)) fail('Entidade inválida.'); store.get(entity, entityId);
      const previous = find('customValues', `${entity}:${entityId}`)?.values || {};
      const inactiveKeys = new Set(list('customFields').filter((field) => field.entity === entity && !field.active).map((field) => field.key));
      const archivedValues = Object.fromEntries(Object.entries(previous).filter(([key]) => inactiveKeys.has(key)));
      const values = { ...archivedValues, ...validateCustom(entity, payload.values) };
      const result = put('customValues', { id: `${entity}:${entityId}`, entity, entityId, values }); audit('Campos personalizados atualizados', { entity, entityId }); return result;
    });
  }
  async function uploadFile(orderId, buffer, originalName) {
    order(orderId); const format = inspectWorkshopFile(buffer, originalName, { cloud }); const digest = hash(buffer);
    const existing = list('files').find((entry) => entry.orderId === orderId && entry.sha256 === digest && !entry.archived); if (existing) return publicFile(existing);
    const id = randomUUID(); const filename = `${id}.${format.extension}`;
    const name = basename(String(originalName).replaceAll('\\', '/')).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 180) || filename;
    await mkdir(directory, { recursive: true }); await writeFile(join(directory, filename), buffer, { flag: 'wx', mode: 0o600 });
    try { return store.transaction(() => { const file = put('files', { id, orderId, name, filename, ...format, size: buffer.length, sha256: digest, archived: false }); audit('Anexo adicionado à OS', { orderId, fileId: id, name }); return publicFile(file); }); }
    catch (error) { await unlink(join(directory, filename)).catch(() => {}); throw error; }
  }
  async function fileContent(id) {
    const file = get('files', id); if (file.archived) fail('Este anexo foi arquivado.', 404);
    if (!UUID.test(id) || !new RegExp(`^${id}\\.(?:pdf|png|jpg|webp|mp4|webm)$`, 'i').test(file.filename)) fail('Arquivo inválido.', 500);
    const buffer = await readFile(join(directory, file.filename)); if (hash(buffer) !== file.sha256) fail('A integridade do anexo não pôde ser confirmada.', 500); return { item: publicFile(file), buffer };
  }
  function signatureDocument(orderId) {
    const current = order(orderId); const customer = store.get('customers', current.customerId);
    return { version: 1, order: { id: current.id, number: current.number, createdAt: current.createdAt, customerId: current.customerId, customerName: current.customerName, vehicleLabel: current.vehicleLabel, plate: current.plate, mechanicName: current.mechanicName || '', items: current.items.map((item) => ({ id: item.id, description: item.description, kind: item.kind, quantity: item.quantity, unitPrice: item.unitPrice, total: item.total, hours: item.hours || 0 })), subtotal: current.subtotal, discount: current.discount, total: current.total, notes: current.notes || '' }, customer: { name: customer.name, document: customer.document || '', phone: customer.phone || '' }, company: { name: store.getSetting('companyName') || 'Minha oficina', document: store.getSetting('companyDocument') || '', municipality: store.getSetting('companyMunicipality') || '' }, customFields: find('customValues', `orders:${orderId}`)?.values || {} };
  }
  const signaturePreview = (orderId) => { const document = signatureDocument(orderId); return { document, documentHash: hash(stable(document)), consentText: CONSENT }; };
  function validStrokes(raw) {
    if (raw == null) return [];
    if (!Array.isArray(raw) || raw.length > 100 || raw.reduce((sum, stroke) => sum + (Array.isArray(stroke) ? stroke.length : 10001), 0) > 10000) fail('O desenho da assinatura excede o limite.');
    return raw.map((stroke) => { if (!Array.isArray(stroke)) fail('Assinatura desenhada inválida.'); return stroke.map((point) => ({ x: number(point?.x, 'Coordenada', 0, 1), y: number(point?.y, 'Coordenada', 0, 1) })); });
  }
  async function signOrder(orderId, payload) {
    if (payload.consent !== true) fail('O signatário precisa concordar expressamente com o documento.');
    const signerName = text(payload.name, 'Nome completo do signatário', 200, true); if (signerName.length < 3) fail('Informe o nome completo do signatário.');
    const document = signatureDocument(orderId); const documentHash = hash(stable(document));
    if (payload.expectedDocumentHash !== documentHash) fail('A OS mudou desde a revisão. Abra a versão atual antes de assinar.', 409);
    const strokes = validStrokes(payload.strokes); const requestId = text(payload.requestId, 'Solicitação', 120, true);
    const existing = list('signatures').find((entry) => entry.requestId === requestId); if (existing) { if (existing.documentHash !== documentHash || existing.signerName !== signerName || stable(existing.strokes) !== stable(strokes)) fail('A solicitação de assinatura já foi usada com outro conteúdo.', 409); return signaturePublic(existing); }
    const sourceOrder = { ...document.order, status: 'Documento revisado para assinatura', notes: [document.order.notes, Object.keys(document.customFields).length ? `Campos adicionais: ${Object.entries(document.customFields).map(([key, value]) => `${key}: ${value ?? '—'}`).join('; ')}` : ''].filter(Boolean).join('\n') };
    const pdf = await createOrderPdf({ order: sourceOrder, customer: document.customer, company: document.company });
    const id = randomUUID(); const pdfFilename = `${id}.pdf`; await mkdir(directory, { recursive: true }); await writeFile(join(directory, pdfFilename), pdf, { flag: 'wx', mode: 0o600 });
    try {
      return store.transaction(() => {
        if (signaturePreview(orderId).documentHash !== documentHash) fail('A OS foi alterada durante a assinatura. Revise novamente.', 409);
        const duplicate = list('signatures').find((entry) => entry.requestId === requestId); if (duplicate) fail('Esta assinatura já foi registrada. Atualize a OS.', 409);
        const record = { id, orderId, orderNumber: document.order.number, requestId, signerName, consent: true, consentText: CONSENT, signedAt: now(), documentHash, pdfSha256: hash(pdf), strokes, snapshot: document, method: 'simple_electronic', legalNote: 'Assinatura eletrônica simples: identificação informada, consentimento, registro de data e integridade do documento. Não é assinatura ICP-Brasil.' };
        const saved = put('signatures', { ...record, recordHash: hash(stable(record)), pdfFilename }); audit('Assinatura eletrônica simples registrada', { orderId, signatureId: id, documentHash, pdfSha256: saved.pdfSha256 }); return signaturePublic(saved);
      });
    } catch (error) { await unlink(join(directory, pdfFilename)).catch(() => {}); throw error; }
  }
  async function signedDocument(id) {
    const signature = get('signatures', id); if (!UUID.test(id) || signature.pdfFilename !== `${id}.pdf`) fail('Documento de assinatura inválido.', 500);
    const buffer = await readFile(join(directory, signature.pdfFilename)); if (hash(buffer) !== signature.pdfSha256) fail('O documento não corresponde ao hash registrado.', 409); return { buffer, signature: signaturePublic(signature) };
  }
  async function verifySignature(id) {
    const signature = get('signatures', id); const { createdAt, updatedAt, recordHash, pdfFilename, ...record } = signature;
    let pdfValid = false; try { const result = await signedDocument(id); pdfValid = hash(result.buffer) === signature.pdfSha256; } catch {}
    return { signatureId: id, valid: hash(stable(record)) === recordHash && hash(stable(signature.snapshot)) === signature.documentHash && pdfValid, documentHash: signature.documentHash, pdfSha256: signature.pdfSha256, signedAt: signature.signedAt, signerName: signature.signerName, currentOrderMatches: signaturePreview(signature.orderId).documentHash === signature.documentHash, method: 'simple_electronic', note: signature.legalNote };
  }
  async function signatureCertificate(id) {
    const record = get('signatures', id); const verification = await verifySignature(id); if (!verification.valid) fail('A integridade da assinatura não pôde ser confirmada.', 409);
    return renderPdf({ size: 'A4', margin: 42, info: { Title: `Registro de assinatura · ${record.orderNumber}` } }, (doc) => {
      doc.font('Helvetica-Bold').fontSize(20).fillColor('#202631').text('Registro de assinatura'); doc.moveDown().fontSize(12).text(record.orderNumber);
      doc.moveDown().font('Helvetica').fontSize(11).text(`Signatário: ${record.signerName}`).text(`Registrada em: ${new Date(record.signedAt).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}`);
      doc.moveDown().text(record.consentText); doc.moveDown().fontSize(9).text(`SHA-256 do documento: ${record.documentHash}`).moveDown().text(`SHA-256 do PDF: ${record.pdfSha256}`).moveDown().text(`Integridade do registro: ${record.recordHash}`);
      if (record.strokes.length) { const y = doc.y + 28; doc.rect(42, y, 460, 130).strokeColor('#d5d9df').stroke(); for (const stroke of record.strokes) if (stroke.length > 1) { doc.moveTo(42 + stroke[0].x * 460, y + stroke[0].y * 130); for (const point of stroke.slice(1)) doc.lineTo(42 + point.x * 460, y + point.y * 130); doc.lineWidth(1.3).strokeColor('#202631').stroke(); } doc.y = y + 150; }
      doc.moveDown().fontSize(10).fillColor('#596170').text(record.legalNote).moveDown().text(`Identificador do registro: ${record.id}`);
    });
  }
  function saveStoreProduct(payload) {
    return store.transaction(() => {
      const item = store.get('inventory', text(payload.inventoryId, 'Produto', 100, true)); const old = find('storeProducts', item.id) || {}; const next = { ...old, ...payload };
      const value = put('storeProducts', { id: item.id, inventoryId: item.id, title: text(next.title || item.name, 'Título do produto', 250, true), description: text(next.description, 'Descrição do produto', 3000), price: money(number(next.price, 'Preço da loja', bool(next.published) ? 0.01 : 0, 1e9, item.salePrice)), published: bool(next.published), branchId: 'main' });
      audit(value.published ? 'Produto publicado no catálogo' : 'Produto retirado do catálogo', { inventoryId: item.id }); return value;
    });
  }
  function publicCatalog({ internal = false } = {}) {
    const config = settings().storefront;
    if (!config.enabled && !internal) return { enabled: false, title: config.title, description: 'O catálogo está temporariamente indisponível.', products: [], paymentAvailable: false };
    const products = list('storeProducts').filter((product) => product.published).map((product) => {
      const inventory = store.get('inventory', product.inventoryId); const available = store.inventoryAvailability(inventory.id, undefined, 'main').availableQuantity;
      return { id: inventory.id, sku: inventory.sku, name: product.title, description: product.description, price: product.price, unit: inventory.unit, availableQuantity: available, imageUrls: (inventory.imageIds || []).slice(0, 5).map((id) => `/api/public/catalog/images/${id}`) };
    });
    return { enabled: config.enabled, title: config.title, description: config.description, pickupInstructions: config.pickupInstructions, reservationHours: config.reservationHours, products, paymentAvailable: false, orderingAvailable: config.enabled && typeof store.registerReservationProvider === 'function' && typeof store.adjustStock === 'function', message: 'Solicitação com reserva de estoque para retirada. O pagamento e a confirmação comercial são combinados com a oficina.' };
  }
  async function publicProductImage(id) {
    if (!settings().storefront.enabled || !UUID.test(id)) fail('Imagem indisponível.', 404);
    const visible = list('storeProducts').filter((product) => product.published).some((product) => (store.get('inventory', product.inventoryId).imageIds || []).includes(id)); if (!visible) fail('Imagem indisponível.', 404);
    let row; try { row = store.raw.prepare('SELECT data FROM attachments WHERE id=?').get(id); } catch { fail('Imagem indisponível.', 404); }
    if (!row) fail('Imagem indisponível.', 404); const item = JSON.parse(row.data);
    if (!new RegExp(`^${id}\\.(png|jpg|webp)$`, 'i').test(item.filename) || !['image/png', 'image/jpeg', 'image/webp'].includes(item.mimeType)) fail('Imagem indisponível.', 404);
    const buffer = await readFile(join(directory, item.filename)); if (hash(buffer) !== item.sha256) fail('Imagem indisponível.', 404); return { item: { id, mimeType: item.mimeType }, buffer };
  }
  function placeStoreOrder(payload) {
    return store.transaction(() => {
      if (!settings().storefront.enabled) fail('O catálogo não está recebendo pedidos.', 409);
      if (typeof store.registerReservationProvider !== 'function' || typeof store.adjustStock !== 'function') fail('O controle de reserva da loja ainda não está disponível.', 503);
      return idempotent('storeOrder', payload.requestId, payload, () => {
        if (!obj(payload.customer)) fail('Informe os dados para retirada.');
        const customer = { name: text(payload.customer.name, 'Nome', 200, true), phone: text(payload.customer.phone, 'Telefone', 40, true), email: text(payload.customer.email, 'E-mail', 254) };
        if (customer.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email)) fail('Informe um e-mail válido.');
        if (!Array.isArray(payload.items) || !payload.items.length || payload.items.length > 50) fail('Inclua entre um e cinquenta produtos.');
        const quantities = new Map();
        for (const raw of payload.items) { const id = text(raw.inventoryId, 'Produto', 100, true); const qty = number(raw.quantity, 'Quantidade', 0.001, 1000); quantities.set(id, Number(((quantities.get(id) || 0) + qty).toFixed(3))); }
        const items = [...quantities].map(([inventoryId, quantity]) => {
          const product = get('storeProducts', inventoryId); if (!product.published) fail('Um dos produtos não está publicado.', 409);
          const item = store.get('inventory', inventoryId); const available = store.inventoryAvailability(inventoryId, undefined, 'main').availableQuantity;
          if (quantity > available + 1e-8) fail(`Quantidade indisponível para ${product.title}. Disponível: ${available}.`, 409);
          return { inventoryId, sku: item.sku, name: product.title, quantity, unit: item.unit, unitPrice: product.price, total: money(product.price * quantity) };
        });
        const total = money(items.reduce((sum, item) => sum + item.total, 0)); if (!Number.isSafeInteger(Math.round(total * 100))) fail('O valor do pedido excede o limite.');
        if (total <= 0) fail('O pedido precisa ter valor maior que zero. Revise os preços do catálogo.');
        const counter = find('settings', 'shopCounter')?.value || 0; put('settings', { id: 'shopCounter', value: counter + 1 });
        const entry = put('storeOrders', { id: randomUUID(), number: `LOJA-${String(counter + 1).padStart(5, '0')}`, branchId: 'main', customer, items, total, status: 'reserved', paymentStatus: 'not_processed', expiresAt: new Date(time() + settings().storefront.reservationHours * 3600000).toISOString(), notes: text(payload.notes, 'Observações', 1000), reservedAt: now(), events: [{ status: 'reserved', at: now() }] });
        audit('Pedido recebido pelo catálogo', { storeOrderId: entry.id, number: entry.number, total, branchId: 'main' });
        return { id: entry.id, number: entry.number, status: entry.status, total, expiresAt: entry.expiresAt, items: items.map(({ name, quantity, unit, unitPrice, total }) => ({ name, quantity, unit, unitPrice, total })), paymentStatus: 'not_processed', message: 'Solicitação registrada com reserva temporária. A oficina combinará a retirada e o pagamento; nenhuma cobrança foi realizada.' };
      });
    });
  }
  function transitionStoreOrder(id, payload) {
    return store.transaction(() => {
      const entry = get('storeOrders', id); const status = payload.status;
      if (!['fulfilled', 'cancelled'].includes(status)) fail('Etapa do pedido inválida.');
      if (entry.status === status) return entry;
      if (entry.status !== 'reserved') fail('Este pedido já foi encerrado.', 409);
      if (status === 'fulfilled' && Date.parse(entry.expiresAt) <= time()) fail('A reserva expirou. Cancele este pedido e registre uma nova solicitação.', 409);
      // Release this reservation inside the transaction before stock consumption. Rollback restores it on failure.
      let updated = put('storeOrders', { ...entry, status, events: [...entry.events, { status, at: now() }], completedAt: now() });
      if (status === 'fulfilled') {
        if (typeof onStoreFulfillment === 'function') {
          const result = onStoreFulfillment(updated);
          if (result?.then || !result?.sale?.id || !Array.isArray(result.titles)) fail('A integração financeira da entrega precisa retornar a venda e seus títulos dentro da transação.', 500);
          updated = put('storeOrders', { ...updated, saleId: result.sale.id, saleNumber: result.sale.number, customerId: result.sale.customerId || null, titleIds: result.titles.map((title) => title.id), financialStatus: 'receivable' });
        } else {
          // The standalone workshop service can be used without the business ledger.
          // createApp always supplies onStoreFulfillment, which owns the single stock debit.
          for (const item of entry.items) store.adjustStock(item.inventoryId, -item.quantity, { branchId: entry.branchId || 'main', reason: `Retirada ${entry.number}`, sourceId: entry.id });
        }
      }
      audit(status === 'fulfilled' ? 'Pedido entregue e estoque baixado' : 'Pedido cancelado e reserva liberada', { storeOrderId: id, number: entry.number }); return updated;
    });
  }
  function assertOrderCompletion(orderId) {
    order(orderId); if (list('timeEntries').some((entry) => entry.orderId === orderId && entry.status === 'running')) fail('Pause ou finalize os apontamentos ativos antes de concluir a OS.', 409);
    const runs = list('checklists').filter((entry) => entry.orderId === orderId);
    for (const template of list('checklistTemplates').filter((entry) => entry.active && entry.autoApply && entry.requiredForCompletion)) if (!runs.some((run) => run.templateId === template.id && run.status === 'completed')) fail(`Conclua o checklist obrigatório: ${template.name}.`, 409);
    for (const run of runs) if (run.requiredForCompletion && run.status !== 'completed') fail(`Conclua o checklist obrigatório: ${run.name}.`, 409);
    validateCustom('orders', find('customValues', `orders:${orderId}`)?.values || {});
    if (settings().requireSignatureOnCompletion) { const digest = signaturePreview(orderId).documentHash; if (!list('signatures').some((entry) => entry.orderId === orderId && entry.documentHash === digest)) fail('Registre a assinatura da versão atual da OS antes da conclusão.', 409); }
    return true;
  }
  function orderState(orderId) {
    const current = order(orderId); const preview = signaturePreview(orderId);
    return { orderId, operation: { id: orderId, orderId, priority: 'normal', stage: current.status === 'completed' ? 'closed' : 'arrival', bayId: null, ...(find('orderOperations', orderId) || {}), ...(current.status === 'completed' ? { stage: 'closed' } : {}) }, checklists: list('checklists').filter((entry) => entry.orderId === orderId), files: list('files').filter((entry) => entry.orderId === orderId && !entry.archived).map(publicFile), timeEntries: list('timeEntries').filter((entry) => entry.orderId === orderId).map((entry) => ({ ...entry, currentSeconds: elapsed(entry) })), signatures: list('signatures').filter((entry) => entry.orderId === orderId).map((entry) => ({ ...signaturePublic(entry), currentOrderMatches: entry.documentHash === preview.documentHash })), customValues: find('customValues', `orders:${orderId}`)?.values || {} };
  }
  function state() {
    const config = settings(); const orders = store.list('orders');
    return { workshop: { settings: config, bays: config.bays, stages: WORKSHOP_STAGES, orderOperations: orders.map((entry) => ({ id: entry.id, orderId: entry.id, stage: 'arrival', priority: 'normal', bayId: null, ...(find('orderOperations', entry.id) || {}), ...(entry.status === 'completed' ? { stage: 'closed' } : {}) })), checklistTemplates: list('checklistTemplates'), checklists: list('checklists'), files: list('files').filter((entry) => !entry.archived).map(publicFile), timeEntries: list('timeEntries').map((entry) => ({ ...entry, currentSeconds: elapsed(entry) })), laborRates: list('laborRates'), productivity: productivity(), serviceTimes: list('serviceTimes'), similarGroups: list('similarGroups'), labelTemplates: list('labelTemplates'), customFields: list('customFields'), customValues: list('customValues'), signatures: list('signatures').map(signaturePublic), storeProducts: list('storeProducts'), storeOrders: list('storeOrders').map((entry) => ({ ...entry, ...(entry.status === 'reserved' && Date.parse(entry.expiresAt) <= time() ? { status: 'expired' } : {}) })), attachmentLimitMb: cloud ? 3 : 20, imageLimitMb: 3 } };
  }
  return { list, get, settings, saveSettings, saveFloor, saveChecklistTemplate, startChecklist, saveChecklist, timer, saveLaborRate, saveServiceTime, productivity, saveSimilarGroup, saveLabelTemplate, labelsPdf, saveCustomField, saveCustomValues, uploadFile, fileContent, signaturePreview, signOrder, signedDocument, verifySignature, signatureCertificate, saveStoreProduct, publicCatalog, publicProductImage, placeStoreOrder, transitionStoreOrder, retailReserved, assertOrderCompletion, orderState, state };
}

async function renderPdf(options, draw) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument(options); const chunks = []; doc.on('data', (chunk) => chunks.push(chunk)); doc.on('error', reject); doc.on('end', () => resolve(Buffer.concat(chunks)));
    try { draw(doc); doc.end(); } catch (error) { doc.destroy(); reject(error); }
  });
}

function sendFile(req, res, result, { download = false } = {}) {
  const { item, buffer } = result; res.setHeader('Cache-Control', 'private, max-age=300'); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('Content-Disposition', `${download || item.mimeType === 'application/pdf' ? 'attachment' : 'inline'}; filename="${item.id}.${item.mimeType === 'image/jpeg' ? 'jpg' : item.mimeType.split('/')[1]}"`);
  res.type(item.mimeType);
  if (item.mimeType.startsWith('video/')) {
    res.setHeader('Accept-Ranges', 'bytes');
    if (req.headers.range) { const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range); if (!match) return res.status(416).end(); const start = Number(match[1]); const end = match[2] ? Math.min(Number(match[2]), buffer.length - 1) : buffer.length - 1; if (start > end || start >= buffer.length) return res.status(416).set('Content-Range', `bytes */${buffer.length}`).end(); res.status(206).set('Content-Range', `bytes ${start}-${end}/${buffer.length}`).set('Content-Length', String(end - start + 1)); return res.send(buffer.subarray(start, end + 1)); }
  }
  res.send(buffer);
}

export function registerWorkshopRoutes(app, store, dataDir, options = {}) {
  const service = createWorkshopService(store, dataDir, options);
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: (options.cloud ? 3 : 20) * 1024 * 1024, files: 1, fields: 0, parts: 1 } });
  app.get('/api/workshop', (_req, res) => res.json(service.state()));
  app.get('/api/workshop/settings', (_req, res) => res.json(service.settings()));
  app.patch('/api/workshop/settings', (req, res) => res.json(service.saveSettings(req.body)));
  app.get('/api/workshop/orders/:id', (req, res) => res.json(service.orderState(req.params.id)));
  app.patch('/api/workshop/orders/:id/floor', (req, res) => res.json(service.saveFloor(req.params.id, req.body)));
  app.post('/api/workshop/checklist-templates', (req, res) => res.status(201).json(service.saveChecklistTemplate(req.body)));
  app.patch('/api/workshop/checklist-templates/:id', (req, res) => res.json(service.saveChecklistTemplate(req.body, req.params.id)));
  app.post('/api/workshop/orders/:id/checklists', (req, res) => res.status(201).json(service.startChecklist(req.params.id, req.body.templateId)));
  app.patch('/api/workshop/checklists/:id', (req, res) => res.json(service.saveChecklist(req.params.id, req.body)));
  app.post('/api/workshop/timers', (req, res) => res.json(service.timer(req.body)));
  app.post('/api/workshop/labor-rates', (req, res) => res.json(service.saveLaborRate(req.body)));
  app.post('/api/workshop/service-times', (req, res) => res.json(service.saveServiceTime(req.body)));
  app.post('/api/workshop/similar-groups', (req, res) => res.status(201).json(service.saveSimilarGroup(req.body)));
  app.patch('/api/workshop/similar-groups/:id', (req, res) => res.json(service.saveSimilarGroup(req.body, req.params.id)));
  app.post('/api/workshop/label-templates', (req, res) => res.status(201).json(service.saveLabelTemplate(req.body)));
  app.patch('/api/workshop/label-templates/:id', (req, res) => res.json(service.saveLabelTemplate(req.body, req.params.id)));
  app.post('/api/workshop/labels/pdf', async (req, res) => res.type('application/pdf').attachment('etiquetas-oficina.pdf').send(await service.labelsPdf(req.body)));
  app.post('/api/workshop/custom-fields', (req, res) => res.status(201).json(service.saveCustomField(req.body)));
  app.patch('/api/workshop/custom-fields/:id', (req, res) => res.json(service.saveCustomField(req.body, req.params.id)));
  app.put('/api/workshop/custom-values/:entity/:id', (req, res) => res.json(service.saveCustomValues(req.params.entity, req.params.id, req.body)));
  app.post('/api/workshop/orders/:id/files', upload.single('file'), async (req, res) => { if (!req.file) fail('Selecione um arquivo.'); res.status(201).json(await service.uploadFile(req.params.id, req.file.buffer, req.file.originalname)); });
  app.get('/api/workshop/files/:id/content', async (req, res) => sendFile(req, res, await service.fileContent(req.params.id), { download: req.query.download === '1' }));
  app.get('/api/workshop/orders/:id/signature-preview', (req, res) => res.json(service.signaturePreview(req.params.id)));
  app.post('/api/workshop/orders/:id/signatures', async (req, res) => res.status(201).json(await service.signOrder(req.params.id, req.body)));
  app.get('/api/workshop/signatures/:id/verify', async (req, res) => res.json(await service.verifySignature(req.params.id)));
  app.get('/api/workshop/signatures/:id/document', async (req, res) => { const result = await service.signedDocument(req.params.id); res.type('application/pdf').attachment(`${result.signature.orderNumber}-documento-assinado.pdf`).send(result.buffer); });
  app.get('/api/workshop/signatures/:id/certificate', async (req, res) => res.type('application/pdf').attachment('registro-assinatura.pdf').send(await service.signatureCertificate(req.params.id)));
  app.post('/api/workshop/store-products', (req, res) => res.json(service.saveStoreProduct(req.body)));
  app.get('/api/workshop/catalog', (_req, res) => res.json(service.publicCatalog({ internal: true })));
  app.post('/api/workshop/store-orders', (req, res) => res.status(201).json(service.placeStoreOrder(req.body)));
  app.post('/api/workshop/store-orders/:id/status', (req, res) => res.json(service.transitionStoreOrder(req.params.id, req.body)));
  app.get('/api/public/catalog', (_req, res) => { res.setHeader('Cache-Control', 'no-store'); res.json(service.publicCatalog()); });
  app.get('/api/public/catalog/images/:id', async (req, res) => sendFile(req, res, await service.publicProductImage(req.params.id)));
  app.post('/api/public/shop-orders', (req, res) => res.status(201).json(service.placeStoreOrder(req.body)));
  return { state: service.state, service };
}

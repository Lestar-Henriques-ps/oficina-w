import ExcelJS from 'exceljs';
import multer from 'multer';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import path from 'node:path';

export const WORKBOOK_LIMITS = { bytes: 20 * 1024 * 1024, rows: 20000, columns: 100, sheets: 30, cells: 2000000 };
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const targets = {
  inventory: {
    required: ['sku', 'name', 'quantity'],
    fields: {
      sku: ['sku', 'codigo', 'cod', 'codigo produto', 'referencia', 'codigo peca'],
      name: ['nome', 'descricao', 'produto', 'peca', 'item', 'descricao produto', 'nome produto'],
      quantity: ['quantidade', 'qtd', 'qtde', 'estoque', 'saldo', 'saldo estoque'],
      minQuantity: ['minimo', 'estoque minimo', 'quantidade minima', 'min'],
      unit: ['unidade', 'un', 'und'], cost: ['custo', 'preco custo', 'preco de custo', 'valor custo', 'valor de custo', 'custo unitario'],
      salePrice: ['preco', 'preco venda', 'preco de venda', 'valor venda', 'valor de venda', 'venda', 'preco unitario', 'valor unitario'],
      category: ['categoria', 'grupo', 'tipo'], location: ['local', 'localizacao', 'prateleira'],
      supplier: ['fornecedor', 'marca fornecedor']
    }
  },
  customers: {
    required: ['name'],
    fields: { name: ['nome', 'cliente', 'razao social', 'nome cliente'], document: ['documento', 'cpf', 'cnpj', 'cpf cnpj'], phone: ['telefone', 'celular', 'fone', 'whatsapp'], email: ['email', 'e mail'] }
  },
  records: {
    required: ['date', 'description', 'amount'],
    fields: { date: ['data', 'data movimento', 'data pagamento', 'vencimento'], description: ['descricao', 'historico', 'lancamento', 'servico'], amount: ['valor', 'total', 'montante', 'valor total'], type: ['tipo', 'natureza', 'entrada saida', 'receita despesa'], category: ['categoria', 'grupo', 'conta'] }
  }
};
const digest = (value) => createHash('sha256').update(value).digest('hex');
const plain = (value) => String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const blank = (value) => value === null || value === undefined || (typeof value === 'string' && !value.trim());
const fail = (message, status = 400, details = {}) => Object.assign(new Error(message), { status, ...details });
const integer = (value, fallback, min, max, label) => {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) throw fail(`${label} inválido.`);
  return number;
};

/** A célula numérica do Excel já é um número; textos seguem agrupamento brasileiro. */
export function parseBrazilianNumber(value, label = 'Valor') {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw fail(`${label}: número inválido.`);
    return value;
  }
  let text = String(value ?? '').trim().replace(/^R\$\s*/i, '').replace(/[\s\u00a0]/g, '');
  if (!text) throw fail(`${label}: informe um número.`);
  if (/^\(.+\)$/.test(text)) text = `-${text.slice(1, -1)}`;
  if (text.includes(',')) {
    if (!/^[+-]?(?:\d{1,3}(?:\.\d{3})+|\d+)(?:,\d+)?$/.test(text)) throw fail(`${label}: formato numérico inválido.`);
    text = text.replace(/\./g, '').replace(',', '.');
  } else if (/^[+-]?[1-9]\d{0,2}(?:\.\d{3})+$/.test(text)) {
    text = text.replace(/\./g, '');
  } else if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(text)) {
    throw fail(`${label}: formato numérico inválido.`);
  }
  const number = Number(text);
  if (!Number.isFinite(number)) throw fail(`${label}: número inválido.`);
  return number;
}

function dateValue(value) {
  if (typeof value === 'number' && value > 0 && value < 100000) {
    return new Date(Date.UTC(1899, 11, 30) + Math.trunc(value) * 86400000).toISOString().slice(0, 10);
  }
  const text = String(value ?? '').trim();
  const br = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  const iso = br ? `${br[3]}-${br[2].padStart(2, '0')}-${br[1].padStart(2, '0')}` : text.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) throw fail('Data inválida. Use DD/MM/AAAA.');
  const date = new Date(`${iso}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== iso) throw fail('Data inválida.');
  return iso;
}

function cellValue(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString().slice(0, 10) : null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'object') {
    if ('formula' in value || 'sharedFormula' in value) return cellValue(value.result);
    if ('richText' in value) return value.richText.map((entry) => entry.text || '').join('');
    if ('text' in value) return String(value.text);
    if ('error' in value) return String(value.error);
  }
  return String(value);
}

function checkGrid(grid, sheetName) {
  if (grid.length > WORKBOOK_LIMITS.rows + 1) throw fail(`A aba “${sheetName}” excede 20.000 registros e um cabeçalho.`);
  if (grid.some((row) => row.length > WORKBOOK_LIMITS.columns)) throw fail(`A aba “${sheetName}” excede 100 colunas.`);
}

function inspectZip(buffer) {
  if (buffer.length < 22 || buffer.readUInt32LE(0) !== 0x04034b50) throw fail('O arquivo não é um XLSX válido.');
  let eocd = -1;
  for (let offset = buffer.length - 22; offset >= Math.max(0, buffer.length - 65557); offset--) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) { eocd = offset; break; }
  }
  if (eocd < 0) throw fail('Arquivo XLSX incompleto ou corrompido.');
  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  let inflated = 0;
  let foundWorkbook = false;
  if (count > 5000 || count === 0xffff) throw fail('Arquivo XLSX complexo demais para importação.');
  for (let index = 0; index < count; index++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) throw fail('Estrutura XLSX inválida.');
    const length = buffer.readUInt16LE(offset + 28);
    const name = buffer.subarray(offset + 46, offset + 46 + length).toString('utf8');
    inflated += buffer.readUInt32LE(offset + 24);
    if (inflated > 128 * 1024 * 1024) throw fail('O conteúdo descompactado excede 128 MB. Divida a planilha.');
    if (/vbaProject|macrosheets|xl\/externalLinks/i.test(name)) throw fail('Planilhas com macros ou vínculos externos não são aceitas. Salve uma cópia simples em XLSX.');
    if (name === 'xl/workbook.xml') foundWorkbook = true;
    offset += 46 + length + buffer.readUInt16LE(offset + 30) + buffer.readUInt16LE(offset + 32);
  }
  if (!foundWorkbook) throw fail('O arquivo não contém uma pasta de trabalho XLSX.');
}

export function parseCsv(text) {
  text = text.replace(/^\uFEFF/, '');
  if (text.includes('\0')) throw fail('O CSV contém dados binários.');
  const sample = text.split(/\r?\n/).find((line) => line.trim()) || '';
  const candidates = [';', ',', '\t'];
  const count = (delimiter) => {
    let inside = false, total = 0;
    for (let index = 0; index < sample.length; index++) {
      if (sample[index] === '"') {
        if (inside && sample[index + 1] === '"') index++; else inside = !inside;
      } else if (!inside && sample[index] === delimiter) total++;
    }
    return total;
  };
  const delimiter = candidates.sort((a, b) => count(b) - count(a))[0];
  const rows = [];
  let row = [], field = '', quoted = false, closedQuote = false;
  const pushField = () => { row.push(field); field = ''; closedQuote = false; if (row.length > WORKBOOK_LIMITS.columns) throw fail('O CSV excede 100 colunas.'); };
  const pushRow = () => { pushField(); rows.push(row); row = []; if (rows.length > WORKBOOK_LIMITS.rows + 1) throw fail('O CSV excede 20.000 registros.'); };
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') { field += '"'; index++; } else { quoted = false; closedQuote = true; }
      } else field += char;
    } else if (char === '"' && field === '' && !closedQuote) quoted = true;
    else if (char === delimiter) pushField();
    else if (char === '\r' || char === '\n') { if (char === '\r' && text[index + 1] === '\n') index++; pushRow(); }
    else if (closedQuote && char.trim()) throw fail('CSV inválido: conteúdo após fechamento de aspas.');
    else if (!closedQuote) field += char;
    if (field.length > 100000) throw fail('Uma célula do CSV excede o limite de texto.');
  }
  if (quoted) throw fail('CSV inválido: aspas não fechadas.');
  if (field || row.length || closedQuote) pushRow();
  while (rows.length && rows.at(-1).every(blank)) rows.pop();
  return rows;
}

export function detectHeader(grid) {
  if (!grid.length) return 0;
  const known = new Set(Object.values(targets).flatMap((target) => Object.values(target.fields).flat()));
  let best = 0, bestScore = -Infinity;
  grid.slice(0, 20).forEach((row, index) => {
    const normalized = row.filter((value) => !blank(value)).map(plain);
    const matches = normalized.filter((value) => known.has(value)).length;
    const strings = row.filter((value) => typeof value === 'string' && value.trim()).length;
    const score = matches * 10 + Math.min(normalized.length, 10) + strings * 0.1 - index * 0.2;
    if (score > bestScore) { bestScore = score; best = index; }
  });
  return best;
}

export function suggestMapping(headers, target) {
  const definition = targets[target];
  if (!definition) throw fail('Destino de importação inválido.');
  const mapping = {};
  for (const [field, synonyms] of Object.entries(definition.fields)) {
    const index = headers.findIndex((header) => synonyms.includes(plain(header)));
    if (index >= 0) mapping[field] = index;
  }
  return mapping;
}

async function decodeWorkbook(buffer, name) {
  if (!buffer.length) throw fail('O arquivo está vazio.');
  if (buffer.length > WORKBOOK_LIMITS.bytes) throw fail('O limite por arquivo é 20 MB.', 413);
  const extension = path.extname(name).toLowerCase();
  if (!['.xlsx', '.csv'].includes(extension)) throw fail('Use um arquivo .xlsx ou .csv. Converta arquivos .xls ou .xlsm para XLSX sem macros.');
  if (extension === '.csv') {
    let text;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer); } catch { text = new TextDecoder('windows-1252').decode(buffer); }
    const grid = parseCsv(text);
    if (!grid.length) throw fail('O CSV não contém registros.');
    return { sheets: [{ name: 'Planilha 1', grid, formulaCells: [], headerRow: detectHeader(grid) }] };
  }
  inspectZip(buffer);
  const book = new ExcelJS.Workbook();
  try { await book.xlsx.load(buffer); } catch { throw fail('Não foi possível abrir o XLSX. Verifique se o arquivo está íntegro e sem senha.'); }
  if (!book.worksheets.length) throw fail('A pasta de trabalho não contém abas.');
  if (book.worksheets.length > WORKBOOK_LIMITS.sheets) throw fail('O limite é 30 abas por arquivo.');
  const sheets = [];
  let cells = 0;
  for (const worksheet of book.worksheets) {
    if (worksheet.rowCount > WORKBOOK_LIMITS.rows + 1 || worksheet.columnCount > WORKBOOK_LIMITS.columns) throw fail(`A aba “${worksheet.name}” excede 20.000 registros ou 100 colunas.`);
    const grid = [], formulaCells = [];
    const columns = worksheet.columnCount;
    for (let row = 1; row <= worksheet.rowCount; row++) {
      const values = [];
      for (let column = 1; column <= columns; column++) {
        const cell = worksheet.getRow(row).getCell(column);
        const normalizedValue = cellValue(cell.value);
        values.push(typeof normalizedValue === 'number' && Number.isInteger(normalizedValue) && /^0{2,}$/.test(cell.numFmt || '') ? String(normalizedValue).padStart(cell.numFmt.length, '0') : normalizedValue);
        if (cell.type === ExcelJS.ValueType.Formula) formulaCells.push({ row: row - 1, column: column - 1, formula: cell.formula || '', cached: cell.result !== undefined });
      }
      grid.push(values);
    }
    while (grid.length && grid.at(-1).every(blank)) grid.pop();
    checkGrid(grid, worksheet.name);
    cells += grid.length * columns;
    if (cells > WORKBOOK_LIMITS.cells) throw fail('A pasta de trabalho excede dois milhões de células. Divida o arquivo.');
    sheets.push({ name: worksheet.name, grid, formulaCells, headerRow: detectHeader(grid) });
  }
  return { sheets };
}

function headersFor(sheet, headerRow) {
  const columns = Math.max(0, ...sheet.grid.map((row) => row.length));
  return Array.from({ length: columns }, (_, index) => blank(sheet.grid[headerRow]?.[index]) ? `Coluna ${index + 1}` : String(sheet.grid[headerRow][index]));
}

function publicWorkbook(row, data) {
  const content = data || JSON.parse(row.data_json);
  return {
    id: row.id, name: row.name, size: row.size, createdAt: row.created_at, version: row.version,
    needsRecalculation: Boolean(row.needs_recalculation),
    sheets: content.sheets.map((sheet) => ({ name: sheet.name, rowCount: Math.max(0, sheet.grid.length - sheet.headerRow - 1), columnCount: Math.max(0, ...sheet.grid.map((entry) => entry.length)), headerRow: sheet.headerRow, formulaCount: sheet.formulaCells.length })),
    warning: content.sheets.some((sheet) => sheet.formulaCells.length) ? (row.needs_recalculation ? 'As alterações não recalculam fórmulas. Abra a cópia editada no Excel e salve antes de importar campos calculados.' : 'Fórmulas exibem o último resultado salvo no arquivo. Não são recalculadas aqui.') : null
  };
}

function normalizeRow(row, mapping, target, name) {
  const read = (field) => mapping[field] === undefined ? undefined : row[mapping[field]];
  const text = (field) => blank(read(field)) ? undefined : String(read(field)).trim();
  if (target === 'inventory') {
    const result = { sku: text('sku')?.toUpperCase(), name: text('name') };
    if (!result.sku) throw fail('Código/SKU obrigatório.');
    if (!result.name) throw fail('Nome do item obrigatório.');
    for (const key of ['quantity', 'minQuantity', 'cost', 'salePrice']) {
      if (mapping[key] !== undefined && !blank(read(key))) result[key] = parseBrazilianNumber(read(key), key);
      else if (key === 'quantity') throw fail('Quantidade obrigatória.');
      if (result[key] !== undefined && result[key] < 0) throw fail(`${key}: o valor não pode ser negativo.`);
    }
    for (const key of ['unit', 'category', 'location', 'supplier']) if (text(key) !== undefined) result[key] = text(key);
    validateLengths(result, { sku: 100, name: 250, unit: 20, category: 100, location: 150, supplier: 200 });
    for (const key of ['quantity', 'minQuantity', 'cost', 'salePrice']) if (result[key] > 1e9) throw fail(`${key}: o valor excede o limite de um bilhão.`);
    return result;
  }
  if (target === 'customers') {
    const result = { name: text('name') };
    if (!result.name) throw fail('Nome do cliente obrigatório.');
    for (const key of ['document', 'phone', 'email']) if (text(key) !== undefined) result[key] = text(key);
    if (result.document) {
      result.document = result.document.replace(/\D/g, '');
      if (![11, 14].includes(result.document.length)) throw fail('Documento deve conter 11 dígitos (CPF) ou 14 dígitos (CNPJ).');
    }
    if (result.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result.email)) throw fail('E-mail inválido.');
    validateLengths(result, { name: 200, phone: 40, email: 254 });
    return result;
  }
  const amount = parseBrazilianNumber(read('amount'), 'Valor');
  const result = { date: dateValue(read('date')), description: text('description'), amount: Math.abs(amount), source: `Planilha: ${name}` };
  if (!result.description) throw fail('Descrição obrigatória.');
  const type = plain(text('type') || '');
  if (!type) result.type = amount < 0 ? 'expense' : 'income';
  else if (['entrada', 'receita', 'income', 'credito', 'recebimento'].includes(type)) result.type = 'income';
  else if (['saida', 'despesa', 'expense', 'debito', 'pagamento'].includes(type)) result.type = 'expense';
  else throw fail('Tipo inválido. Use Entrada/Receita ou Saída/Despesa.');
  if (amount < 0 && result.type === 'income') throw fail('Valor negativo não combina com o tipo Receita.');
  if (text('category')) result.category = text('category');
  validateLengths(result, { description: 500, category: 150 });
  if (result.amount > 1e12) throw fail('Valor excede o limite de um trilhão.');
  return result;
}

function validateLengths(value, lengths) {
  for (const [key, max] of Object.entries(lengths)) {
    if (value[key]?.length > max) throw fail(`${key}: use no máximo ${max} caracteres.`);
  }
}

/** Repository separado da camada HTTP para testar importações e rollback. */
export function createWorkbookService(store, dataDir) {
  const db = store.raw;
  if (!db) throw new Error('O serviço de planilhas requer store.raw (SQLite).');
  db.exec(`CREATE TABLE IF NOT EXISTS wb_workbooks (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL,
    created_at TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, original_path TEXT NOT NULL,
    data_json TEXT NOT NULL, edits_json TEXT NOT NULL DEFAULT '{}', needs_recalculation INTEGER NOT NULL DEFAULT 0
  ); CREATE TABLE IF NOT EXISTS wb_imports (
    signature TEXT PRIMARY KEY, workbook_id TEXT NOT NULL, target TEXT NOT NULL,
    sheet TEXT NOT NULL, created_at TEXT NOT NULL, result_json TEXT NOT NULL
  );`);
  const workbookDir = path.join(dataDir, 'workbooks');
  const transaction = (fn) => store.transaction(fn);
  const read = (id) => {
    const row = db.prepare('SELECT * FROM wb_workbooks WHERE id=?').get(id);
    if (!row) throw fail('Planilha não encontrada.', 404);
    return { row, data: JSON.parse(row.data_json) };
  };
  const getSheet = (data, name) => {
    const sheet = name ? data.sheets.find((entry) => entry.name === name) : data.sheets[0];
    if (!sheet) throw fail('Aba não encontrada.', 404);
    return sheet;
  };

  function preview(id, options = {}) {
    const { row, data } = read(id);
    const sheet = getSheet(data, options.sheet);
    const headerRow = integer(options.headerRow, sheet.headerRow, 0, Math.max(0, sheet.grid.length - 1), 'Linha do cabeçalho');
    const target = options.target || 'inventory';
    const definition = targets[target];
    if (!definition) throw fail('Destino de importação inválido.');
    const headers = headersFor(sheet, headerRow);
    const rawMapping = options.mapping || suggestMapping(headers, target);
    if (!rawMapping || typeof rawMapping !== 'object' || Array.isArray(rawMapping)) throw fail('Mapeamento inválido.');
    const mapping = {};
    for (const field of Object.keys(definition.fields)) {
      if (rawMapping[field] !== undefined && rawMapping[field] !== null && rawMapping[field] !== '' && rawMapping[field] !== -1) mapping[field] = integer(rawMapping[field], undefined, 0, headers.length - 1, `Coluna ${field}`);
    }
    const missing = definition.required.filter((field) => mapping[field] === undefined);
    if (missing.length) throw fail(`Mapeie os campos obrigatórios: ${missing.join(', ')}.`, 400, { missingFields: missing });
    const formulaColumns = new Set(Object.values(mapping));
    if (row.needs_recalculation && sheet.formulaCells.some((cell) => cell.row > headerRow && formulaColumns.has(cell.column))) throw fail('Há fórmulas potencialmente desatualizadas nos campos mapeados. Abra a cópia editada no Excel, recalcule, salve e importe esse novo arquivo.');
    const signature = digest(JSON.stringify({ target, sheet: sheet.name, headerRow, mapping, grid: sheet.grid }));
    const existingImport = db.prepare('SELECT * FROM wb_imports WHERE signature=?').get(signature);
    const existingItems = store.list(target);
    const match = new Map(existingItems.map((item) => [target === 'inventory' ? item.sku?.trim().toUpperCase() : target === 'customers' ? item.document?.replace(/\D/g, '') : item.id, item]));
    const normalized = [], errors = [], seen = new Set();
    let emptyRows = 0;
    sheet.grid.slice(headerRow + 1).forEach((values, index) => {
      const rowNumber = headerRow + index + 2;
      if (values.every(blank)) { emptyRows++; return; }
      try {
        const entity = normalizeRow(values, mapping, target, row.name);
        const key = target === 'inventory' ? entity.sku : target === 'customers' ? entity.document : null;
        if (key && seen.has(key)) throw fail(`Registro duplicado na planilha: ${key}.`);
        if (key) seen.add(key);
        const existing = key ? match.get(key) : undefined;
        normalized.push({ entity, row: rowNumber, existingId: existing?.id, action: existingImport ? 'skip' : existing ? 'update' : 'create' });
      } catch (error) { errors.push({ row: rowNumber, message: error.message }); }
    });
    const warnings = [];
    if (target === 'inventory' && normalized.some((item) => item.existingId)) warnings.push('Os SKUs existentes serão atualizados. A quantidade da planilha substituirá o saldo atual; não será somada.');
    if (target === 'customers' && normalized.some((item) => !item.entity.document)) warnings.push('Clientes sem CPF/CNPJ serão criados como novos registros.');
    if (sheet.formulaCells.length) warnings.push('Os resultados de fórmulas são os valores salvos no arquivo original.');
    if (existingImport) warnings.push('Este conteúdo e mapeamento já foram importados. Uma nova confirmação não alterará os registros.');
    return {
      workbook: publicWorkbook(row, data), target, sheet: sheet.name, headerRow, headers, mapping,
      rows: normalized.slice(0, 200).map((item) => ({ ...item.entity, _row: item.row, _action: item.action })),
      validCount: normalized.length, invalidCount: errors.length, emptyRows, errors: errors.slice(0, 200), warnings,
      previewTruncated: normalized.length > 200, errorsTruncated: errors.length > 200, alreadyImported: Boolean(existingImport),
      _normalized: normalized, _signature: signature, _existingImport: existingImport
    };
  }

  const publicPreview = (value) => {
    const { _normalized, _signature, _existingImport, ...result } = value;
    return result;
  };

  return {
    list() { return db.prepare('SELECT * FROM wb_workbooks ORDER BY created_at DESC').all().map((row) => publicWorkbook(row)); },
    state() { return { workbooks: db.prepare('SELECT * FROM wb_workbooks ORDER BY created_at DESC').all().map((row) => publicWorkbook(row)) }; },
    async upload(buffer, originalName) {
      const name = path.basename(originalName.replace(/\\/g, '/')).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 180) || 'planilha.xlsx';
      const data = await decodeWorkbook(buffer, name);
      const sha256 = digest(buffer);
      const existing = db.prepare('SELECT * FROM wb_workbooks WHERE sha256=? AND version=1 LIMIT 1').get(sha256);
      if (existing) return { workbook: publicWorkbook(existing), duplicate: true };
      const id = randomUUID(), originalPath = `${id}${path.extname(name).toLowerCase()}`;
      await mkdir(workbookDir, { recursive: true });
      await writeFile(path.join(workbookDir, originalPath), buffer, { flag: 'wx' });
      try {
        transaction(() => {
          db.prepare('INSERT INTO wb_workbooks(id,name,size,sha256,created_at,original_path,data_json) VALUES(?,?,?,?,?,?,?)').run(id, name, buffer.length, sha256, new Date().toISOString(), originalPath, JSON.stringify(data));
          store.addActivity('workbook', 'Planilha recebida', `${name}: ${data.sheets.length} aba(s).`);
        });
      } catch (error) { await unlink(path.join(workbookDir, originalPath)).catch(() => {}); throw error; }
      return { workbook: publicWorkbook(read(id).row, data), duplicate: false };
    },
    get(id, options = {}) {
      const { row, data } = read(id);
      const sheet = getSheet(data, options.sheet);
      const headerRow = integer(options.headerRow, sheet.headerRow, 0, Math.max(0, sheet.grid.length - 1), 'Linha do cabeçalho');
      const offset = integer(options.offset, 0, 0, WORKBOOK_LIMITS.rows, 'Offset');
      const limit = integer(options.limit, 200, 1, 1000, 'Limite');
      const headers = headersFor(sheet, headerRow);
      const rowCount = Math.max(0, sheet.grid.length - headerRow - 1);
      const rows = sheet.grid.slice(headerRow + 1 + offset, headerRow + 1 + offset + limit).map((values) => Array.from({ length: headers.length }, (_, index) => values[index] ?? null));
      return {
        workbook: publicWorkbook(row, data),
        sheet: { name: sheet.name, headers, rows, rowCount, columnCount: headers.length, headerRow, offset, limit,
          formulaCells: sheet.formulaCells.filter((cell) => cell.row > headerRow).map((cell) => ({ ...cell, row: cell.row - headerRow - 1, readOnly: true })),
          suggestedMapping: Object.fromEntries(Object.keys(targets).map((target) => [target, suggestMapping(headers, target)]))
        }
      };
    },
    preview(id, options) { return publicPreview(preview(id, options)); },
    import(id, options) {
      return transaction(() => {
        const checked = preview(id, options);
        if (checked.invalidCount) throw fail(`A importação tem ${checked.invalidCount} linha(s) inválida(s). Nenhum registro foi alterado.`, 422, { errors: checked.errors, invalidCount: checked.invalidCount, validCount: checked.validCount });
        if (!checked.validCount) throw fail('Não há registros válidos para importar.');
        if (checked._existingImport) return { imported: 0, updated: 0, skipped: checked.validCount, errors: [], alreadyImported: true };
        let imported = 0, updated = 0;
        for (const item of checked._normalized) {
          const existing = item.existingId ? store.get(checked.target, item.existingId) : null;
          store.save(checked.target, { ...(existing || {}), ...item.entity, source: `Planilha: ${checked.workbook.name}` }, item.existingId);
          if (item.existingId) updated++; else imported++;
        }
        const result = { imported, updated, skipped: 0, errors: [], alreadyImported: false };
        db.prepare('INSERT INTO wb_imports(signature,workbook_id,target,sheet,created_at,result_json) VALUES(?,?,?,?,?,?)').run(checked._signature, id, checked.target, checked.sheet, new Date().toISOString(), JSON.stringify(result));
        store.addActivity('import', 'Importação concluída', `${checked.workbook.name}: ${imported} criado(s), ${updated} atualizado(s) em ${checked.target}.`);
        return result;
      });
    },
    patchCell(id, options) {
      return transaction(() => {
        const { row, data } = read(id);
        const sheet = getSheet(data, options.sheet);
        const headerRow = integer(options.headerRow, sheet.headerRow, 0, Math.max(0, sheet.grid.length - 1), 'Linha do cabeçalho');
        const dataRow = integer(options.row, undefined, 0, Math.max(0, sheet.grid.length - headerRow - 2), 'Linha');
        const column = integer(options.column, undefined, 0, headersFor(sheet, headerRow).length - 1, 'Coluna');
        if (dataRow === undefined || column === undefined) throw fail('Informe linha e coluna.');
        const gridRow = headerRow + dataRow + 1;
        if (!sheet.grid[gridRow]) throw fail('Linha não encontrada.');
        if (sheet.formulaCells.some((cell) => cell.row === gridRow && cell.column === column)) throw fail('Células com fórmulas são somente leitura. Edite no Excel e importe o arquivo salvo.', 409);
        const value = options.value;
        if (!(value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)))) throw fail('O valor deve ser texto, número, booleano ou vazio.');
        if (typeof value === 'string' && value.length > 32767) throw fail('O texto excede o limite de uma célula do Excel.');
        sheet.grid[gridRow][column] = value;
        const edits = Object.assign(Object.create(null), JSON.parse(row.edits_json));
        edits[sheet.name] ||= {};
        edits[sheet.name][`${gridRow}:${column}`] = value;
        const needsRecalculation = data.sheets.some((entry) => entry.formulaCells.length) ? 1 : 0;
        db.prepare('UPDATE wb_workbooks SET data_json=?,edits_json=?,version=version+1,needs_recalculation=? WHERE id=?').run(JSON.stringify(data), JSON.stringify(edits), needsRecalculation, id);
        store.addActivity('workbook', 'Célula atualizada', `${row.name} · ${sheet.name} · linha ${gridRow + 1}, coluna ${column + 1}.`);
        return { workbook: publicWorkbook({ ...row, version: row.version + 1, needs_recalculation: needsRecalculation }, data), row: dataRow, column, value };
      });
    },
    async download(id, current = false) {
      const { row, data } = read(id);
      const original = await readFile(path.join(workbookDir, row.original_path));
      if (!current) return { buffer: original, name: row.name, type: row.original_path.endsWith('.csv') ? 'text/csv; charset=utf-8' : XLSX_MIME };
      const book = new ExcelJS.Workbook();
      if (row.original_path.endsWith('.xlsx')) {
        await book.xlsx.load(original);
        const edits = JSON.parse(row.edits_json);
        for (const [sheetName, values] of Object.entries(edits)) {
          const worksheet = book.getWorksheet(sheetName);
          for (const [coordinate, value] of Object.entries(values)) {
            const [r, c] = coordinate.split(':').map(Number);
            worksheet.getCell(r + 1, c + 1).value = value;
          }
        }
      } else {
        for (const sheet of data.sheets) book.addWorksheet(sheet.name).addRows(sheet.grid);
      }
      book.calcProperties.fullCalcOnLoad = true;
      return { buffer: Buffer.from(await book.xlsx.writeBuffer()), name: `${path.parse(row.name).name}-editado.xlsx`, type: XLSX_MIME };
    }
  };
}

const exportFields = {
  inventory: [['sku', 'Código'], ['name', 'Descrição'], ['quantity', 'Quantidade'], ['minQuantity', 'Estoque mínimo'], ['unit', 'Unidade'], ['cost', 'Custo'], ['salePrice', 'Preço de venda'], ['category', 'Categoria'], ['location', 'Localização'], ['supplier', 'Fornecedor']],
  customers: [['name', 'Nome'], ['document', 'CPF/CNPJ'], ['phone', 'Telefone'], ['email', 'E-mail']],
  records: [['date', 'Data'], ['description', 'Descrição'], ['amount', 'Valor'], ['type', 'Tipo'], ['category', 'Categoria'], ['source', 'Origem']],
  quotes: [['number', 'Orçamento'], ['customerId', 'Cliente ID'], ['vehicleId', 'Veículo ID'], ['status', 'Status'], ['total', 'Total'], ['discount', 'Desconto'], ['notes', 'Observações'], ['createdAt', 'Criado em']],
  orders: [['number', 'OS'], ['quoteId', 'Orçamento ID'], ['customerId', 'Cliente ID'], ['vehicleId', 'Veículo ID'], ['status', 'Status'], ['total', 'Total'], ['createdAt', 'Criado em']]
};

async function buildExport(store, collection, template = false) {
  const fields = exportFields[collection];
  if (!fields) throw fail('Coleção não disponível para exportação.');
  const book = new ExcelJS.Workbook();
  book.creator = 'Central da Oficina';
  const worksheet = book.addWorksheet(template ? 'Estoque' : collection, { views: [{ state: 'frozen', ySplit: 1 }] });
  worksheet.columns = fields.map(([key, header]) => ({ key, header, width: key === 'name' || key === 'description' ? 38 : 20 }));
  if (!template) store.list(collection).forEach((item) => {
    const result = {};
    for (const [key] of fields) result[key] = item[key] ?? '';
    worksheet.addRow(result);
  });
  worksheet.getRow(1).eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF173932' } };
  });
  worksheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(worksheet.rowCount, 1), column: fields.length } };
  for (const [key] of fields) {
    if (['cost', 'salePrice', 'amount', 'total', 'discount'].includes(key)) worksheet.getColumn(key).numFmt = '"R$" #,##0.00';
  }
  if (template) {
    const instructions = book.addWorksheet('Como preencher');
    instructions.addRows([
      ['Modelo de estoque'], ['Preencha a aba Estoque e importe na Central da Oficina.'],
      ['Obrigatórios: Código, Descrição, Quantidade.'], ['A quantidade substitui o saldo atual de um código existente.'],
      ['Use códigos únicos. Não repita a mesma peça em duas linhas.'], ['Valores numéricos podem usar vírgula decimal.'],
      ['Não inclua fórmulas, macros ou vínculos externos.']
    ]);
    instructions.getColumn(1).width = 85;
  }
  return Buffer.from(await book.xlsx.writeBuffer());
}

function respondError(res, error, fileLimitMb = 20) {
  const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : error.status || (error instanceof multer.MulterError ? 400 : 500);
  const message = error.code === 'LIMIT_FILE_SIZE' ? `O limite por arquivo é ${fileLimitMb} MB.` : status < 500 ? error.message : 'Não foi possível processar a planilha.';
  return res.status(status).json({ error: message, ...(error.errors ? { errors: error.errors } : {}), ...(error.invalidCount !== undefined ? { invalidCount: error.invalidCount, validCount: error.validCount } : {}), ...(error.missingFields ? { missingFields: error.missingFields } : {}) });
}

export function registerWorkbookRoutes(app, store, dataDir, { cloud = false } = {}) {
  const fileLimitMb = cloud ? 3 : 20;
  const service = createWorkbookService(store, dataDir);
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: fileLimitMb * 1024 * 1024, files: 1, fields: 5 } }).single('file');
  const route = (fn) => async (req, res) => { try { await fn(req, res); } catch (error) { respondError(res, error, fileLimitMb); } };
  app.get('/api/workbooks', route((req, res) => res.json({ workbooks: service.list() })));
  app.get('/api/workbooks/templates/inventory', route(async (req, res) => res.type(XLSX_MIME).attachment('modelo-estoque.xlsx').send(await buildExport(store, 'inventory', true))));
  app.get('/api/workbooks/export/:collection', route(async (req, res) => res.type(XLSX_MIME).attachment(`${req.params.collection}.xlsx`).send(await buildExport(store, req.params.collection))));
  app.post('/api/workbooks', (req, res) => {
    upload(req, res, async (error) => {
      if (error) return respondError(res, error, fileLimitMb);
      if (!req.file) return res.status(400).json({ error: 'Selecione um arquivo XLSX ou CSV.' });
      try { res.status(201).json(await service.upload(req.file.buffer, req.file.originalname)); } catch (failure) { respondError(res, failure, fileLimitMb); }
    });
  });
  app.get('/api/workbooks/:id/download', route(async (req, res) => {
    const file = await service.download(req.params.id, req.query.version === 'current');
    res.type(file.type).attachment(file.name).send(file.buffer);
  }));
  app.get('/api/workbooks/:id', route((req, res) => res.json(service.get(req.params.id, req.query))));
  app.patch('/api/workbooks/:id/cell', route((req, res) => res.json(service.patchCell(req.params.id, req.body || {}))));
  app.post('/api/workbooks/:id/preview', route((req, res) => res.json(service.preview(req.params.id, req.body || {}))));
  app.post('/api/workbooks/:id/import', route((req, res) => res.json(service.import(req.params.id, req.body || {}))));
  return service;
}

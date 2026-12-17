import ExcelJS from 'exceljs';
import multer from 'multer';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import path from 'node:path';

export const WORKBOOK_LIMITS = { bytes: 20 * 1024 * 1024, rows: 20000, columns: 100, sheets: 30, cells: 2000000, versions: 20 };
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
  const definition = Object.hasOwn(targets, target) && targets[target];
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

const columnCount = (sheet) => Math.max(sheet.columnCount || 0, 0, ...sheet.grid.map((row) => row.length));
const hasFormulas = (data) => data.sheets.some((sheet) => sheet.formulaCells.length > 0);

function headersFor(sheet, headerRow) {
  const columns = columnCount(sheet);
  return Array.from({ length: columns }, (_, index) => blank(sheet.grid[headerRow]?.[index]) ? `Coluna ${index + 1}` : String(sheet.grid[headerRow][index]));
}

export function workbookAccessCategory(data) {
  if (data.accessCategory === 'financial') return 'financial';
  return data.sheets.some((sheet) => {
    if (sheet.template === 'records') return true;
    const mapping = suggestMapping(headersFor(sheet, sheet.headerRow), 'records');
    return targets.records.required.every((field) => mapping[field] !== undefined);
  }) ? 'financial' : 'general';
}

function validateCellValue(value) {
  if (!(value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)))) throw fail('O valor deve ser texto, número, booleano ou vazio.');
  if (typeof value === 'string' && value.length > 32767) throw fail('O texto excede o limite de uma célula do Excel.');
  return value;
}

function sheetName(value, otherSheets = [], currentName) {
  if (typeof value !== 'string') throw fail('Informe o nome da aba.');
  const name = value.trim();
  if (!name || name.length > 31 || /[\\/?*\[\]:\u0000-\u001f\u007f]/.test(name) || /^'|'$/.test(name)) throw fail('Use um nome de aba de 1 a 31 caracteres, sem \\, /, ?, *, [, ], : ou apóstrofo nas extremidades.');
  if (otherSheets.some((sheet) => sheet.name !== currentName && sheet.name.toLocaleLowerCase('pt-BR') === name.toLocaleLowerCase('pt-BR'))) throw fail('Já existe uma aba com esse nome.', 409);
  return name;
}

function checkWorkbook(data) {
  if (!data.sheets.length || data.sheets.length > WORKBOOK_LIMITS.sheets) throw fail('A pasta deve ter de 1 a 30 abas.');
  let cells = 0;
  for (const sheet of data.sheets) {
    checkGrid(sheet.grid, sheet.name);
    if (columnCount(sheet) > WORKBOOK_LIMITS.columns) throw fail(`A aba “${sheet.name}” excede 100 colunas.`);
    cells += sheet.grid.length * columnCount(sheet);
  }
  if (cells > WORKBOOK_LIMITS.cells) throw fail('A pasta de trabalho excede dois milhões de células. Divida o arquivo.');
}

function makeSheet(options = {}, otherSheets = []) {
  const template = options.template ?? 'blank';
  if (template !== 'blank' && !Object.hasOwn(targets, template)) throw fail('Modelo de planilha inválido.');
  const count = integer(options.columns, 4, 1, WORKBOOK_LIMITS.columns, 'Quantidade de colunas');
  let headers = template === 'blank' ? Array.from({ length: count }, (_, i) => `Coluna ${i + 1}`) : exportFields[template].filter(([key]) => key !== 'source').map(([, label]) => label);
  if (options.headers !== undefined) {
    if (!Array.isArray(options.headers) || !options.headers.length || options.headers.length > WORKBOOK_LIMITS.columns) throw fail('Informe de 1 a 100 cabeçalhos.');
    headers = options.headers.map((value, index) => {
      if (typeof value !== 'string' || value.length > 250) throw fail('Os cabeçalhos devem ser textos de até 250 caracteres.');
      return value.trim() || `Coluna ${index + 1}`;
    });
  }
  const rows = integer(options.rows, 10, 0, WORKBOOK_LIMITS.rows, 'Quantidade de linhas');
  const defaults = { blank: 'Planilha 1', inventory: 'Estoque', customers: 'Clientes', records: 'Registros' };
  const name = sheetName(options.sheetName ?? options.name ?? defaults[template], otherSheets);
  return { name, template, sourceName: null, grid: [headers, ...Array.from({ length: rows }, () => Array(headers.length).fill(null))], headerRow: 0, columnCount: headers.length, formulaCells: [] };
}

// All strings are assigned as strings, including =, +, - and @ prefixes. They
// are never converted to formula objects when exporting a cell editor value.
async function gridWorkbook(data) {
  const book = new ExcelJS.Workbook();
  book.creator = 'Central da Oficina';
  for (const sheet of data.sheets) {
    const worksheet = book.addWorksheet(sheet.name, { views: [{ state: 'frozen', ySplit: sheet.headerRow + 1 }] });
    worksheet.columns = Array.from({ length: columnCount(sheet) }, () => ({ width: 22 }));
    worksheet.addRows(sheet.grid);
    worksheet.getRow(sheet.headerRow + 1).eachCell((cell) => {
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF262A32' } };
    });
    for (const formula of sheet.formulaCells) {
      const result = sheet.grid[formula.row]?.[formula.column];
      worksheet.getCell(formula.row + 1, formula.column + 1).value = { formula: formula.formula, ...(formula.cached && result !== null && result !== undefined ? { result } : {}) };
    }
  }
  book.calcProperties.fullCalcOnLoad = true;
  return book;
}

function publicWorkbook(row, data) {
  const content = data || JSON.parse(row.data_json);
  return {
    id: row.id, name: row.name, size: row.size, createdAt: row.created_at, updatedAt: row.updated_at || row.created_at, version: row.version,
    source: row.source || 'upload', historyLimit: WORKBOOK_LIMITS.versions,
    accessCategory: workbookAccessCategory(content),
    needsRecalculation: Boolean(row.needs_recalculation),
    structureLocked: hasFormulas(content),
    structureWarning: hasFormulas(content) ? 'Esta pasta contém fórmulas. Para inserir ou remover linhas e colunas ou renomear abas, use o Excel para preservar as referências. Aqui você pode editar valores comuns e criar abas.' : null,
    layoutWarning: row.editor_mode === 'grid' && row.source !== 'created' ? 'A cópia editada preserva células e abas. Após alterações de estrutura, estilos avançados, gráficos e mesclagens do original não são reproduzidos. O original continua disponível.' : null,
    sheets: content.sheets.map((sheet) => ({ name: sheet.name, rowCount: Math.max(0, sheet.grid.length - sheet.headerRow - 1), columnCount: columnCount(sheet), headerRow: sheet.headerRow, formulaCount: sheet.formulaCells.length })),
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
  ); CREATE TABLE IF NOT EXISTS wb_versions (
    workbook_id TEXT NOT NULL, version INTEGER NOT NULL, saved_at TEXT NOT NULL,
    description TEXT NOT NULL, data_json TEXT NOT NULL, edits_json TEXT NOT NULL,
    needs_recalculation INTEGER NOT NULL DEFAULT 0, editor_mode TEXT NOT NULL DEFAULT 'original',
    PRIMARY KEY(workbook_id,version)
  );`);
  const transaction = (fn) => store.transaction(fn);
  // Additive, repeatable migrations preserve existing uploads and import hashes.
  transaction(() => {
    const columns = new Set(db.prepare('PRAGMA table_info(wb_workbooks)').all().map((column) => column.name));
    for (const [name, definition] of [['source', "TEXT NOT NULL DEFAULT 'upload'"], ['updated_at', "TEXT NOT NULL DEFAULT ''"], ['editor_mode', "TEXT NOT NULL DEFAULT 'original'"]]) {
      if (!columns.has(name)) db.exec(`ALTER TABLE wb_workbooks ADD COLUMN ${name} ${definition}`);
    }
    const imports = new Set(db.prepare('PRAGMA table_info(wb_imports)').all().map((column) => column.name));
    if (!imports.has('content_signature')) db.exec("ALTER TABLE wb_imports ADD COLUMN content_signature TEXT NOT NULL DEFAULT ''");
    db.exec('CREATE INDEX IF NOT EXISTS wb_imports_content ON wb_imports(content_signature)');
    db.exec(`INSERT OR IGNORE INTO wb_versions(workbook_id,version,saved_at,description,data_json,edits_json,needs_recalculation,editor_mode)
      SELECT id,version,CASE WHEN updated_at='' THEN created_at ELSE updated_at END,'Versão existente',data_json,edits_json,needs_recalculation,editor_mode FROM wb_workbooks`);
  });
  const workbookDir = path.join(dataDir, 'workbooks');
  const read = (id) => {
    const row = db.prepare('SELECT * FROM wb_workbooks WHERE id=?').get(id);
    if (!row) throw fail('Planilha não encontrada.', 404);
    return { row, data: JSON.parse(row.data_json) };
  };
  const getSheet = (data, name) => {
    const sheet = name ? data.sheets.find((entry) => entry.name === name) : data.sheets[0];
    if (!sheet) throw fail('Aba não encontrada. Atualize a planilha para ver as abas atuais.', 404);
    return sheet;
  };
  const checkVersion = (row, options, required = true) => {
    if (options.expectedVersion === undefined && !required) return;
    const expected = integer(options.expectedVersion, undefined, 1, Number.MAX_SAFE_INTEGER, 'Versão esperada');
    if (expected === undefined) throw fail('Informe expectedVersion para salvar sem sobrescrever outra edição.', 428, { code: 'VERSION_REQUIRED', currentVersion: row.version });
    if (expected !== row.version) throw fail(`A planilha mudou em outra sessão (versão ${row.version}). Atualize e revise sua alteração antes de salvar.`, 409, { code: 'VERSION_CONFLICT', currentVersion: row.version });
  };
  const saveSnapshot = (row, description) => {
    db.prepare('INSERT INTO wb_versions(workbook_id,version,saved_at,description,data_json,edits_json,needs_recalculation,editor_mode) VALUES(?,?,?,?,?,?,?,?)').run(row.id, row.version, row.updated_at || row.created_at, description, row.data_json, row.edits_json, row.needs_recalculation, row.editor_mode);
    db.prepare('DELETE FROM wb_versions WHERE workbook_id=? AND version NOT IN (SELECT version FROM wb_versions WHERE workbook_id=? ORDER BY version DESC LIMIT ?)').run(row.id, row.id, WORKBOOK_LIMITS.versions);
  };
  const saveMutation = (row, data, edits, { description, mode = row.editor_mode, invalidateFormulas = true } = {}) => {
    checkWorkbook(data);
    data.accessCategory = workbookAccessCategory(data);
    const next = { ...row, version: row.version + 1, updated_at: new Date().toISOString(), data_json: JSON.stringify(data), edits_json: JSON.stringify(edits), editor_mode: mode, needs_recalculation: row.needs_recalculation || (invalidateFormulas && hasFormulas(data) ? 1 : 0) };
    const result = db.prepare('UPDATE wb_workbooks SET data_json=?,edits_json=?,version=?,updated_at=?,needs_recalculation=?,editor_mode=? WHERE id=? AND version=?').run(next.data_json, next.edits_json, next.version, next.updated_at, next.needs_recalculation, next.editor_mode, row.id, row.version);
    if (result.changes !== 1) throw fail('A planilha foi alterada. Atualize antes de salvar.', 409, { code: 'VERSION_CONFLICT' });
    saveSnapshot(next, description);
    store.addActivity('workbook', description, `${row.name} · versão ${next.version}.`);
    return publicWorkbook(next, data);
  };
  const readEdits = (row) => {
    const result = Object.create(null);
    for (const [name, cells] of Object.entries(JSON.parse(row.edits_json))) result[name] = Object.assign(Object.create(null), cells);
    return result;
  };
  const recordEdit = (edits, sheet, row, column, value) => {
    if (!Object.hasOwn(edits, sheet.name)) edits[sheet.name] = Object.create(null);
    edits[sheet.name][`${row}:${column}`] = value;
  };
  async function persistNew(data, buffer, name, source) {
    checkWorkbook(data);
    data.accessCategory = workbookAccessCategory(data);
    const id = randomUUID(), originalPath = `${id}${path.extname(name).toLowerCase()}`;
    const createdAt = new Date().toISOString();
    await mkdir(workbookDir, { recursive: true });
    await writeFile(path.join(workbookDir, originalPath), buffer, { flag: 'wx' });
    try {
      transaction(() => {
        const row = { id, name, size: buffer.length, sha256: digest(buffer), created_at: createdAt, updated_at: createdAt, version: 1, original_path: originalPath, data_json: JSON.stringify(data), edits_json: '{}', needs_recalculation: 0, source, editor_mode: source === 'created' ? 'grid' : 'original' };
        db.prepare('INSERT INTO wb_workbooks(id,name,size,sha256,created_at,updated_at,original_path,data_json,source,editor_mode) VALUES(?,?,?,?,?,?,?,?,?,?)').run(row.id, row.name, row.size, row.sha256, row.created_at, row.updated_at, row.original_path, row.data_json, row.source, row.editor_mode);
        saveSnapshot(row, source === 'created' ? 'Planilha criada' : 'Arquivo recebido');
        store.addActivity('workbook', source === 'created' ? 'Planilha criada' : 'Planilha recebida', `${name}: ${data.sheets.length} aba(s).`);
      });
    } catch (error) { await unlink(path.join(workbookDir, originalPath)).catch(() => {}); throw error; }
    return { workbook: publicWorkbook(read(id).row, data), duplicate: false };
  }

  function preview(id, options = {}) {
    const { row, data } = read(id);
    checkVersion(row, options, false);
    const sheet = getSheet(data, options.sheet);
    const headerRow = integer(options.headerRow, sheet.headerRow, 0, Math.max(0, sheet.grid.length - 1), 'Linha do cabeçalho');
    const target = options.target || 'inventory';
    const definition = Object.hasOwn(targets, target) && targets[target];
    if (!definition) throw fail('Destino de importação inválido.');
    const branchId = target === 'inventory' ? (store.validateBranch ? store.validateBranch(options.branchId || 'main') : String(options.branchId || 'main')) : undefined;
    const headers = headersFor(sheet, headerRow);
    const rawMapping = options.mapping || suggestMapping(headers, target);
    if (!rawMapping || typeof rawMapping !== 'object' || Array.isArray(rawMapping)) throw fail('Mapeamento inválido.');
    const mapping = {};
    for (const field of Object.keys(definition.fields)) {
      if (Object.hasOwn(rawMapping, field) && rawMapping[field] !== undefined && rawMapping[field] !== null && rawMapping[field] !== '' && rawMapping[field] !== -1) mapping[field] = integer(rawMapping[field], undefined, 0, headers.length - 1, `Coluna ${field}`);
    }
    const missing = definition.required.filter((field) => mapping[field] === undefined);
    if (missing.length) throw fail(`Mapeie os campos obrigatórios: ${missing.join(', ')}.`, 400, { missingFields: missing });
    const formulaColumns = new Set(Object.values(mapping));
    if (row.needs_recalculation && sheet.formulaCells.some((cell) => cell.row > headerRow && formulaColumns.has(cell.column))) throw fail('Há fórmulas potencialmente desatualizadas nos campos mapeados. Abra a cópia editada no Excel, recalcule, salve e importe esse novo arquivo.');
    if (sheet.formulaCells.some((cell) => cell.row > headerRow && formulaColumns.has(cell.column) && !cell.cached)) throw fail('Uma fórmula mapeada não possui resultado salvo. Abra o arquivo no Excel, recalcule e envie a versão salva.');
    // Preserve the original default/main hash for installations with prior imports.
    const signatureFor = (name) => digest(JSON.stringify({ target, sheet: name, headerRow, mapping, grid: sheet.grid, ...(branchId && branchId !== 'main' ? { branchId } : {}) }));
    const signature = signatureFor(sheet.name);
    const originalSignature = signatureFor(sheet.importName || sheet.sourceName || sheet.name);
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
        const currentQuantity = target === 'inventory' && existing ? (store.branchStock ? store.branchStock(existing.id, branchId) : existing.quantity) : undefined;
        if (target === 'inventory' && existing && store.inventoryAvailability && entity.quantity < store.inventoryAvailability(existing.id, undefined, branchId).reservedQuantity) throw fail('A quantidade está abaixo do saldo reservado na filial.');
        normalized.push({ entity, row: rowNumber, existingId: existing?.id, existingUpdatedAt: existing?.updatedAt, currentQuantity });
      } catch (error) { errors.push({ row: rowNumber, message: error.message }); }
    });
    // An unchanged set of mapped values stays idempotent after a sheet rename,
    // header edit or blank row insertion. Source filenames do not identify data.
    const contentSignature = digest(JSON.stringify({ target, branchId, rows: normalized.map(({ entity }) => Object.fromEntries(Object.entries(entity).filter(([key]) => key !== 'source'))) }));
    const existingImport = db.prepare('SELECT * FROM wb_imports WHERE signature=? OR signature=? OR content_signature=? LIMIT 1').get(signature, originalSignature, contentSignature);
    const warnings = [];
    if (target === 'inventory' && normalized.some((item) => item.existingId)) warnings.push('Os SKUs existentes serão atualizados na filial selecionada. A quantidade da planilha substituirá o saldo dessa filial; não será somada. As outras filiais serão preservadas.');
    if (target === 'customers' && normalized.some((item) => !item.entity.document)) warnings.push('Clientes sem CPF/CNPJ serão criados como novos registros.');
    if (sheet.formulaCells.length) warnings.push('Os resultados de fórmulas são os valores salvos no arquivo original.');
    if (existingImport) warnings.push('Este conteúdo já foi importado. Uma nova confirmação não alterará os registros.');
    const previewToken = digest(JSON.stringify({ version: row.version, signature, contentSignature, existingImport: Boolean(existingImport), existing: normalized.map((item) => [item.existingId || null, item.existingUpdatedAt || null, item.currentQuantity ?? null]) }));
    return {
      workbook: publicWorkbook(row, data), target, ...(branchId ? { branchId } : {}), sheet: sheet.name, headerRow, headers, mapping, previewToken,
      rows: normalized.slice(0, 200).map((item) => ({ ...item.entity, _row: item.row, _action: existingImport ? 'skip' : item.existingId ? 'update' : 'create', ...(item.currentQuantity !== undefined ? { _currentQuantity: item.currentQuantity } : {}) })),
      validCount: normalized.length, invalidCount: errors.length, emptyRows, errors: errors.slice(0, 200), warnings,
      previewTruncated: normalized.length > 200, errorsTruncated: errors.length > 200, alreadyImported: Boolean(existingImport),
      _normalized: normalized, _signature: signature, _contentSignature: contentSignature, _existingImport: existingImport
    };
  }
  const publicPreview = (value) => {
    const { _normalized, _signature, _contentSignature, _existingImport, ...result } = value;
    return result;
  };

  return {
    list() { return db.prepare('SELECT * FROM wb_workbooks ORDER BY created_at DESC').all().map((row) => publicWorkbook(row)); },
    state() { return { workbooks: db.prepare('SELECT * FROM wb_workbooks ORDER BY created_at DESC').all().map((row) => publicWorkbook(row)) }; },
    async upload(buffer, originalName, { allowedAccessCategory } = {}) {
      const name = path.basename(String(originalName || '').replace(/\\/g, '/')).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 180) || 'planilha.xlsx';
      const data = await decodeWorkbook(buffer, name);
      if (allowedAccessCategory === 'general' && workbookAccessCategory(data) === 'financial') throw fail('Seu perfil não permite carregar planilhas financeiras.', 403);
      const existing = db.prepare('SELECT * FROM wb_workbooks WHERE sha256=? AND version=1 LIMIT 1').get(digest(buffer));
      if (allowedAccessCategory === 'general' && existing && (publicWorkbook(existing).accessCategory === 'financial' || db.prepare("SELECT 1 FROM wb_imports WHERE workbook_id=? AND target='records' LIMIT 1").get(existing.id))) throw fail('Seu perfil não permite acessar esta planilha financeira.', 403);
      if (existing) return { workbook: publicWorkbook(existing), duplicate: true };
      for (const sheet of data.sheets) { sheet.sourceName = sheet.name; sheet.columnCount = columnCount(sheet); }
      return persistNew(data, buffer, name, 'upload');
    },
    async create(options = {}) {
      if (typeof options.name !== 'string' || !options.name.trim() || options.name.trim().length > 150 || /[\\/\u0000-\u001f\u007f]/.test(options.name)) throw fail('Informe um nome de planilha de até 150 caracteres, sem barras.');
      const name = `${options.name.trim().replace(/\.(xlsx|csv)$/i, '')}.xlsx`;
      const sheet = makeSheet({ ...options, name: undefined });
      const data = { sheets: [sheet] };
      const book = await gridWorkbook(data);
      return persistNew(data, Buffer.from(await book.xlsx.writeBuffer()), name, 'created');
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
          formulaHeaders: sheet.formulaCells.filter((cell) => cell.row === headerRow).map((cell) => cell.column),
          suggestedMapping: Object.fromEntries(Object.keys(targets).map((target) => [target, suggestMapping(headers, target)]))
        }
      };
    },
    versions(id) {
      const { row } = read(id);
      return { currentVersion: row.version, historyLimit: WORKBOOK_LIMITS.versions, versions: db.prepare('SELECT version,saved_at AS savedAt,description,needs_recalculation AS needsRecalculation FROM wb_versions WHERE workbook_id=? ORDER BY version DESC').all(id).map((entry) => ({ ...entry, needsRecalculation: Boolean(entry.needsRecalculation) })) };
    },
    preview(id, options) { return publicPreview(preview(id, options)); },
    import(id, options = {}) {
      return transaction(() => {
        const checked = preview(id, options);
        if (checked.invalidCount) throw fail(`A importação tem ${checked.invalidCount} linha(s) inválida(s). Nenhum registro foi alterado.`, 422, { errors: checked.errors, invalidCount: checked.invalidCount, validCount: checked.validCount });
        if (!checked.validCount) throw fail('Não há registros válidos para importar.');
        if (checked._existingImport) return { imported: 0, updated: 0, skipped: checked.validCount, errors: [], alreadyImported: true };
        if (options.previewToken && options.previewToken !== checked.previewToken) throw fail('A planilha ou os registros mudaram desde a prévia. Valide novamente antes de importar.', 409, { code: 'PREVIEW_CHANGED' });
        let imported = 0, updated = 0;
        for (const item of checked._normalized) {
          store.save(checked.target, { ...item.entity, source: `Planilha: ${checked.workbook.name}`, ...(checked.target === 'inventory' ? { branchId: checked.branchId } : {}) }, item.existingId);
          if (item.existingId) updated++; else imported++;
        }
        const result = { imported, updated, skipped: 0, errors: [], alreadyImported: false };
        db.prepare('INSERT INTO wb_imports(signature,content_signature,workbook_id,target,sheet,created_at,result_json) VALUES(?,?,?,?,?,?,?)').run(checked._signature, checked._contentSignature, id, checked.target, checked.sheet, new Date().toISOString(), JSON.stringify(result));
        store.addActivity('import', 'Importação concluída', `${checked.workbook.name}: ${imported} criado(s), ${updated} atualizado(s) em ${checked.target}${checked.branchId ? ` · filial ${checked.branchId}` : ''}.`);
        return result;
      });
    },
    patchCell(id, options = {}) {
      return transaction(() => {
        const { row, data } = read(id);
        checkVersion(row, options);
        const sheet = getSheet(data, options.sheet);
        const headerRow = integer(options.headerRow, sheet.headerRow, 0, Math.max(0, sheet.grid.length - 1), 'Linha do cabeçalho');
        const dataRow = integer(options.row, undefined, 0, Math.max(0, sheet.grid.length - headerRow - 2), 'Linha');
        const column = integer(options.column, undefined, 0, columnCount(sheet) - 1, 'Coluna');
        if (dataRow === undefined || column === undefined) throw fail('Informe linha e coluna.');
        const gridRow = headerRow + dataRow + 1;
        if (!sheet.grid[gridRow]) throw fail('Linha não encontrada.');
        if (sheet.formulaCells.some((cell) => cell.row === gridRow && cell.column === column)) throw fail('Células com fórmulas são somente leitura. Edite no Excel e importe o arquivo salvo.', 409);
        const value = validateCellValue(options.value);
        if ((sheet.grid[gridRow][column] ?? null) === value) return { workbook: publicWorkbook(row, data), sheet: sheet.name, row: dataRow, column, value, unchanged: true };
        sheet.grid[gridRow][column] = value;
        const edits = readEdits(row);
        recordEdit(edits, sheet, gridRow, column, value);
        return { workbook: saveMutation(row, data, edits, { description: 'Célula atualizada' }), sheet: sheet.name, row: dataRow, column, value };
      });
    },
    patchCells(id, options = {}) {
      return transaction(() => {
        const {row,data}=read(id);checkVersion(row,options);const sheet=getSheet(data,options.sheet);
        const headerRow=integer(options.headerRow,sheet.headerRow,0,Math.max(0,sheet.grid.length-1),'Cabeçalho');
        if(!Array.isArray(options.cells)||!options.cells.length||options.cells.length>5000)throw fail('Cole entre 1 e 5.000 células por operação.');
        const seen=new Set(),cells=options.cells.map(cell=>{if(!cell||typeof cell!=='object')throw fail('Célula inválida.');const r=integer(cell.row,undefined,0,WORKBOOK_LIMITS.rows-1,'Linha'),c=integer(cell.column,undefined,0,WORKBOOK_LIMITS.columns-1,'Coluna');if(r===undefined||c===undefined)throw fail('Informe linha e coluna.');const key=r+':'+c;if(seen.has(key))throw fail('Uma célula foi enviada duas vezes.');seen.add(key);if(sheet.formulaCells.some(formula=>formula.row===headerRow+r+1&&formula.column===c))throw fail('A seleção contém uma fórmula. Nenhuma célula foi alterada.',409);return{row:r,column:c,value:validateCellValue(cell.value)};});
        const maxRow=Math.max(...cells.map(cell=>cell.row))+headerRow+1,maxColumn=Math.max(...cells.map(cell=>cell.column));
        if(maxRow>WORKBOOK_LIMITS.rows)throw fail('A colagem excede o limite de linhas.');
        const extendsGrid=maxRow>=sheet.grid.length||maxColumn>=columnCount(sheet);
        if(extendsGrid&&hasFormulas(data))throw fail('Adicione linhas/colunas no Excel antes de colar além dos limites de uma pasta com fórmulas.',409);
        const oldColumns=columnCount(sheet),columns=Math.max(oldColumns,maxColumn+1),edits=readEdits(row);
        if(extendsGrid){while(sheet.grid.length<=maxRow)sheet.grid.push(Array(columns).fill(null));sheet.grid=sheet.grid.map(values=>Array.from({length:columns},(_,c)=>values[c]??null));for(let c=oldColumns;c<columns;c++)sheet.grid[headerRow][c]='Coluna '+(c+1);sheet.columnCount=columns;}
        for(const cell of cells){const r=headerRow+cell.row+1;sheet.grid[r][cell.column]=cell.value;recordEdit(edits,sheet,r,cell.column,cell.value);}
        return {workbook:saveMutation(row,data,edits,{description:cells.length+' células coladas',...(extendsGrid?{mode:'grid'}:{})}),sheet:sheet.name,updatedCells:cells.length};
      });
    },
    structure(id, options = {}) {
      return transaction(() => {
        const { row, data } = read(id);
        checkVersion(row, options);
        const action = options.action;
        const allowed = ['insertRows', 'deleteRows', 'insertColumns', 'deleteColumns', 'addSheet', 'renameSheet', 'deleteSheet', 'renameHeader', 'setHeaderRow'];
        if (!allowed.includes(action)) throw fail('Operação de planilha inválida.');
        if (hasFormulas(data) && ['insertRows', 'deleteRows', 'insertColumns', 'deleteColumns', 'renameSheet', 'deleteSheet'].includes(action)) throw fail('Esta pasta contém fórmulas. Faça alterações de linhas, colunas e nomes de abas no Excel para preservar as referências. Valores comuns e novas abas podem ser editados aqui.', 409, { code: 'FORMULA_STRUCTURE_LOCKED' });
        const edits = readEdits(row);
        let sheet = action === 'addSheet' ? null : getSheet(data, options.sheet);
        let mode = row.editor_mode, description = '', focusRow, focusColumn;
        if (sheet) {
          if (!sheet.grid.length) sheet.grid = [[]];
          sheet.columnCount = columnCount(sheet);
        }
        if (action === 'addSheet') {
          if (data.sheets.length >= WORKBOOK_LIMITS.sheets) throw fail('O limite é 30 abas por arquivo.');
          sheet = makeSheet({ ...options, sheetName: options.name }, data.sheets);
          data.sheets.push(sheet);
          description = `Aba “${sheet.name}” criada`;
        } else if (action === 'renameSheet') {
          const name = sheetName(options.name, data.sheets, sheet.name);
          if (name === sheet.name) return { workbook: publicWorkbook(row, data), sheet: sheet.name, unchanged: true };
          sheet.importName ||= sheet.name;
          sheet.sourceName ??= sheet.name;
          const oldName = sheet.name;
          sheet.name = name;
          if (Object.hasOwn(edits, oldName)) { edits[name] = edits[oldName]; delete edits[oldName]; }
          mode = 'grid'; description = `Aba renomeada para “${name}”`;
        } else if (action === 'deleteSheet') {
          if (data.sheets.length <= 1) throw fail('Mantenha pelo menos uma aba na planilha.');
          const removed = sheet.name;
          data.sheets = data.sheets.filter((entry) => entry !== sheet);
          delete edits[removed]; sheet = data.sheets[0];
          mode = 'grid'; description = `Aba “${removed}” removida`;
        } else if (action === 'setHeaderRow') {
          const index = integer(options.headerRow, undefined, 0, sheet.grid.length - 1, 'Linha do cabeçalho');
          if (index === undefined) throw fail('Informe a linha do cabeçalho.');
          if (index === sheet.headerRow) return { workbook: publicWorkbook(row, data), sheet: sheet.name, unchanged: true };
          sheet.headerRow = index;
          description = 'Linha de cabeçalho definida';
        } else if (action === 'renameHeader') {
          const index = integer(options.index, undefined, 0, columnCount(sheet) - 1, 'Coluna');
          if (index === undefined || typeof options.name !== 'string' || !options.name.trim() || options.name.length > 250) throw fail('Informe a coluna e um cabeçalho de até 250 caracteres.');
          if (sheet.formulaCells.some((cell) => cell.row === sheet.headerRow && cell.column === index)) throw fail('Esse cabeçalho contém uma fórmula e é somente leitura.', 409);
          sheet.grid[sheet.headerRow][index] = options.name.trim();
          recordEdit(edits, sheet, sheet.headerRow, index, options.name.trim());
          focusColumn = index; description = 'Cabeçalho atualizado';
        } else if (action === 'insertRows' || action === 'deleteRows') {
          const count = integer(options.count, 1, 1, WORKBOOK_LIMITS.rows, 'Quantidade de linhas');
          const rows = Math.max(0, sheet.grid.length - sheet.headerRow - 1);
          const index = integer(options.index, action === 'insertRows' ? rows : undefined, 0, action === 'insertRows' ? rows : rows - 1, 'Linha');
          if (index === undefined) throw fail('Selecione a linha.');
          if (action === 'insertRows') {
            if (sheet.grid.length + count > WORKBOOK_LIMITS.rows + 1) throw fail('O limite é 20.000 linhas e um cabeçalho por aba.');
            sheet.grid.splice(sheet.headerRow + 1 + index, 0, ...Array.from({ length: count }, () => Array(columnCount(sheet)).fill(null)));
            focusRow = index; description = count === 1 ? 'Linha adicionada' : `${count} linhas adicionadas`;
          } else {
            if (index + count > rows) throw fail('O intervalo excede as linhas da aba.');
            sheet.grid.splice(sheet.headerRow + 1 + index, count);
            focusRow = Math.max(0, Math.min(index, rows - count - 1)); description = count === 1 ? 'Linha removida' : `${count} linhas removidas`;
          }
          mode = 'grid';
        } else {
          const columns = columnCount(sheet);
          const count = integer(options.count, Array.isArray(options.headers) ? options.headers.length : 1, 1, WORKBOOK_LIMITS.columns, 'Quantidade de colunas');
          const index = integer(options.index, action === 'insertColumns' ? columns : undefined, 0, action === 'insertColumns' ? columns : columns - 1, 'Coluna');
          if (index === undefined) throw fail('Selecione a coluna.');
          if (action === 'insertColumns') {
            if (columns + count > WORKBOOK_LIMITS.columns) throw fail('O limite é 100 colunas por aba.');
            if (options.headers !== undefined && (!Array.isArray(options.headers) || options.headers.length !== count || options.headers.some((header) => typeof header !== 'string' || header.length > 250))) throw fail('Informe um cabeçalho de até 250 caracteres por coluna.');
            const headers = Array.from({ length: count }, (_, i) => options.headers?.[i]?.trim() || `Coluna ${index + i + 1}`);
            sheet.grid = sheet.grid.map((values, r) => {
              const cells = Array.from({ length: columns }, (_, c) => values[c] ?? null);
              cells.splice(index, 0, ...(r === sheet.headerRow ? headers : Array(count).fill(null)));
              return cells;
            });
            sheet.columnCount = columns + count; description = count === 1 ? 'Coluna adicionada' : `${count} colunas adicionadas`;
          } else {
            if (index + count > columns || columns - count < 1) throw fail('Mantenha pelo menos uma coluna na aba.');
            sheet.grid = sheet.grid.map((values) => { const cells = Array.from({ length: columns }, (_, c) => values[c] ?? null); cells.splice(index, count); return cells; });
            sheet.columnCount = columns - count; description = count === 1 ? 'Coluna removida' : `${count} colunas removidas`;
          }
          focusColumn = Math.min(index, sheet.columnCount - 1); mode = 'grid';
        }
        const workbook = saveMutation(row, data, edits, { description, mode, invalidateFormulas: !['setHeaderRow', 'addSheet'].includes(action) });
        return { workbook, sheet: sheet.name, ...(focusRow !== undefined ? { focusRow } : {}), ...(focusColumn !== undefined ? { focusColumn } : {}) };
      });
    },
    async download(id, version = false) {
      let { row, data } = read(id);
      const original = await readFile(path.join(workbookDir, row.original_path));
      if (!version || version === 'original') return { buffer: original, name: row.name, type: row.original_path.endsWith('.csv') ? 'text/csv; charset=utf-8' : XLSX_MIME };
      if (version !== true && version !== 'current') {
        const number = integer(version, undefined, 1, Number.MAX_SAFE_INTEGER, 'Versão');
        const snapshot = db.prepare('SELECT * FROM wb_versions WHERE workbook_id=? AND version=?').get(id, number);
        if (!snapshot) throw fail('Essa versão não está mais no histórico. O arquivo original continua disponível.', 404);
        row = { ...row, ...snapshot, id: row.id }; data = JSON.parse(snapshot.data_json);
      }
      let book;
      if (row.editor_mode !== 'grid' && row.original_path.endsWith('.xlsx')) {
        book = new ExcelJS.Workbook();
        await book.xlsx.load(original);
        for (const sheet of data.sheets) {
          let worksheet = book.getWorksheet(sheet.sourceName || sheet.name);
          if (!worksheet) {
            worksheet = book.addWorksheet(sheet.name, { views: [{ state: 'frozen', ySplit: sheet.headerRow + 1 }] });
            worksheet.addRows(sheet.grid);
          }
          const edits = JSON.parse(row.edits_json);
          if (Object.hasOwn(edits, sheet.name)) for (const [coordinate, value] of Object.entries(edits[sheet.name])) {
            const [r, c] = coordinate.split(':').map(Number);
            worksheet.getCell(r + 1, c + 1).value = value;
          }
        }
        book.calcProperties.fullCalcOnLoad = true;
      } else book = await gridWorkbook(data);
      return { buffer: Buffer.from(await book.xlsx.writeBuffer()), name: `${path.parse(row.name).name}-v${row.version}.xlsx`, type: XLSX_MIME };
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
  const fields = Object.hasOwn(exportFields, collection) && exportFields[collection];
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
  return res.status(status).json({ error: message, ...(error.errors ? { errors: error.errors } : {}), ...(error.invalidCount !== undefined ? { invalidCount: error.invalidCount, validCount: error.validCount } : {}), ...(error.missingFields ? { missingFields: error.missingFields } : {}), ...(error.code && !error.code.startsWith('LIMIT_') ? { code: error.code } : {}), ...(error.currentVersion !== undefined ? { currentVersion: error.currentVersion } : {}) });
}

export function registerWorkbookRoutes(app, store, dataDir, { cloud = false } = {}) {
  const fileLimitMb = cloud ? 3 : 20;
  const service = createWorkbookService(store, dataDir);
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: fileLimitMb * 1024 * 1024, files: 1, fields: 5 } }).single('file');
  const route = (fn) => async (req, res) => { try { await fn(req, res); } catch (error) { respondError(res, error, fileLimitMb); } };
  app.get('/api/workbooks', route((req, res) => res.json({ workbooks: service.list() })));
  app.get('/api/workbooks/templates/inventory', route(async (req, res) => res.type(XLSX_MIME).attachment('modelo-estoque.xlsx').send(await buildExport(store, 'inventory', true))));
  app.get('/api/workbooks/export/:collection', route(async (req, res) => res.type(XLSX_MIME).attachment(`${req.params.collection}.xlsx`).send(await buildExport(store, req.params.collection))));
  app.post('/api/workbooks/create', route(async (req, res) => res.status(201).json(await service.create(req.body || {}))));
  app.post('/api/workbooks', (req, res) => {
    upload(req, res, async (error) => {
      if (error) return respondError(res, error, fileLimitMb);
      if (!req.file) return res.status(400).json({ error: 'Selecione um arquivo XLSX ou CSV.' });
      try { res.status(201).json(await service.upload(req.file.buffer, req.file.originalname, { allowedAccessCategory: req.oficinaIdentity?.role === 'operator' ? 'general' : undefined })); } catch (failure) { respondError(res, failure, fileLimitMb); }
    });
  });
  app.get('/api/workbooks/:id/download', route(async (req, res) => {
    const file = await service.download(req.params.id, req.query.version || false);
    res.type(file.type).attachment(file.name).send(file.buffer);
  }));
  app.get('/api/workbooks/:id', route((req, res) => res.json(service.get(req.params.id, req.query))));
  app.get('/api/workbooks/:id/versions', route((req, res) => res.json(service.versions(req.params.id))));
  app.patch('/api/workbooks/:id/cells', route((req,res)=>res.json(service.patchCells(req.params.id,req.body||{}))));
  app.patch('/api/workbooks/:id/cell', route((req, res) => res.json(service.patchCell(req.params.id, req.body || {}))));
  app.post('/api/workbooks/:id/structure', route((req, res) => res.json(service.structure(req.params.id, req.body || {}))));
  app.post('/api/workbooks/:id/preview', route((req, res) => res.json(service.preview(req.params.id, req.body || {}))));
  app.post('/api/workbooks/:id/import', route((req, res) => res.json(service.import(req.params.id, req.body || {}))));
  return service;
}

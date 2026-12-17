import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import express from 'express';
import { createStore } from '../server/db.mjs';
import { createWorkbookService, parseBrazilianNumber, parseCsv, registerWorkbookRoutes, suggestMapping } from '../server/workbooks.mjs';

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'willian-workbook-test-'));
  const store = createStore(directory);
  const service = createWorkbookService(store, directory);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  return { directory, store, service };
}

async function xlsx(rows, secondSheet = false) {
  const book = new ExcelJS.Workbook();
  book.addWorksheet('Estoque').addRows(rows);
  if (secondSheet) book.addWorksheet('Outra aba').addRows([['Código', 'Descrição', 'Quantidade'], ['B', 'Segundo item', 2]]);
  return Buffer.from(await book.xlsx.writeBuffer());
}

test('números brasileiros são estritos e não transformam erros em zero', () => {
  assert.equal(parseBrazilianNumber('R$ 1.234,56'), 1234.56);
  assert.equal(parseBrazilianNumber('1.500'), 1500);
  assert.equal(parseBrazilianNumber('0.125'), 0.125);
  assert.equal(parseBrazilianNumber(1.234), 1.234);
  assert.equal(parseBrazilianNumber('1234.50'), 1234.5);
  assert.equal(parseBrazilianNumber('(12,50)'), -12.5);
  for (const value of ['', 'abc', '1,2,3', 'Infinity', Number.NaN, '1.2.3']) assert.throws(() => parseBrazilianNumber(value));
});

test('cabeçalhos canônicos de custo e preço de venda são sugeridos corretamente', () => {
  assert.deepEqual(suggestMapping(['Código', 'Descrição', 'Quantidade', 'Custo', 'Preço de venda'], 'inventory'), { sku: 0, name: 1, quantity: 2, cost: 3, salePrice: 4 });
  for (const cost of ['Preço de custo', 'Valor de custo', 'Custo unitário']) {
    for (const price of ['Preço de venda', 'Valor de venda', 'Preço unitário']) {
      assert.deepEqual(suggestMapping([cost, price], 'inventory'), { cost: 0, salePrice: 1 });
    }
  }
});

test('CSV suporta separador brasileiro, aspas, vírgula decimal e quebras internas', () => {
  assert.deepEqual(parseCsv('\uFEFFCódigo;Descrição;Preço\r\nA;"Peça; azul";"1.234,56"\r\nB;"Texto\ncom ""aspas""";2'), [
    ['Código', 'Descrição', 'Preço'], ['A', 'Peça; azul', '1.234,56'], ['B', 'Texto\ncom "aspas"', '2']
  ]);
  assert.throws(() => parseCsv('a;b\n"sem fechamento;1'), /aspas/);
  assert.throws(() => parseCsv('a;b\n"fechado"ruim;1'), /fechamento/);
});

test('XLSX renderiza abas, detecta cabeçalho e preserva o arquivo original', async (t) => {
  const { service } = await fixture(t);
  const original = await xlsx([['Estoque de peças'], ['Código', 'Descrição', 'Quantidade', 'Custo'], ['A', 'Filtro', 12, 15.5]], true);
  const { workbook } = await service.upload(original, 'peças.xlsx');
  assert.equal(workbook.sheets.length, 2);
  const result = service.get(workbook.id);
  assert.equal(result.sheet.headerRow, 1);
  assert.equal(result.sheet.rowCount, 1);
  assert.deepEqual(result.sheet.rows[0], ['A', 'Filtro', 12, 15.5]);
  assert.deepEqual(result.sheet.suggestedMapping.inventory, { sku: 0, name: 1, quantity: 2, cost: 3 });
  assert.deepEqual((await service.download(workbook.id)).buffer, original);
  assert.equal(service.get(workbook.id, { sheet: 'Outra aba' }).sheet.rows[0][0], 'B');
});

test('prévia valida todo o arquivo e importação repetida não restaura saldo antigo', async (t) => {
  const { service, store } = await fixture(t);
  const csv = Buffer.from('Código;Descrição;Quantidade;Estoque mínimo;Custo;Preço de venda\nA;Filtro;10;2;15,50;25,00\nB;Óleo;8;3;40;59,90');
  const { workbook } = await service.upload(csv, 'estoque.csv');
  const preview = service.preview(workbook.id, { target: 'inventory' });
  assert.equal(preview.validCount, 2);
  assert.equal(preview.invalidCount, 0);
  assert.equal(preview.rows[0].cost, 15.5);
  assert.equal(preview.rows[0].salePrice, 25);
  assert.equal(preview.rows[1].salePrice, 59.9);
  assert.deepEqual(service.import(workbook.id, { target: 'inventory' }), { imported: 2, updated: 0, skipped: 0, errors: [], alreadyImported: false });
  const item = store.list('inventory').find((entry) => entry.sku === 'A');
  assert.equal(item.salePrice, 25);
  store.save('inventory', { quantity: 4 }, item.id);
  assert.equal(service.import(workbook.id, { target: 'inventory' }).skipped, 2);
  assert.equal(store.get('inventory', item.id).quantity, 4);
  const duplicate = await service.upload(csv, 'outro-nome.csv');
  assert.equal(duplicate.workbook.id, workbook.id);
  assert.equal(duplicate.duplicate, true);
});

test('importação inválida é rejeitada inteira, sem cadastro parcial', async (t) => {
  const { service, store } = await fixture(t);
  const { workbook } = await service.upload(Buffer.from('Código;Descrição;Quantidade\nA;Válido;10\nB;Inválido;-2'), 'estoque.csv');
  const preview = service.preview(workbook.id, { target: 'inventory' });
  assert.equal(preview.validCount, 1);
  assert.equal(preview.invalidCount, 1);
  assert.equal(preview.errors[0].row, 3);
  assert.throws(() => service.import(workbook.id, { target: 'inventory' }), /Nenhum registro/);
  assert.equal(store.list('inventory').length, 0);
  assert.equal(store.raw.prepare('SELECT COUNT(*) AS n FROM wb_imports').get().n, 0);
});

test('erro adicional de domínio desfaz cadastros e atividades da importação', async (t) => {
  const { service, store } = await fixture(t);
  const { workbook } = await service.upload(Buffer.from('Código;Descrição;Quantidade\nA;Válido;10\nB;Segundo item;2'), 'estoque.csv');
  const originalSave = store.save;
  store.save = (collection, value, id) => {
    if (value.sku === 'B') throw new Error('Falha de persistência simulada');
    return originalSave(collection, value, id);
  };
  const activities = store.list('activities').length;
  assert.throws(() => service.import(workbook.id, { target: 'inventory' }), /persistência/);
  assert.equal(store.list('inventory').length, 0);
  assert.equal(store.list('activities').length, activities);
  assert.equal(store.raw.prepare('SELECT COUNT(*) AS n FROM wb_imports').get().n, 0);
});

test('SKU repetido no arquivo gera erro, e atualização explícita substitui quantidade', async (t) => {
  const { service, store } = await fixture(t);
  const { workbook } = await service.upload(Buffer.from('Código;Descrição;Quantidade\nA;Filtro;10\na;Filtro duplicado;12'), 'duplicado.csv');
  assert.equal(service.preview(workbook.id, { target: 'inventory' }).invalidCount, 1);
  assert.throws(() => service.import(workbook.id, { target: 'inventory' }));
  const existing = store.save('inventory', { sku: 'A', name: 'Antigo', quantity: 9, cost: 7 });
  const update = await service.upload(Buffer.from('Código;Descrição;Quantidade\nA;Filtro novo;3'), 'atualizar.csv');
  const preview = service.preview(update.workbook.id, { target: 'inventory' });
  assert.equal(preview.rows[0]._action, 'update');
  assert.match(preview.warnings[0], /substituirá/);
  assert.equal(service.import(update.workbook.id, { target: 'inventory' }).updated, 1);
  assert.equal(store.get('inventory', existing.id).quantity, 3);
  assert.equal(store.get('inventory', existing.id).cost, 7);
});

test('fórmula mostra cache, fica somente leitura e não importa cache após edição', async (t) => {
  const { service } = await fixture(t);
  const { workbook } = await service.upload(await xlsx([['Código', 'Descrição', 'Quantidade'], ['A', 'Filtro', { formula: '2+2', result: 4 }]]), 'formulas.xlsx');
  const result = service.get(workbook.id);
  assert.equal(result.sheet.rows[0][2], 4);
  assert.equal(result.sheet.formulaCells[0].readOnly, true);
  assert.equal(result.sheet.formulaCells[0].row, 0);
  assert.throws(() => service.patchCell(workbook.id, { expectedVersion: 1, row: 0, column: 2, value: 7 }), /somente leitura/);
  assert.equal(service.preview(workbook.id, { target: 'inventory' }).validCount, 1);
  service.patchCell(workbook.id, { expectedVersion: 1, row: 0, column: 1, value: 'Novo nome' });
  assert.equal(service.get(workbook.id).workbook.needsRecalculation, true);
  assert.throws(() => service.import(workbook.id, { target: 'inventory' }), /desatualizadas/);
});

test('edição persiste e exporta cópia sem alterar original, incluindo texto iniciado por fórmula', async (t) => {
  const { service, store, directory } = await fixture(t);
  const original = await xlsx([['Código', 'Descrição', 'Quantidade'], ['A', 'Filtro', 4]]);
  const { workbook } = await service.upload(original, 'estoque.xlsx');
  service.patchCell(workbook.id, { expectedVersion: 1, row: 0, column: 1, value: '=1+1' });
  const reloaded = createWorkbookService(store, directory);
  assert.equal(reloaded.get(workbook.id).sheet.rows[0][1], '=1+1');
  assert.equal(reloaded.get(workbook.id).workbook.version, 2);
  assert.deepEqual((await reloaded.download(workbook.id)).buffer, original);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load((await reloaded.download(workbook.id, true)).buffer);
  assert.equal(book.getWorksheet('Estoque').getCell('B2').value, '=1+1');
  assert.equal(book.getWorksheet('Estoque').getCell('B2').type, ExcelJS.ValueType.String);
});

test('registros financeiros tratam datas brasileiras e entradas/saídas', async (t) => {
  const { service, store } = await fixture(t);
  const { workbook } = await service.upload(Buffer.from('Data;Descrição;Valor;Tipo\n11/12/2026;Revisão;350,50;Entrada\n12/12/2026;Peças;-80,00;Saída'), 'financeiro.csv');
  const preview = service.preview(workbook.id, { target: 'records' });
  assert.equal(preview.validCount, 2);
  assert.equal(preview.rows[0].date, '2026-12-11');
  assert.equal(preview.rows[1].type, 'expense');
  assert.equal(preview.rows[1].amount, 80);
  service.import(workbook.id, { target: 'records' });
  assert.equal(store.list('records').length, 2);
  const wrong = await service.upload(Buffer.from('Data;Descrição;Valor\n31/02/2026;Inválido;10'), 'invalido.csv');
  assert.equal(service.preview(wrong.workbook.id, { target: 'records' }).invalidCount, 1);
});

test('clientes com documento existente atualizam e documento inválido impede importação', async (t) => {
  const { service, store } = await fixture(t);
  const customer = store.save('customers', { name: 'Cliente antigo', document: '12345678901', phone: '41999999999' });
  const { workbook } = await service.upload(Buffer.from('Nome;CPF/CNPJ;E-mail\nCliente novo;123.456.789-01;cliente@example.com'), 'clientes.csv');
  assert.equal(service.import(workbook.id, { target: 'customers' }).updated, 1);
  assert.equal(store.get('customers', customer.id).name, 'Cliente novo');
  assert.equal(store.get('customers', customer.id).phone, '41999999999');
  const wrong = await service.upload(Buffer.from('Nome;CPF\nInvalido;123'), 'invalido.csv');
  assert.equal(service.preview(wrong.workbook.id, { target: 'customers' }).invalidCount, 1);
});

test('arquivos inválidos, macros e extensão antiga são recusados', async (t) => {
  const { service } = await fixture(t);
  await assert.rejects(service.upload(Buffer.from('não é xlsx'), 'malformado.xlsx'), /XLSX válido/);
  await assert.rejects(service.upload(Buffer.from('nome,valor\na,1'), 'antigo.xls'), /Converta/);
  await assert.rejects(service.upload(Buffer.from('macro'), 'com-macro.xlsm'), /Converta/);
  assert.equal(service.list().length, 0);
});

test('template e exportação fazem roundtrip HTTP preservando custo e preço de venda', async (t) => {
  const { store, directory } = await fixture(t);
  const app = express();
  app.use(express.json());
  registerWorkbookRoutes(app, store, directory);
  const server = await new Promise((resolve) => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const template = await fetch(`${base}/api/workbooks/templates/inventory`);
  assert.equal(template.status, 200);
  assert.match(template.headers.get('content-type'), /spreadsheetml/);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(Buffer.from(await template.arrayBuffer()));
  assert.equal(book.getWorksheet('Estoque').getCell('A1').value, 'Código');
  assert.equal(book.getWorksheet('Estoque').getCell('G1').value, 'Preço de venda');
  book.getWorksheet('Estoque').addRow(['A', 'Filtro', 5, 1, 'un', 45.2, 79.9, 'Filtros', 'A-1', 'Fornecedor']);
  const data = new FormData();
  data.append('file', new Blob([await book.xlsx.writeBuffer()]), 'modelo-preenchido.xlsx');
  const upload = await fetch(`${base}/api/workbooks`, { method: 'POST', body: data });
  assert.equal(upload.status, 201);
  const { workbook } = await upload.json();
  const view = await (await fetch(`${base}/api/workbooks/${workbook.id}?sheet=Estoque`)).json();
  assert.equal(view.sheet.suggestedMapping.inventory.cost, 5);
  assert.equal(view.sheet.suggestedMapping.inventory.salePrice, 6);
  const checked = await (await fetch(`${base}/api/workbooks/${workbook.id}/preview`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ target: 'inventory', sheet: 'Estoque', mapping: view.sheet.suggestedMapping.inventory }) })).json();
  assert.equal(checked.invalidCount, 0);
  assert.equal(checked.rows[0].cost, 45.2);
  assert.equal(checked.rows[0].salePrice, 79.9);
  const imported = await fetch(`${base}/api/workbooks/${workbook.id}/import`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ target: 'inventory' }) });
  assert.equal(imported.status, 200);
  const exported = await fetch(`${base}/api/workbooks/export/inventory`);
  assert.equal(exported.status, 200);
  await book.xlsx.load(Buffer.from(await exported.arrayBuffer()));
  assert.equal(book.getWorksheet('inventory').getCell('A2').value, 'A');
  assert.equal(book.getWorksheet('inventory').getCell('F2').value, 45.2);
  assert.equal(book.getWorksheet('inventory').getCell('G2').value, 79.9);
  const roundtripData = new FormData();
  roundtripData.append('file', new Blob([await book.xlsx.writeBuffer()]), 'estoque-exportado.xlsx');
  const roundtrip = await (await fetch(`${base}/api/workbooks`, { method: 'POST', body: roundtripData })).json();
  const exportedView = await (await fetch(`${base}/api/workbooks/${roundtrip.workbook.id}`)).json();
  assert.equal(exportedView.sheet.suggestedMapping.inventory.salePrice, 6);
  const exportedPreview = await (await fetch(`${base}/api/workbooks/${roundtrip.workbook.id}/preview`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ target: 'inventory', mapping: exportedView.sheet.suggestedMapping.inventory }) })).json();
  assert.equal(exportedPreview.invalidCount, 0);
  assert.equal(exportedPreview.rows[0].cost, 45.2);
  assert.equal(exportedPreview.rows[0].salePrice, 79.9);
});

test('criação vazia e por modelo persiste abas editáveis sem cadastrar registros', async (t) => {
  const { service, store } = await fixture(t);
  for (const [template, columns] of [['blank', 4], ['inventory', 10], ['customers', 4], ['records', 5]]) {
    const { workbook } = await service.create({ name: `Teste ${template}`, template, rows: 2 });
    const view = service.get(workbook.id);
    assert.equal(workbook.source, 'created');
    assert.equal(workbook.version, 1);
    assert.equal(view.sheet.columnCount, columns);
    assert.equal(view.sheet.rowCount, 2);
    assert.equal(view.sheet.headerRow, 0);
    assert.ok(view.sheet.rows.every((row) => row.every((cell) => cell === null)));
    const book = new ExcelJS.Workbook();
    await book.xlsx.load((await service.download(workbook.id)).buffer);
    assert.equal(book.worksheets[0].getCell('A1').value, view.sheet.headers[0]);
  }
  assert.equal(service.list().length, 4);
  assert.equal(store.list('inventory').length, 0);
  assert.equal(store.list('records').length, 0);
});

test('edição de estrutura preserva células, cria histórico e baixa versões após reabrir o banco', async (t) => {
  const { service, directory } = await fixture(t);
  const { workbook } = await service.create({ name: 'Minha planilha', columns: 2, rows: 2 });
  let version = 1;
  const mutate = (options) => { const result = service.structure(workbook.id, { expectedVersion: version, ...options }); version = result.workbook.version; return result; };
  version = service.patchCell(workbook.id, { expectedVersion: version, row: 0, column: 0, value: 'Filtro' }).workbook.version;
  mutate({ action: 'insertRows', index: 0, count: 1 });
  assert.equal(service.get(workbook.id).sheet.rows[1][0], 'Filtro');
  mutate({ action: 'insertColumns', index: 1, headers: ['Valor'] });
  version = service.patchCell(workbook.id, { expectedVersion: version, row: 1, column: 1, value: 79.9 }).workbook.version;
  mutate({ action: 'renameHeader', index: 0, name: 'Peça' });
  mutate({ action: 'deleteRows', index: 0 });
  mutate({ action: 'deleteColumns', index: 2 });
  mutate({ action: 'renameSheet', name: 'Itens' });
  mutate({ action: 'addSheet', name: 'Caixa', template: 'records', rows: 0 });
  const reopenedStore = createStore(directory);
  try {
    const reopened = createWorkbookService(reopenedStore, directory);
    const view = reopened.get(workbook.id, { sheet: 'Itens' });
    assert.deepEqual(view.sheet.headers, ['Peça', 'Valor']);
    assert.deepEqual(view.sheet.rows[0], ['Filtro', 79.9]);
    assert.equal(view.sheet.rowCount, 2);
    assert.equal(view.workbook.version, version);
    assert.equal(view.workbook.sheets[1].name, 'Caixa');
    assert.equal(reopened.versions(workbook.id).versions.length, version);
    const current = new ExcelJS.Workbook();
    await current.xlsx.load((await reopened.download(workbook.id, 'current')).buffer);
    assert.equal(current.getWorksheet('Itens').getCell('B2').value, 79.9);
    assert.equal(current.getWorksheet('Caixa').getCell('A1').value, 'Data');
    const historical = new ExcelJS.Workbook();
    await historical.xlsx.load((await reopened.download(workbook.id, 2)).buffer);
    assert.equal(historical.getWorksheet('Planilha 1').getCell('A2').value, 'Filtro');
    assert.equal(historical.getWorksheet('Itens'), undefined);
    const original = new ExcelJS.Workbook();
    await original.xlsx.load((await reopened.download(workbook.id)).buffer);
    assert.equal(original.getWorksheet('Planilha 1').getCell('A2').value, null);
  } finally { reopenedStore.close(); }
});

test('controle de versão impede sobrescrita concorrente e não cria revisão ao falhar', async (t) => {
  const { service } = await fixture(t);
  const { workbook } = await service.create({ name: 'Concorrência', rows: 1 });
  assert.throws(() => service.patchCell(workbook.id, { row: 0, column: 0, value: 'Sem versão' }), (error) => error.status === 428);
  service.patchCell(workbook.id, { expectedVersion: 1, row: 0, column: 0, value: 'Primeira sessão' });
  assert.throws(() => service.patchCell(workbook.id, { expectedVersion: 1, row: 0, column: 0, value: 'Segunda sessão' }), (error) => error.status === 409 && error.currentVersion === 2);
  assert.throws(() => service.structure(workbook.id, { expectedVersion: 1, action: 'deleteRows', index: 0 }), (error) => error.code === 'VERSION_CONFLICT');
  assert.throws(() => service.structure(workbook.id, { expectedVersion: 2, action: 'deleteColumns', index: 0, count: 4 }), /pelo menos uma coluna/);
  assert.equal(service.get(workbook.id).sheet.rows[0][0], 'Primeira sessão');
  assert.equal(service.versions(workbook.id).versions.length, 2);
  const unchanged = service.patchCell(workbook.id, { expectedVersion: 2, row: 0, column: 0, value: 'Primeira sessão' });
  assert.equal(unchanged.unchanged, true);
  assert.equal(unchanged.workbook.version, 2);
});

test('cabeçalho persistido, última aba e limites estruturais têm validação atômica', async (t) => {
  const { service } = await fixture(t);
  const { workbook } = await service.upload(await xlsx([['Título'], ['Código', 'Descrição', 'Quantidade'], ['A', 'Filtro', 3]]), 'titulo.xlsx');
  assert.equal(service.get(workbook.id).sheet.headerRow, 1);
  service.structure(workbook.id, { expectedVersion: 1, action: 'setHeaderRow', headerRow: 0 });
  assert.equal(service.get(workbook.id).sheet.headerRow, 0);
  assert.throws(() => service.structure(workbook.id, { expectedVersion: 2, action: 'setHeaderRow', headerRow: 10 }), /inválido/);
  assert.throws(() => service.structure(workbook.id, { expectedVersion: 2, action: 'insertRows', count: 20000 }), /20.000/);
  assert.throws(() => service.structure(workbook.id, { expectedVersion: 2, action: 'insertColumns', count: 100 }), /100 colunas/);
  assert.throws(() => service.structure(workbook.id, { expectedVersion: 2, action: 'deleteSheet' }), /pelo menos uma aba/);
  assert.throws(() => service.structure(workbook.id, { expectedVersion: 2, action: 'addSheet', name: 'estoque' }), /Já existe/);
  assert.throws(() => service.structure(workbook.id, { expectedVersion: 2, action: 'addSheet', name: '../aba' }), /nome de aba/);
  assert.equal(service.get(workbook.id).workbook.version, 2);
  await assert.rejects(service.create({ name: 'Inválida', columns: 101 }), /inválido/);
});

test('fórmulas mantêm cache e bloqueiam mudanças estruturais sem quebrar a cópia XLSX', async (t) => {
  const { service } = await fixture(t);
  const original = await xlsx([['Código', 'Descrição', 'Quantidade'], ['A', 'Filtro', { formula: '2+2', result: 4 }]]);
  const { workbook } = await service.upload(original, 'formulas.xlsx');
  for (const action of ['insertRows', 'deleteRows', 'insertColumns', 'deleteColumns', 'renameSheet']) {
    assert.throws(() => service.structure(workbook.id, { expectedVersion: 1, action, index: 0, name: 'Nova' }), (error) => error.code === 'FORMULA_STRUCTURE_LOCKED');
  }
  service.structure(workbook.id, { expectedVersion: 1, action: 'addSheet', name: 'Anotações', rows: 1 });
  service.patchCell(workbook.id, { expectedVersion: 2, sheet: 'Estoque', row: 0, column: 1, value: 'Filtro revisado' });
  const current = new ExcelJS.Workbook();
  await current.xlsx.load((await service.download(workbook.id, true)).buffer);
  assert.equal(current.getWorksheet('Estoque').getCell('C2').formula, '2+2');
  assert.equal(current.getWorksheet('Estoque').getCell('C2').result, 4);
  assert.ok(current.getWorksheet('Anotações'));
  assert.equal(service.get(workbook.id).workbook.needsRecalculation, true);
  assert.throws(() => service.preview(workbook.id, { target: 'inventory' }), /desatualizadas/);
  assert.deepEqual((await service.download(workbook.id)).buffer, original);
});

test('nomes especiais e textos com prefixo de fórmula continuam dados inofensivos no XLSX', async (t) => {
  const { service } = await fixture(t);
  const { workbook } = await service.create({ name: 'Texto', sheetName: '__proto__', rows: 1, columns: 4 });
  let version = 1;
  for (const [column, value] of ['=1+1', '+SUM(A1)', '-2+3', '@HYPERLINK("x")'].entries()) version = service.patchCell(workbook.id, { expectedVersion: version, row: 0, column, value }).workbook.version;
  service.structure(workbook.id, { expectedVersion: version, action: 'renameSheet', name: 'constructor' });
  const book = new ExcelJS.Workbook();
  await book.xlsx.load((await service.download(workbook.id, true)).buffer);
  assert.equal(book.getWorksheet('constructor').getCell('A2').value, '=1+1');
  for (let column = 1; column <= 4; column++) assert.equal(book.getWorksheet('constructor').getCell(2, column).type, ExcelJS.ValueType.String);
  assert.equal(Object.prototype['1:0'], undefined);
  assert.throws(() => service.preview(workbook.id, { target: '__proto__' }), /Destino/);
});

test('renomear a aba e inserir linha vazia não reaplica importação já realizada', async (t) => {
  const { service, store } = await fixture(t);
  const { workbook } = await service.upload(Buffer.from('Código;Descrição;Quantidade\nA;Filtro;10'), 'estoque.csv');
  service.import(workbook.id, { target: 'inventory', branchId: 'main' });
  const item = store.list('inventory')[0];
  store.save('inventory', { quantity: 2, branchId: 'main' }, item.id);
  service.structure(workbook.id, { expectedVersion: 1, action: 'renameSheet', name: 'Peças' });
  service.structure(workbook.id, { expectedVersion: 2, action: 'insertRows', index: 1 });
  const repeated = service.import(workbook.id, { target: 'inventory', branchId: 'main' });
  assert.equal(repeated.alreadyImported, true);
  assert.equal(store.branchStock(item.id, 'main'), 2);
});

test('importação usa saldo da filial escolhida e assinatura independente por filial', async (t) => {
  const { service, store } = await fixture(t);
  store.registerBranches([{ id: 'main', name: 'Matriz' }, { id: 'branch-b', name: 'Filial B' }]);
  const item = store.save('inventory', { sku: 'A', name: 'Filtro', quantity: 8, branchId: 'main', cost: 5 });
  store.save('inventory', { quantity: 3, branchId: 'branch-b' }, item.id);
  const { workbook } = await service.upload(Buffer.from('Código;Descrição;Quantidade\nA;Filtro;10'), 'estoque.csv');
  const preview = service.preview(workbook.id, { target: 'inventory', branchId: 'branch-b' });
  assert.equal(preview.rows[0]._currentQuantity, 3);
  assert.equal(preview.branchId, 'branch-b');
  service.import(workbook.id, { target: 'inventory', branchId: 'branch-b', previewToken: preview.previewToken });
  assert.equal(store.branchStock(item.id, 'main'), 8);
  assert.equal(store.branchStock(item.id, 'branch-b'), 10);
  assert.equal(store.get('inventory', item.id).quantity, 18);
  assert.equal(service.preview(workbook.id, { target: 'inventory', branchId: 'main' }).alreadyImported, false);
  assert.throws(() => service.preview(workbook.id, { target: 'inventory', branchId: 'missing' }), /filial ativa/);
});

test('prévia antiga exige revisão se o saldo mudar antes da confirmação', async (t) => {
  const { service, store } = await fixture(t);
  const item = store.save('inventory', { sku: 'A', name: 'Filtro', quantity: 8 });
  const { workbook } = await service.upload(Buffer.from('Código;Descrição;Quantidade\nA;Filtro;10'), 'estoque.csv');
  const preview = service.preview(workbook.id, { target: 'inventory' });
  store.save('inventory', { quantity: 7 }, item.id);
  assert.throws(() => service.import(workbook.id, { target: 'inventory', previewToken: preview.previewToken }), (error) => error.code === 'PREVIEW_CHANGED');
  assert.equal(store.get('inventory', item.id).quantity, 7);
  assert.equal(service.versions(workbook.id).versions.length, 1);
});

test('HTTP cria, edita, lista versões e rejeita conflito sem perder dados', async (t) => {
  const { store, directory } = await fixture(t);
  const app = express(); app.use(express.json()); registerWorkbookRoutes(app, store, directory);
  const server = await new Promise((resolve) => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/workbooks`;
  const post = (url, body, method = 'POST') => fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const created = await post(`${base}/create`, { name: 'HTTP', template: 'inventory', rows: 0 });
  assert.equal(created.status, 201);
  const { workbook } = await created.json();
  const inserted = await post(`${base}/${workbook.id}/structure`, { action: 'insertRows', expectedVersion: 1 });
  assert.equal(inserted.status, 200);
  const edited = await post(`${base}/${workbook.id}/cell`, { expectedVersion: 2, row: 0, column: 0, value: 'SKU-HTTP' }, 'PATCH');
  assert.equal(edited.status, 200);
  const stale = await post(`${base}/${workbook.id}/cell`, { expectedVersion: 2, row: 0, column: 0, value: 'PERDIDO' }, 'PATCH');
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).currentVersion, 3);
  const view = await (await fetch(`${base}/${workbook.id}`)).json();
  assert.equal(view.sheet.rows[0][0], 'SKU-HTTP');
  assert.equal((await (await fetch(`${base}/${workbook.id}/versions`)).json()).versions.length, 3);
  assert.match((await fetch(`${base}/${workbook.id}/download?version=2`)).headers.get('content-type'), /spreadsheetml/);
});

test('migração mantém arquivos antigos e o hash de importação da matriz', async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'willian-workbook-migration-'));
  const store = createStore(directory);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const source = Buffer.from('Código;Descrição;Quantidade\nA;Filtro;10');
  const grid = [['Código', 'Descrição', 'Quantidade'], ['A', 'Filtro', '10']];
  const mapping = { sku: 0, name: 1, quantity: 2 };
  const signature = createHash('sha256').update(JSON.stringify({ target: 'inventory', sheet: 'Planilha 1', headerRow: 0, mapping, grid })).digest('hex');
  store.raw.exec(`CREATE TABLE wb_workbooks (id TEXT PRIMARY KEY,name TEXT NOT NULL,size INTEGER NOT NULL,sha256 TEXT NOT NULL,created_at TEXT NOT NULL,version INTEGER NOT NULL DEFAULT 1,original_path TEXT NOT NULL,data_json TEXT NOT NULL,edits_json TEXT NOT NULL DEFAULT '{}',needs_recalculation INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE wb_imports (signature TEXT PRIMARY KEY,workbook_id TEXT NOT NULL,target TEXT NOT NULL,sheet TEXT NOT NULL,created_at TEXT NOT NULL,result_json TEXT NOT NULL);`);
  const timestamp = '2026-12-11T12:00:00Z';
  store.raw.prepare('INSERT INTO wb_workbooks(id,name,size,sha256,created_at,original_path,data_json) VALUES(?,?,?,?,?,?,?)').run('legacy', 'antiga.csv', source.length, createHash('sha256').update(source).digest('hex'), timestamp, 'legacy.csv', JSON.stringify({ sheets: [{ name: 'Planilha 1', grid, formulaCells: [], headerRow: 0 }] }));
  store.raw.prepare('INSERT INTO wb_imports VALUES(?,?,?,?,?,?)').run(signature, 'legacy', 'inventory', 'Planilha 1', timestamp, JSON.stringify({ imported: 1, updated: 0, skipped: 0, errors: [] }));
  await mkdir(path.join(directory, 'workbooks'));
  await writeFile(path.join(directory, 'workbooks', 'legacy.csv'), source);
  const item = store.save('inventory', { sku: 'A', name: 'Filtro', quantity: 3, branchId: 'main' });
  const service = createWorkbookService(store, directory);
  createWorkbookService(store, directory); // Repeat migration safely.
  assert.equal(service.preview('legacy', { target: 'inventory', branchId: 'main' }).alreadyImported, true);
  assert.equal(service.import('legacy', { target: 'inventory', branchId: 'main' }).skipped, 1);
  assert.equal(store.branchStock(item.id, 'main'), 3);
  assert.deepEqual((await service.download('legacy')).buffer, source);
  assert.equal(service.versions('legacy').versions.length, 1);
  assert.equal(service.get('legacy').workbook.source, 'upload');
});

test('histórico mantém as últimas vinte revisões e preserva o arquivo inicial', async (t) => {
  const { service } = await fixture(t);
  const { workbook } = await service.create({ name: 'Histórico', columns: 1, rows: 1 });
  const original = (await service.download(workbook.id)).buffer;
  for (let version = 1; version <= 22; version++) service.patchCell(workbook.id, { expectedVersion: version, row: 0, column: 0, value: `Revisão ${version}` });
  const history = service.versions(workbook.id);
  assert.equal(history.versions.length, 20);
  assert.equal(history.versions[0].version, 23);
  assert.equal(history.versions.at(-1).version, 4);
  await assert.rejects(service.download(workbook.id, 2), (error) => error.status === 404);
  assert.deepEqual((await service.download(workbook.id)).buffer, original);
});

test('classificação financeira identifica modelos e cabeçalhos e permanece após edição', async (t) => {
  const { service } = await fixture(t);
  const created = await service.create({ name: 'Financeiro', template: 'records', rows: 1 });
  assert.equal(created.workbook.accessCategory, 'financial');
  service.structure(created.workbook.id, { expectedVersion: 1, action: 'renameHeader', index: 0, name: 'Dia' });
  assert.equal(service.get(created.workbook.id).workbook.accessCategory, 'financial');
  const uploaded = await service.upload(Buffer.from('Data;Descrição;Valor;Tipo\n2026-12-11;Aluguel;1200;Saída'), 'registros.csv');
  assert.equal(uploaded.workbook.accessCategory, 'financial');
  const inventory = await service.create({ name: 'Estoque', template: 'inventory', rows: 0 });
  assert.equal(inventory.workbook.accessCategory, 'general');
});

test('restrição de upload financeiro é verificada antes de gravar arquivo ou metadados', async (t) => {
  const { service, store } = await fixture(t);
  await assert.rejects(service.upload(Buffer.from('Data;Descrição;Valor;Tipo\n2026-12-11;Aluguel;1200;Saída'), 'restrito.csv', { allowedAccessCategory: 'general' }), (error) => error.status === 403);
  assert.equal(service.list().length, 0);
  assert.equal(store.raw.prepare('SELECT COUNT(*) AS n FROM wb_versions').get().n, 0);
  const accepted = await service.upload(Buffer.from('Código;Descrição;Quantidade\nA;Filtro;2'), 'estoque.csv', { allowedAccessCategory: 'general' });
  assert.equal(accepted.workbook.accessCategory, 'general');
});

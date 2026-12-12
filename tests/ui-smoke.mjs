import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createApp } from '../server/main.mjs';

// QA isolado: não utiliza o banco da instalação nem perfis do navegador do usuário.
// Execute após npm run build. O módulo Playwright existente pode ser informado por ambiente.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const port = 4321;
const base = `http://127.0.0.1:${port}`;
const runName = `run-${new Date().toISOString().replace(/[:.]/g, '-')}`;
const artifacts = join(root, 'artifacts', 'qa', runName);
const dataDir = join(artifacts, 'data');
const screenshotDir = join(artifacts, 'screenshots');
const playwrightModule = process.env.WILLIAN_PLAYWRIGHT_MODULE || 'E:\\PESSOAL\\Projeto gta\\.tools\\qa\\node_modules\\playwright\\index.mjs';
mkdirSync(screenshotDir, { recursive: true });

const report = {
  startedAt: new Date().toISOString(), status: 'running', nodeVersion: process.versions.node,
  baseUrl: base, isolatedDataDir: dataDir, artifactsDir: artifacts,
  steps: [], screenshots: [], captureIssues: [], layouts: [], consoleErrors: [], pageErrors: [], httpErrors: [], requestFailures: [], blockedRequests: [], warnings: [],
  notTested: [
    'Microfone real e transcrição de voz: dependem da permissão e do serviço de reconhecimento do navegador.',
    'Provedor de IA real: nenhuma credencial foi inserida e nenhuma chamada externa foi permitida.',
    'Syscar e emissão fiscal real: dependem da configuração e do contrato das respectivas APIs.',
  ],
};
let app, server, browser, context, page;
let navigationIndex = 0;
let fixture;

const slug = (value) => value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9-]+/gi, '-').toLowerCase();
const errorDetails = (error) => ({ message: String(error?.message || error), stack: String(error?.stack || '').split('\n').slice(0, 8).join('\n') });

async function screenshot(name) {
  if (!page || page.isClosed()) return;
  const filename = `${slug(name)}.png`;
  const path = join(screenshotDir, filename);
  let mode = 'full-page';
  let dimensions;
  try {
    await page.screenshot({ path, fullPage: true, animations: 'disabled' });
  } catch (error) {
    if (!String(error?.message || error).includes('Page.captureScreenshot')) throw error;
    dimensions = await page.evaluate(() => ({
      innerWidth, innerHeight, devicePixelRatio,
      htmlScrollWidth: document.documentElement.scrollWidth,
      htmlScrollHeight: document.documentElement.scrollHeight,
      bodyScrollWidth: document.body.scrollWidth,
      bodyScrollHeight: document.body.scrollHeight,
    }));
    const warning = `A captura completa de ${name} falhou em Page.captureScreenshot. Foi feita uma única tentativa alternativa limitada ao viewport.`;
    report.warnings.push(warning);
    report.captureIssues.push({ name, error: errorDetails(error), dimensions, fallback: 'viewport-only' });
    console.warn(`[AVISO] ${warning} ${JSON.stringify(dimensions)}`);
    // Uma única alternativa para o erro específico de captura. Falhas adicionais propagam.
    await page.screenshot({ path, fullPage: false, animations: 'disabled' });
    mode = 'viewport-fallback';
  }
  report.screenshots.push({ name, path, viewport: page.viewportSize(), mode, ...(dimensions ? { dimensions } : {}) });
  return path;
}

async function step(name, operation) {
  const started = Date.now();
  try {
    const result = await operation();
    report.steps.push({ name, status: 'passed', durationMs: Date.now() - started });
    console.log(`[OK] ${name}`);
    return { ok: true, result };
  } catch (error) {
    const entry = { name, status: 'failed', durationMs: Date.now() - started, error: errorDetails(error) };
    report.steps.push(entry);
    console.error(`[FALHA] ${name}: ${entry.error.message}`);
    try { entry.screenshot = await screenshot(`falha-${name}`); } catch { /* Preserve the action failure. */ }
    return { ok: false };
  }
}

async function state() {
  const response = await fetch(`${base}/api/state`, { signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200, 'A API isolada precisa responder.');
  return await response.json();
}

async function openView(name) {
  // A consulta nova garante recarga e permite verificar persistência após salvar.
  await page.goto(`${base}/?qa=${++navigationIndex}#${name}`, { waitUntil: 'domcontentloaded' });
  await page.locator('.main-content').waitFor({ state: 'visible' });
  await page.locator('.loading-screen').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.connection-error').count(), 0, 'A tela apresentou falha de conexão.');
  if(name==='chat')await page.locator('.wa-embedded').waitFor({state:'visible'});else await page.locator('.app-footer').waitFor({ state: 'visible' });
}

async function typeAndKeepFocus(input, value) {
  await input.fill('');
  await input.pressSequentially(value, { delay: 12 });
  assert.equal(await input.inputValue(), value, 'A digitação perdeu caracteres durante a atualização da tela.');
  assert.equal(await input.evaluate((element) => document.activeElement === element), true, 'O campo perdeu o foco durante a digitação.');
}

async function checkLayout(view) {
  const measurement = await page.evaluate(() => {
    const width = innerWidth;
    const scrollWidth = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth);
    const offenders = scrollWidth > width + 1 ? [...document.body.querySelectorAll('*')].filter((element) => {
      const box = element.getBoundingClientRect();
      if (!box.width || !box.height || box.right <= width + 1) return false;
      // Elementos dentro de uma tabela com rolagem própria não são overflow da página.
      let parent = element.parentElement;
      while (parent && parent !== document.body) {
        const style = getComputedStyle(parent);
        if (['auto', 'scroll', 'hidden', 'clip'].includes(style.overflowX)) return false;
        parent = parent.parentElement;
      }
      return true;
    }).slice(0, 12).map((element) => ({ tag: element.tagName, className: String(element.className).slice(0, 120), text: element.textContent?.trim().slice(0, 90), right: Math.round(element.getBoundingClientRect().right) })) : [];
    return { width, scrollWidth, bodyScrollWidth: document.body.scrollWidth, htmlScrollWidth: document.documentElement.scrollWidth, offenders };
  });
  report.layouts.push({ view, viewport: page.viewportSize(), ...measurement });
  assert.ok(measurement.scrollWidth <= measurement.width + 1, `Overflow horizontal da página ${view}: ${measurement.scrollWidth}px para viewport ${measurement.width}px. ${JSON.stringify(measurement.offenders)}`);
}

try {
  assert.ok(existsSync(join(root, 'dist', 'index.html')), 'Execute npm run build antes do QA de interface.');
  assert.ok(existsSync(playwrightModule), `Módulo Playwright não encontrado: ${playwrightModule}. Defina WILLIAN_PLAYWRIGHT_MODULE com o caminho completo para index.mjs.`);
  const { chromium } = await import(pathToFileURL(playwrightModule).href);
  app = createApp({ dataDir, allowedPorts: [port] });
  server = await new Promise((done, reject) => {
    const instance = app.listen(port, '127.0.0.1', () => done(instance));
    instance.once('error', reject);
  });
  browser = await chromium.launch({ headless: true });
  context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', colorScheme: 'light', reducedMotion: 'reduce', serviceWorkers: 'block' });
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === base) return route.continue();
    report.blockedRequests.push({ origin: url.origin, path: url.pathname, resourceType: route.request().resourceType() });
    return route.abort('blockedbyclient');
  });
  page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.setDefaultNavigationTimeout(12000);
  page.on('console', (message) => {
    if (message.type() === 'error') report.consoleErrors.push({ message: message.text(), location: message.location() });
    else if (message.type() === 'warning') report.warnings.push(message.text());
  });
  page.on('pageerror', (error) => report.pageErrors.push(errorDetails(error)));
  page.on('response', (response) => {
    if (response.status() >= 400) report.httpErrors.push({ status: response.status(), url: response.url(), method: response.request().method() });
  });
  page.on('requestfailed', (request) => {
    const reason = request.failure()?.errorText || '';
    if (!reason.includes('ERR_ABORTED')) report.requestFailures.push({ url: request.url(), method: request.method(), reason });
  });

  await step('desktop-vazio', async () => {
    await openView('dashboard');
    await page.getByRole('heading', { name: 'Visão geral', exact: true }).waitFor();
    assert.equal((await state()).customers.length, 0);
    await checkLayout('dashboard-vazio');
    await screenshot('desktop-dashboard-vazio');
  });

  const setup = await step('cadastros-cliente-veiculo-estoque-pela-interface', async () => {
    await openView('customers');
    await page.getByRole('button', { name: 'Novo cliente', exact: true }).click();
    const customerDialog = page.getByRole('dialog', { name: 'Novo cliente', exact: true });
    await typeAndKeepFocus(customerDialog.getByLabel('Nome do cliente *', { exact: true }), 'Cliente Interface QA');
    await customerDialog.getByLabel('Telefone', { exact: true }).fill('41999990000');
    await customerDialog.getByRole('button', { name: 'Salvar cliente', exact: true }).click();
    await customerDialog.waitFor({ state: 'hidden' });
    const customer = (await state()).customers.find((item) => item.name === 'Cliente Interface QA');
    assert.ok(customer, 'O cadastro do cliente deve persistir.');

    await page.getByRole('button', { name: 'Novo veículo', exact: true }).click();
    const vehicleDialog = page.getByRole('dialog', { name: 'Novo veículo', exact: true });
    await vehicleDialog.getByLabel('Cliente *', { exact: true }).selectOption(customer.id);
    await vehicleDialog.getByLabel('Placa *', { exact: true }).fill('QAT1A23');
    await vehicleDialog.getByLabel('Marca', { exact: true }).fill('Volkswagen');
    await vehicleDialog.getByLabel('Modelo *', { exact: true }).fill('Polo QA');
    await vehicleDialog.getByLabel('Ano', { exact: true }).fill('2020');
    await vehicleDialog.getByRole('button', { name: 'Salvar veículo', exact: true }).click();
    await vehicleDialog.waitFor({ state: 'hidden' });
    const vehicle = (await state()).vehicles.find((item) => item.plate === 'QAT1A23');
    assert.ok(vehicle, 'O cadastro do veículo deve persistir.');

    await openView('inventory');
    await page.getByRole('button', { name: 'Novo item', exact: true }).click();
    const inventoryDialog = page.getByRole('dialog', { name: 'Novo item de estoque', exact: true });
    await inventoryDialog.getByLabel('Nome da peça / material *', { exact: true }).fill('Filtro de óleo Interface QA');
    await inventoryDialog.getByLabel('Código / SKU *', { exact: true }).fill('UI-FLT-001');
    await inventoryDialog.getByLabel('Quantidade em estoque', { exact: true }).fill('10');
    await inventoryDialog.getByLabel('Estoque mínimo', { exact: true }).fill('3');
    await inventoryDialog.getByLabel('Custo unitário (R$)', { exact: true }).fill('20');
    await inventoryDialog.getByLabel('Preço de venda (R$)', { exact: true }).fill('50');
    await inventoryDialog.getByRole('button', { name: 'Salvar item de estoque', exact: true }).click();
    await inventoryDialog.waitFor({ state: 'hidden' });
    const part = (await state()).inventory.find((item) => item.sku === 'UI-FLT-001');
    assert.equal(part?.quantity, 10);
    fixture = { customer, vehicle, part };
  });

  await step('busca-global-e-busca-da-tabela-preservam-digitacao-e-foco', async () => {
    await openView('inventory');
    const globalSearch = page.getByLabel('Buscar em toda a oficina', { exact: true });
    await typeAndKeepFocus(globalSearch, 'Interface QA');
    await page.locator('.search-results').waitFor({ state: 'visible' });
    await globalSearch.fill('');
    const tableSearch = page.getByLabel('Buscar por peça, código ou fornecedor...', { exact: true });
    await typeAndKeepFocus(tableSearch, 'Filtro de óleo Interface QA');
    await tableSearch.fill('');
    await screenshot('desktop-estoque');
  });

  if (setup.ok) {
    await step('orcamento-aprovacao-os-baixa-estoque-rascunho-pela-interface', async () => {
      await openView('quotes');
      await page.getByRole('button', { name: 'Novo orçamento', exact: true }).click();
      const quoteDialog = page.getByRole('dialog', { name: 'Novo orçamento', exact: true });
      await quoteDialog.getByLabel('Cliente *', { exact: true }).selectOption(fixture.customer.id);
      await quoteDialog.getByLabel('Veículo', { exact: true }).selectOption(fixture.vehicle.id);
      await quoteDialog.getByLabel('Descrição do item 1', { exact: true }).fill('Troca de filtro Interface QA');
      await quoteDialog.getByLabel('Preço do item 1', { exact: true }).fill('100');
      await quoteDialog.getByRole('button', { name: 'Adicionar peça', exact: true }).click();
      await quoteDialog.getByLabel('Peça do estoque 2', { exact: true }).selectOption(fixture.part.id);
      await quoteDialog.getByLabel('Quantidade do item 2', { exact: true }).fill('2');
      await quoteDialog.getByLabel('Desconto (R$)', { exact: true }).fill('20');
      await quoteDialog.getByRole('button', { name: 'Salvar orçamento', exact: true }).click();
      await quoteDialog.waitFor({ state: 'hidden' });
      const quote = (await state()).quotes[0];
      assert.equal(quote.total, 180);
      await page.getByRole('button', { name: quote.number, exact: true }).click();
      const quoteDetails = page.getByRole('dialog', { name: quote.number, exact: true });
      await quoteDetails.getByRole('button', { name: 'Registrar aprovação', exact: true }).click();
      const approval = page.getByRole('dialog', { name: 'Registrar aprovação do cliente', exact: true });
      await approval.getByRole('button', { name: 'Registrar aprovação', exact: true }).click();
      await approval.waitFor({ state: 'hidden' });
      await quoteDetails.getByRole('button', { name: 'Criar ordem de serviço', exact: true }).click();
      const orderDetails = page.getByRole('dialog', { name: /^OS-/ });
      await orderDetails.waitFor({ state: 'visible' });
      await orderDetails.getByRole('button', { name: 'Iniciar serviço', exact: true }).click();
      await orderDetails.getByRole('button', { name: 'Concluir serviço', exact: true }).click();
      const completion = page.getByRole('dialog', { name: 'Concluir ordem de serviço', exact: true });
      await completion.getByRole('button', { name: 'Concluir e atualizar estoque', exact: true }).click();
      await completion.waitFor({ state: 'hidden' });
      await orderDetails.getByRole('button', { name: 'Preparar rascunho fiscal', exact: true }).click();
      const invoiceDetails = page.getByRole('dialog', { name: /^PRE-/ });
      await invoiceDetails.waitFor({ state: 'visible' });
      const after = await state();
      assert.equal(after.inventory.find((item) => item.id === fixture.part.id).quantity, 8);
      assert.equal(after.orders[0].status, 'completed');
      assert.equal(after.invoices[0].serviceTotal, 90);
      assert.equal(after.invoices[0].fiscalDocument, false);
      await screenshot('desktop-rascunho-fiscal');
      await invoiceDetails.getByRole('button', { name: 'Fechar janela', exact: true }).click();
      fixture.order = after.orders[0];
    });
  } else report.steps.push({ name: 'orcamento-aprovacao-os-baixa-estoque-rascunho-pela-interface', status: 'skipped', reason: 'Os cadastros de preparação falharam; não foram substituídos por dados inseridos pela API.' });

  await step('planilha-upload-visualizacao-previa-importacao-e-edicao', async () => {
    await openView('workbooks');
    const csvPath = join(artifacts, 'estoque-interface-qa.csv');
    writeFileSync(csvPath, '\uFEFFCódigo;Descrição;Quantidade;Estoque mínimo;Custo;Preço de venda\r\nUI-CSV-001;Pastilha de freio QA;12;3;45,50;79,90\r\nUI-CSV-002;Fluido QA;5;1;20,00;35,00\r\n', 'utf8');
    await page.getByLabel('Selecionar planilhas', { exact: true }).setInputFiles(csvPath);
    const useButton = page.getByRole('button', { name: 'Usar na operação', exact: true });
    await useButton.waitFor({ state: 'visible' });
    await page.getByRole('cell', { name: 'Descrição: Pastilha de freio QA', exact: true }).waitFor({ state: 'visible' });
    await screenshot('desktop-planilha-visualizacao');
    assert.equal((await state()).inventory.some((item) => item.sku === 'UI-CSV-001'), false, 'Upload deve apenas receber o arquivo.');
    await useButton.click();
    const importDialog = page.getByRole('dialog', { name: 'Importar para a operação', exact: true });
    await importDialog.getByRole('button', { name: 'Validar importação', exact: true }).click();
    await importDialog.getByRole('button', { name: 'Importar 2 registros', exact: true }).waitFor({ state: 'visible' });
    assert.equal((await state()).inventory.some((item) => item.sku === 'UI-CSV-001'), false, 'A prévia não pode alterar o estoque.');
    await screenshot('desktop-planilha-previa');
    await importDialog.getByRole('button', { name: 'Importar 2 registros', exact: true }).click();
    await importDialog.waitFor({ state: 'hidden' });
    const imported = await state();
    assert.equal(imported.inventory.find((item) => item.sku === 'UI-CSV-001')?.quantity, 12);
    assert.equal(imported.inventory.find((item) => item.sku === 'UI-CSV-001')?.salePrice, 79.9);
    assert.equal(imported.inventory.find((item) => item.sku === 'UI-CSV-002')?.quantity, 5);
    const workbookSearch = page.getByLabel('Buscar nesta página', { exact: true });
    await typeAndKeepFocus(workbookSearch, 'Pastilha de freio QA');
    await workbookSearch.fill('');
    await page.getByRole('cell', { name: 'Descrição: Pastilha de freio QA', exact: true }).dblclick();
    const cellDialog = page.getByRole('dialog', { name: 'Editar célula B2', exact: true });
    await cellDialog.getByLabel('Valor', { exact: true }).fill('Pastilha de freio QA revisada');
    await cellDialog.getByRole('button', { name: 'Salvar alteração', exact: true }).click();
    await cellDialog.waitFor({ state: 'hidden' });
    await page.getByRole('cell', { name: 'Descrição: Pastilha de freio QA revisada', exact: true }).waitFor({ state: 'visible' });
    assert.equal((await state()).inventory.find((item) => item.sku === 'UI-CSV-001')?.name, 'Pastilha de freio QA', 'Editar uma célula não deve alterar a operação antes de nova importação.');
    await screenshot('desktop-planilha-editada');
  });

  await step('comando-de-texto-proposta-confirmacao-e-persistencia', async () => {
    await openView('dashboard');
    await page.getByRole('button', { name: 'Assistente', exact: true }).click();
    const assistant = page.getByRole('region', { name: 'Converse com a Oficina', exact: true });
    await assistant.locator('.wa-history-loading').waitFor({ state: 'hidden' });
    await assistant.getByLabel('Mensagem para o assistente', { exact: true }).fill('criar cliente Cliente Comando QA');
    await assistant.getByRole('button', { name: 'Enviar mensagem', exact: true }).click();
    const proposal = assistant.getByRole('region', { name: 'Proposta: Cadastrar cliente', exact: true });
    await proposal.waitFor({ state: 'visible' });
    assert.equal((await state()).customers.some((customer) => customer.name === 'Cliente Comando QA'), false);
    await screenshot('desktop-assistente-proposta');
    await proposal.getByRole('button', { name: 'Confirmar', exact: true }).click();
    await proposal.locator('.wa-proposal-label').getByText('Confirmada', { exact: true }).waitFor({ state: 'visible' });
    assert.equal((await state()).customers.filter((customer) => customer.name === 'Cliente Comando QA').length, 1);
    await openView('dashboard');
    await page.getByRole('button', { name: 'Assistente', exact: true }).click();
    await assistant.locator('.wa-history-loading').waitFor({ state: 'hidden' });
    await assistant.getByText('criar cliente Cliente Comando QA', { exact: true }).waitFor({ state: 'visible' });
    await screenshot('desktop-assistente-historico');
    await openView('dashboard');
  });

  await step('configuracoes-nome-da-oficina-persiste-apos-recarregar', async () => {
    await openView('settings');
    await typeAndKeepFocus(page.getByLabel('Nome da oficina', { exact: true }), 'Oficina Interface QA');
    await page.getByRole('button', { name: 'Salvar configurações', exact: true }).click();
    await page.getByRole('status').filter({ hasText: 'Configurações salvas.' }).waitFor({ state: 'visible' });
    await openView('settings');
    assert.equal(await page.getByLabel('Nome da oficina', { exact: true }).inputValue(), 'Oficina Interface QA');
    assert.equal((await state()).settings.companyName, 'Oficina Interface QA');
  });

  for (const view of ['dashboard', 'orders', 'inventory']) await step(`desktop-${view}-preenchido`, async () => {
    await openView(view); await checkLayout(view); await screenshot(`desktop-${view}-preenchido`);
  });

  await step('tema-escuro-e-retorno-ao-tema-claro', async () => {
    await page.getByRole('button', { name: 'Ativar tema escuro', exact: true }).click();
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
    await screenshot('desktop-estoque-tema-escuro');
    await page.getByRole('button', { name: 'Ativar tema claro', exact: true }).click();
  });

  await page.setViewportSize({ width: 390, height: 844 });
  for (const view of ['chat', 'dashboard', 'quotes', 'orders', 'inventory', 'customers', 'workbooks', 'records', 'invoices', 'team', 'services', 'suppliers', 'integrations', 'activity', 'settings']) {
    await step(`mobile-${view}-sem-overflow-da-pagina`, async () => {
      await openView(view);
      if (view === 'workbooks' && (await state()).workbooks.length) await page.getByRole('button', { name: 'Usar na operação', exact: true }).waitFor({ state: 'visible' });
      await checkLayout(view);
      await screenshot(`mobile-${view}`);
    });
  }

  await step('menu-mobile-abre-navega-e-recolhe', async () => {
    await openView('dashboard');
    await page.getByRole('button', { name: 'Abrir menu', exact: true }).click();
    await page.locator('.sidebar.mobile-open').waitFor({ state: 'visible' });
    await screenshot('mobile-menu');
    await page.getByRole('navigation').getByRole('button', { name: 'Estoque', exact: true }).click();
    await page.getByRole('heading', { name: 'Estoque', exact: true }).waitFor({ state: 'visible' });
    assert.equal(await page.locator('.sidebar.mobile-open').count(), 0);
    await checkLayout('inventory-after-menu');
  });

  await step('mobile-assistente', async () => {
    await page.getByRole('button', { name: 'Assistente', exact: true }).click();
    const assistant = page.getByRole('region', { name: 'Converse com a Oficina', exact: true });
    await assistant.waitFor({ state: 'visible' });
    await assistant.locator('.wa-history-loading').waitFor({ state: 'hidden' });
    await checkLayout('assistant');
    await screenshot('mobile-assistente');
    await openView('dashboard');
  });
} catch (error) {
  report.steps.push({ name: 'preparacao-ou-execucao', status: 'failed', error: errorDetails(error) });
  console.error(error.stack || error.message);
} finally {
  try { if (context) await context.close(); } catch (error) { report.warnings.push(`Falha ao fechar contexto: ${error.message}`); }
  try { if (browser) await browser.close(); } catch (error) { report.warnings.push(`Falha ao fechar navegador: ${error.message}`); }
  if (server) await new Promise((done) => { server.closeAllConnections(); server.close(done); });
  if (app) app.locals.store.close();
  const failures = report.steps.filter((entry) => entry.status === 'failed').length;
  const runtimeErrors = report.pageErrors.length + report.consoleErrors.length + report.httpErrors.length + report.requestFailures.length;
  report.status = failures || runtimeErrors ? 'failed' : 'passed';
  report.completedAt = new Date().toISOString();
  report.summary = { passed: report.steps.filter((entry) => entry.status === 'passed').length, failed: failures, skipped: report.steps.filter((entry) => entry.status === 'skipped').length, runtimeErrors, screenshots: report.screenshots.length, blockedExternalRequests: report.blockedRequests.length };
  const reportPath = join(artifacts, 'report.json');
  writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8');
  console.log(JSON.stringify({ status: report.status, ...report.summary, report: reportPath }, null, 2));
  if (report.status !== 'passed') process.exitCode = 1;
}

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createApp } from '../server/main.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = join(root, 'artifacts', 'qa', `conversation-${new Date().toISOString().replace(/[:.]/g, '-')}`);
const shots = join(output, 'screenshots'); mkdirSync(shots, { recursive: true });
const port = 4322, base = `http://127.0.0.1:${port}`;
const report = { steps: [], errors: [], screenshots: [], startedAt: new Date().toISOString(), isolatedDataDir: join(output, 'data'), microphone: 'Simulated SpeechRecognition only; no real microphone permission, audio or external AI call.' };
const app = createApp({ dataDir: report.isolatedDataDir, allowedPorts: [port] });
const server = await new Promise(done => { const value = app.listen(port, '127.0.0.1', () => done(value)); });
const { chromium } = await import(pathToFileURL(process.env.WILLIAN_PLAYWRIGHT_MODULE || 'E:\\PESSOAL\\Projeto gta\\.tools\\qa\\node_modules\\playwright\\index.mjs').href);
let browser, page;
let navigationIndex = 0;
async function request(path, body) { const response = await fetch(`${base}${path}`, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}); const result = await response.json(); assert.ok(response.ok, JSON.stringify(result)); return result; }
const state = () => request('/api/state');
async function snapshot(name) { const path = join(shots, `${name}.png`); await page.screenshot({ path, fullPage: false, animations: 'disabled' }); report.screenshots.push(path); }
async function step(name, operation) { try { await operation(); report.steps.push({ name, ok: true }); console.log(`PASS ${name}`); } catch (error) { report.steps.push({ name, ok: false, error: error.message }); await snapshot(`failure-${name.replace(/[^a-z0-9-]/gi, '-')}`).catch(() => {}); throw error; } }
async function go(view) { await page.goto(`${base}/?qa=${++navigationIndex}#${view}`); await page.locator('.loading-screen').waitFor({ state: 'hidden' }); await page.locator('.main-content').waitFor({ state: 'visible' }); if (view === 'chat') await page.locator('.wa-history-loading').waitFor({ state: 'hidden' }); }
async function send(message) { const input = page.getByLabel('Mensagem para o assistente', { exact: true }); await input.fill(message); await page.getByRole('button', { name: 'Enviar mensagem', exact: true }).click(); await page.locator('.wa-thinking').waitFor({ state: 'hidden', timeout: 15000 }); }
async function layout(name) { const dimensions = await page.evaluate(() => ({ width: innerWidth, doc: document.documentElement.scrollWidth, height: innerHeight, docHeight: document.documentElement.scrollHeight, composer: document.querySelector('.wa-composer')?.getBoundingClientRect().toJSON() })); assert.ok(dimensions.doc <= dimensions.width + 1, `${name}: overflow horizontal ${JSON.stringify(dimensions)}`); if (name.includes('chat')) { assert.ok(dimensions.composer, 'Composer must be present'); assert.ok(dimensions.composer.bottom <= dimensions.height + 1, `${name}: composer outside viewport`); } }
try {
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'pt-BR', timezoneId: 'America/Sao_Paulo', reducedMotion: 'reduce' });
  await context.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  await context.addInitScript(() => {
    window.__voiceText = 'resumo do dia';
    window.SpeechRecognition = class {
      start() { this.onstart?.(); setTimeout(() => { this.onresult?.({ results: [[{ transcript: window.__voiceText }]] }); this.onend?.(); }, 150); }
      stop() { this.onend?.(); }
      abort() {}
    };
  });
  page = await context.newPage(); page.setDefaultTimeout(10000);
  page.on('pageerror', error => report.errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') report.errors.push(message.text()); });
  await step('chat-is-home-and-brand-is-oficina', async () => {
    await page.goto(base); await page.getByRole('heading', { name: 'Oficina', exact: true }).waitFor();
    assert.match(await page.title(), /^Oficina/); await layout('chat-home'); await snapshot('desktop-chat-home');
    assert.equal((await state()).orders.length, 0);
  });
  await step('voice-transcription-auto-send-uses-chat', async () => {
    await page.getByLabel('Enviar ao terminar de falar', { exact: true }).check();
    await page.getByRole('button', { name: 'Falar com a Oficina', exact: true }).click();
    await page.locator('.wa-message.is-user').getByText('resumo do dia', { exact: true }).waitFor();
    await page.locator('.wa-thinking').waitFor({ state: 'hidden' });
    assert.ok((await state()).chatMessages.some(message => message.role === 'assistant'));
  });
  await step('mechanic-and-commission-rules-through-ui', async () => {
    await go('team'); await page.getByRole('button', { name: 'Novo mecânico', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Novo mecânico', exact: true });
    await dialog.getByLabel('Nome *', { exact: true }).fill('Carlos');
    await dialog.getByLabel('Usar uma regra de comissão específica para este mecânico', { exact: true }).check();
    await dialog.getByLabel('Comissão sobre produtos (%)', { exact: true }).fill('5');
    await dialog.getByLabel('Comissão da mão de obra', { exact: true }).selectOption('both');
    await dialog.getByLabel('Comissão sobre serviços (%)', { exact: true }).fill('20');
    await dialog.getByLabel('Comissão por hora (R$)', { exact: true }).fill('30');
    await dialog.getByRole('button', { name: 'Salvar mecânico', exact: true }).click(); await dialog.waitFor({ state: 'hidden' });
    const mechanic = (await state()).mechanics[0]; assert.equal(mechanic.commission.hourlyRate, 30);
    await snapshot('desktop-equipe');
  });
  let inventory;
  await step('inventory-photo-and-real-supplier-offers', async () => {
    inventory = await request('/api/inventory', { sku: 'F01', name: 'Filtro de óleo', quantity: 0, minQuantity: 2, cost: 20, salePrice: 45, unit: 'un' });
    for (let index = 0; index < 3; index++) { const supplier = await request('/api/suppliers', { name: `Fornecedor QA ${index + 1}`, phone: `4199999000${index}`, active: true }); await request('/api/supplierOffers', { supplierId: supplier.id, inventoryId: inventory.id, productName: 'Filtro de óleo F01', unitPrice: 20 + index * 5, shippingCost: 5, deliveryDays: index, stockQuantity: 10, checkedAt: new Date().toISOString(), compatibility: 'Aplicação a conferir pelo código F01' }); }
    await go('inventory'); await page.getByRole('button', { name: 'Editar Filtro de óleo', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Editar item de estoque', exact: true });
    await dialog.locator('input[type=file]').setInputFiles({ name: 'peca-qa.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aVUsAAAAASUVORK5CYII=', 'base64') });
    await dialog.locator('.image-picker-item img').waitFor();
    await dialog.getByRole('button', { name: 'Salvar alterações', exact: true }).click(); await dialog.waitFor({ state: 'hidden' });
    assert.equal((await state()).inventory[0].imageIds.length, 1);
  });
  let order;
  await step('one-conversation-creates-os-finances-and-three-suppliers', async () => {
    await go('chat');
    await send('Criar OS para cliente Maria da Silva; placa DEF2G34; veículo Volkswagen Gol; mecânico Carlos; serviço Troca de óleo 1 x 120; peça F01 2 x 45; 2 horas');
    await page.locator('.conversation-result').waitFor();
    const current = await state(); assert.equal(current.orders.length, 1); order = current.orders[0];
    const result = await request(`/api/orders/${order.id}/summary`);
    assert.equal(result.summary.revenue, 210); assert.equal(result.summary.totalCommission, 88.5); assert.equal(result.summary.grossContribution, 81.5);
    assert.match(await page.locator('.chat-mini-metrics button').nth(2).innerText(), /88,50/);
    assert.equal(await page.locator('.supplier-option').count(), 3);
    assert.equal(current.inventory[0].quantity, 0); await layout('chat-result'); await snapshot('desktop-chat-os-fornecedores');
    const response = await fetch(`${base}/api/orders/${order.id}/pdf`); assert.equal(response.status, 200); assert.ok(response.headers.get('content-type').includes('pdf')); assert.equal(Buffer.from(await response.arrayBuffer()).subarray(0,5).toString(), '%PDF-');
  });
  await step('supplier-request-is-a-draft-with-review-link', async () => {
    await page.locator('.supplier-option').first().getByRole('button', { name: 'Preparar pedido', exact: true }).click();
    await page.locator('.wa-thinking').waitFor({ state: 'hidden' });
    const requestCard = page.locator('.conversation-request'); await requestCard.waitFor();
    const href = await requestCard.getByRole('link', { name: /Revisar no WhatsApp/ }).getAttribute('href'); assert.match(href, /^https:\/\/wa\.me\//);
    assert.equal((await state()).contactRequests[0].status, 'draft');
  });
  await step('receive-stock-from-chat-and-complete-os-with-confirmation', async () => {
    await send('Receber estoque F01; quantidade 5; custo 20');
    assert.equal((await state()).inventory[0].quantity, 5);
    await send(`concluir OS ${order.number}`);
    const proposal = page.locator('.wa-proposal').filter({ has: page.getByRole('button', { name: 'Confirmar', exact: true }) }).last(); await proposal.getByRole('button', { name: 'Confirmar', exact: true }).click();
    await page.locator('.wa-proposal-label').getByText('Confirmada', { exact: true }).waitFor();
    const current = await state(); assert.equal(current.orders[0].status, 'completed'); assert.equal(current.inventory[0].quantity, 3);
    await go('chat'); assert.ok(await page.locator('.conversation-result').count());
    await snapshot('desktop-chat-historico');
  });
  await step('settings-provider-model-and-web-search', async () => {
    await go('integrations'); await page.getByLabel('Modo do assistente', { exact: true }).selectOption('openai');
    assert.ok((await page.getByLabel('Modelo *', { exact: true }).inputValue()).length > 0);
    await page.getByLabel(/Pesquisar fornecedores na web quando faltarem peças/).check();
    // Do not save a provider or key: this test remains local and makes no API calls.
  });
  await step('dark-chat-and-mobile-views', async () => {
    await go('chat'); await page.getByRole('button', { name: 'Ativar tema escuro', exact: true }).click(); await snapshot('desktop-chat-escuro'); await page.getByRole('button', { name: 'Ativar tema claro', exact: true }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    for (const view of ['chat', 'team', 'suppliers', 'services', 'inventory']) { await go(view); await layout(view); await snapshot(`mobile-${view}`); }
  });
  await step('manual-inventory-keeps-unset-cost-unknown', async () => {
    await page.setViewportSize({ width: 1440, height: 1000 }); await go('inventory');
    await page.getByRole('button', { name: 'Novo item', exact: true }).click();
    let dialog = page.getByRole('dialog', { name: 'Novo item de estoque', exact: true });
    await dialog.getByLabel('Nome da peça / material *', { exact: true }).fill('Peça com custo pendente');
    await dialog.getByLabel('Código / SKU *', { exact: true }).fill('SEM-CUSTO');
    assert.equal(await dialog.getByLabel('Custo unitário (R$)', { exact: true }).inputValue(), '');
    await dialog.getByRole('button', { name: 'Salvar item de estoque', exact: true }).click(); await dialog.waitFor({ state: 'hidden' });
    assert.equal((await state()).inventory.find(item => item.sku === 'SEM-CUSTO').costKnown, false);
    await page.getByRole('button', { name: 'Editar Peça com custo pendente', exact: true }).click();
    dialog = page.getByRole('dialog', { name: 'Editar item de estoque', exact: true });
    assert.equal(await dialog.getByLabel('Custo unitário (R$)', { exact: true }).inputValue(), '');
    await dialog.getByLabel('Custo unitário (R$)', { exact: true }).fill('7');
    await dialog.getByRole('button', { name: 'Salvar alterações', exact: true }).click(); await dialog.waitFor({ state: 'hidden' });
    const item = (await state()).inventory.find(item => item.sku === 'SEM-CUSTO');
    assert.equal(item.costKnown, true); assert.equal(item.cost, 7);
  });
  assert.deepEqual(report.errors, []);
  report.status = 'passed';
} catch (error) { report.status = 'failed'; report.failure = error.stack; console.error(error.stack); process.exitCode = 1; }
finally { await browser?.close(); await new Promise(done => server.close(done)); app.locals.store.close(); report.finishedAt = new Date().toISOString(); writeFileSync(join(output, 'report.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify({ status: report.status, steps: report.steps, report: join(output, 'report.json'), screenshots: report.screenshots, errors: report.errors })); }

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createStore } from '../server/db.mjs';
import { registerVehicleImageRoutes } from '../server/vehicle-images.mjs';
import { registerPlatformRoutes } from '../server/platform.mjs';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'oficina-vehicles-'));
  const store = createStore(directory), routes = new Map();
  const app = { use() {}, ...Object.fromEntries(['get', 'post', 'patch'].map(method => [method, (path, handler) => routes.set(`${method} ${path}`, handler)])) };
  registerVehicleImageRoutes(app, store);
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const customer = store.save('customers', { name: 'Pessoa que não pode aparecer na pesquisa', document: '11144477735', phone: '11987654321' });
  let serial = 1000;
  const vehicle = input => store.save('vehicles', { customerId: customer.id, plate: `ABC${serial++}`, make: 'Volkswagen', model: 'Gol', year: 2020, ...input });
  async function call(method, path, req = {}) {
    let result, status = 200, error;
    const response = { status(code) { status = code; return this; }, json(body) { result = body; return this; } };
    await routes.get(`${method} ${path}`)({ query: {}, body: {}, params: {}, oficinaIdentity: { role: 'admin' }, ...req }, response, cause => { error = cause; });
    if (error) throw error;
    return { status, body: result };
  }
  const image = id => call('get', '/api/vehicles/model-image', { query: { vehicleId: id } }).then(result => result.body);
  return { directory, store, app, routes, customer, vehicle, call, image };
}

function page(title, { index = 1, license = 'CC BY-SA 4.0', mime = 'image/jpeg', url, sourceUrl, author = '<a href="https://commons.wikimedia.org/wiki/User:Example">Fotógrafo &amp; equipe</a>' } = {}) {
  return { title: `File:${title}`, index, imageinfo: [{ mime, thumburl: url || `https://upload.wikimedia.org/wikipedia/commons/a/ab/${encodeURIComponent(title)}`, descriptionurl: sourceUrl || `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(title)}`, extmetadata: { LicenseShortName: { value: license }, Artist: { value: author } } }] };
}
const commons = pages => ({ query: { pages: Object.fromEntries(pages.map((entry, index) => [index + 1, entry])) } });

test('model illustration rejects Golf for Gol, strips attribution markup and never queries customer data', async t => {
  const { store, customer, vehicle, image } = fixture(t);
  const gol = vehicle({ model: 'Gol 1.0 Flex', color: 'Prata' });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url: String(url), options });
    assert.equal(new URL(url).origin, 'https://commons.wikimedia.org');
    return Response.json(commons([page('Volkswagen Golf.jpg', { index: 1 }), page('Volkswagen Gol.jpg', { index: 2 })]));
  });
  const result = await image(gol.id);
  assert.equal(result.image.title, 'Volkswagen Gol.jpg');
  assert.equal(result.image.author, 'Fotógrafo & equipe'); assert.equal(result.image.illustrative, true);
  const outgoing = decodeURIComponent(JSON.stringify(calls));
  for (const privateValue of [gol.plate, customer.name, customer.document, customer.phone]) assert.equal(outgoing.includes(privateValue), false);
  const query = new URL(calls[0].url).searchParams.get('gsrsearch');
  assert.equal(query, 'Volkswagen gol filetype:bitmap');
  assert.equal(calls[0].options.redirect, 'error'); assert.ok(calls[0].options.signal instanceof AbortSignal);
  const secondCustomer = store.save('customers', { name: 'Outro cliente' });
  const equivalent = vehicle({ customerId: secondCustomer.id, model: 'Gol 1.0 Flex', color: 'Azul' });
  assert.equal((await image(equivalent.id)).cached, true); assert.equal(calls.length, 1, 'illustrations are shared by model, never by customer');
});

test('model matching preserves brand and full model identity including numeric models and aliases', async t => {
  const { store, vehicle, image } = fixture(t); let providerPages = [];
  t.mock.method(globalThis, 'fetch', async () => Response.json(commons(providerPages)));
  const scenarios = [
    { make: 'Volkswagen', model: 'Gol', rejected: 'Volkswagen Golf.jpg', accepted: null },
    { make: 'Ford', model: 'Ranger', rejected: 'Polaris Ranger.jpg', accepted: 'Ford Ranger.jpg' },
    { make: 'Tesla', model: 'Model 3', rejected: 'Tesla Model S.jpg', accepted: 'Tesla Model 3.jpg' },
    { make: 'Land Rover', model: 'Range Rover Sport', rejected: 'Land Rover Range Rover.jpg', accepted: 'Land Rover Range Rover Sport.jpg' },
    { make: 'VW', model: 'VW/Gol 1.0 Flex 2020', rejected: 'Volkswagen Golf.jpg', accepted: 'Volkswagen Gol.jpg' },
    { make: 'GM', model: 'Onix', rejected: 'Fiat Onix.jpg', accepted: 'Chevrolet Onix.jpg' },
    { make: 'Peugeot', model: '2008', rejected: 'Peugeot 208.jpg', accepted: 'Peugeot 2008.jpg' },
    { make: 'Ford', model: 'F-1000', rejected: 'Ford F-100.jpg', accepted: 'Ford F1000.jpg' },
  ];
  for (const scenario of scenarios) {
    store.raw.exec('DELETE FROM vehicle_model_images');
    const item = vehicle({ make: scenario.make, model: scenario.model });
    providerPages = [page(scenario.rejected)];
    assert.equal((await image(item.id)).image, null, `${scenario.make} ${scenario.model} must reject ${scenario.rejected}`);
    if (scenario.accepted) {
      store.raw.exec('DELETE FROM vehicle_model_images');
      providerPages = [page(scenario.rejected), page(scenario.accepted, { index: 2 })];
      assert.equal((await image(item.id)).image?.title, scenario.accepted);
    }
  }
});

test('illustrations accept only explicit supported licenses and HTTPS URLs without embedded credentials', async t => {
  const { store, vehicle, image } = fixture(t); const item = vehicle(); let providerPage;
  t.mock.method(globalThis, 'fetch', async () => Response.json(commons([providerPage])));
  for (const change of [
    { license: 'CC BY-NC 4.0' }, { license: 'CC BY-ND 4.0' }, { license: 'CC BY-NC-SA 4.0' }, { license: 'CC BY' }, { license: 'CC BY-SA 4.0 extra terms' },
    { mime: 'image/svg+xml' }, { url: 'http://upload.wikimedia.org/Gol.jpg' }, { url: 'https://images.example.test/Gol.jpg' },
    { url: 'https://usuario:segredo@upload.wikimedia.org/Gol.jpg' }, { sourceUrl: 'https://usuario:segredo@commons.wikimedia.org/wiki/File:Gol.jpg' },
    { url: 'https://upload.wikimedia.org:8443/Gol.jpg' }, { sourceUrl: 'https://commons.wikimedia.org.example.test/File:Gol.jpg' },
  ]) {
    store.raw.exec('DELETE FROM vehicle_model_images'); providerPage = page('Volkswagen Gol.jpg', change);
    assert.equal((await image(item.id)).image, null, `must reject ${JSON.stringify(change)}`);
  }
  for (const license of ['CC BY 4.0', 'CC BY-SA 3.0', 'CC-BY-SA-4.0', 'CC0', 'CC0 1.0', 'Public domain', 'Public domain mark 1.0']) {
    store.raw.exec('DELETE FROM vehicle_model_images'); providerPage = page('Volkswagen Gol.jpg', { license });
    assert.equal((await image(item.id)).image?.license, license);
  }
});

test('strict image matching bypasses legacy cache and provider failures leave a safe empty illustration', async t => {
  const { store, vehicle, image } = fixture(t); const item = vehicle(); let calls = 0; let payload = commons([page('Volkswagen Gol.jpg')]);
  store.raw.prepare('INSERT INTO vehicle_model_images(model_key,data,created_at) VALUES(?,?,?)').run('volkswagen gol 2020', JSON.stringify({ image: { title: 'Volkswagen Golf.jpg', url: 'https://upload.wikimedia.org/golf.jpg' } }), Date.now());
  t.mock.method(globalThis, 'fetch', async () => { calls++; return Response.json(payload); });
  assert.equal((await image(item.id)).image.title, 'Volkswagen Gol.jpg'); assert.equal(calls, 1);
  assert.equal((await image(item.id)).cached, true); assert.equal(calls, 1);
  store.raw.prepare('UPDATE vehicle_model_images SET created_at=?').run(Date.now() - 8 * 86400000);
  payload = null;
  const result = await image(item.id); assert.equal(result.image, null); assert.match(result.reason, /indisponível no momento/);
  assert.equal(calls, 2);
  const withoutMake = vehicle({ make: '', model: 'Veículo não identificado' });
  assert.equal((await image(withoutMake.id)).image, null); assert.equal(calls, 2);
  await assert.rejects(image('missing-vehicle'), error => error.status === 404);
});

test('vehicle photo references, color and fuel survive partial edits and reject invalid changes atomically', t => {
  const { store, vehicle } = fixture(t); const photo = randomUUID();
  const saved = vehicle({ plate: 'abc-1d23', color: ' Prata ', fuel: 'Flex', imageIds: [photo], year: 2020, km: 50000 });
  assert.equal(saved.plate, 'ABC1D23'); assert.equal(saved.color, 'Prata'); assert.equal(saved.fuel, 'Flex'); assert.deepEqual(saved.imageIds, [photo]);
  const updated = store.save('vehicles', { km: 51000 }, saved.id);
  assert.equal(updated.color, 'Prata'); assert.equal(updated.fuel, 'Flex'); assert.equal(updated.year, 2020); assert.deepEqual(updated.imageIds, [photo]);
  assert.throws(() => store.save('vehicles', { color: { invalid: true } }, saved.id), /Cor deve ser texto/);
  assert.throws(() => store.save('vehicles', { imageIds: Array.from({ length: 6 }, () => randomUUID()) }, saved.id), /até 5 arquivos/);
  assert.throws(() => store.save('vehicles', { year: 2020.5 }, saved.id), /inteiro/);
  assert.deepEqual(store.get('vehicles', saved.id).imageIds, [photo]);
  const cleared = store.save('vehicles', { imageIds: [], color: 'Azul' }, saved.id);
  assert.deepEqual(cleared.imageIds, []); assert.equal(cleared.color, 'Azul'); assert.equal(cleared.km, 51000);
});

test('vehicle provider credentials stay encrypted and local plate lookup does not call a paid provider', async t => {
  const { app, directory, store, vehicle, call } = fixture(t);
  registerPlatformRoutes(app, store, directory);
  const item = vehicle({ color: 'Branco', fuel: 'Flex' });
  const secret = 'fake-token-only-for-an-isolated-test'; let outgoing = 0;
  t.mock.method(globalThis, 'fetch', async () => { outgoing++; throw new Error('A paid provider must never be called by this test'); });
  const configured = await call('patch', '/api/platform/vehicle-provider', { body: { enabled: true, token: secret } });
  assert.deepEqual(configured.body, { provider: 'placafipe', enabled: true, hasToken: true });
  const stored = store.getSetting('vehicleProvider'); assert.equal(typeof stored.token, 'object'); assert.equal(JSON.stringify(stored).includes(secret), false);
  const visible = await call('get', '/api/platform/vehicle-provider'); assert.equal(JSON.stringify(visible.body).includes(secret), false); assert.equal('token' in visible.body, false);
  assert.equal(JSON.stringify(store.state()).includes(secret), false);
  const local = await call('post', '/api/vehicles/lookup', { body: { plate: item.plate } });
  assert.equal(local.body.source, 'cadastro'); assert.equal(local.body.vehicle.color, 'Branco'); assert.equal(local.body.vehicle.fuel, 'Flex'); assert.equal(outgoing, 0);
});

test('metadata edits and explicit branch counts preserve a product stored only outside the main branch', t => {
  const { store, customer } = fixture(t);
  store.registerBranches([{ id: 'main', name: 'Matriz', active: true }, { id: 'branch-b', name: 'Filial B', active: true }]);
  const item = store.save('inventory', { sku: 'BRANCH-ONLY', name: 'Somente filial', branchId: 'branch-b', quantity: 6, cost: 10, salePrice: 30 });
  assert.equal(store.branchStock(item.id, 'main'), 0); assert.equal(store.branchStock(item.id, 'branch-b'), 6);
  store.save('inventory', { salePrice: 40 }, item.id);
  assert.equal(store.get('inventory', item.id).quantity, 6);
  store.save('inventory', { branchId: 'main', quantity: 0, salePrice: 45 }, item.id);
  assert.equal(store.get('inventory', item.id).quantity, 6); assert.equal(store.branchStock(item.id, 'branch-b'), 6);
  const quote = store.save('quotes', { branchId: 'branch-b', customerId: customer.id, items: [{ kind: 'part', inventoryId: item.id, description: item.name, quantity: 5, unitPrice: 45 }] });
  store.approveQuote(quote.id); store.convertQuote(quote.id);
  assert.throws(() => store.save('inventory', { branchId: 'branch-b', quantity: 4 }, item.id), /reservado/);
  store.save('inventory', { branchId: 'main', quantity: 2 }, item.id);
  assert.equal(store.get('inventory', item.id).quantity, 8); assert.equal(store.branchStock(item.id, 'branch-b'), 6); assert.equal(store.branchStock(item.id, 'main'), 2);
  const state = store.state().inventory.find(row => row.id === item.id);
  assert.equal(state.availableQuantity, 3); assert.equal(state.branchBalances.find(row => row.branchId === 'branch-b').availableQuantity, 1);
});

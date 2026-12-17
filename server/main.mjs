import express from 'express';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createStore, DomainError } from './db.mjs';
import { registerWorkbookRoutes } from './workbooks.mjs';
import { registerAssistantRoutes } from './assistant.mjs';
import { registerOperationsRoutes } from './operations.mjs';
import { registerAttachmentRoutes } from './attachments.mjs';
import { registerPlatformRoutes } from './platform.mjs';
import { registerBusinessRoutes } from './business.mjs';
import { registerWorkshopRoutes } from './workshop.mjs';
import { registerVehicleImageRoutes } from './vehicle-images.mjs';
import {registerAccountRoutes} from './account.mjs';
import {registerAgentRoutes} from './agents.mjs';
import {registerReadinessRoutes} from './readiness.mjs';

const projectDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const writable = new Set(['customers', 'vehicles', 'inventory', 'quotes', 'orders', 'records']);
const exportable = new Set(['customers', 'vehicles', 'inventory', 'quotes', 'orders', 'records', 'invoices']);

function csvValue(value) {
  let content = value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  if (typeof value === 'string' && /^[\s]*[=+@\-\t\r]/.test(content)) content = `'${content}`;
  return `"${content.replaceAll('"', '""')}"`;
}

export function createApp({ dataDir = process.env.OFICINA_DATA_DIR || process.env.WILLIAN_DATA_DIR || join(projectDir, 'data'), allowedPorts, cloud = false, sessionSecret } = {}) {
  const app = express();
  const store = createStore(resolve(dataDir));
  const normalizedDataDir = process.platform === 'win32' ? resolve(dataDir).toLowerCase() : resolve(dataDir);
  const instanceId = createHash('sha256').update(normalizedDataDir).digest('hex').slice(0, 16);
  const port = Number(process.env.PORT || 4319);
  const publicPort = process.env.WILLIAN_PUBLIC_PORT;
  if (publicPort && (!/^\d+$/.test(publicPort) || Number(publicPort) < 1024 || Number(publicPort) > 65535)) throw new Error('WILLIAN_PUBLIC_PORT deve estar entre 1024 e 65535.');
  const permittedPorts = new Set((allowedPorts || [port, 4319, 5174, ...(publicPort ? [Number(publicPort)] : [])]).map(String));
  const localhost = new Set(['127.0.0.1', 'localhost', '[::1]']);
  app.locals.store = store;
  app.disable('x-powered-by');
  app.set('trust proxy', false);

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Permissions-Policy', 'camera=(), geolocation=(), microphone=(self)');
    // Cloud requests have already passed authentication and origin checks in cloud-runtime.mjs.
    if (cloud) return next();
    try {
      const allowedPort = (value) => permittedPorts.has(value) || value === String(req.socket.localPort);
      const host = new URL(`http://${req.headers.host || ''}`);
      if (!localhost.has(host.hostname) || !allowedPort(host.port || '80')) throw new Error('host');
      if (req.headers.origin) {
        const origin = new URL(req.headers.origin);
        if (!['http:', 'https:'].includes(origin.protocol) || !localhost.has(origin.hostname) || !allowedPort(origin.port || (origin.protocol === 'https:' ? '443' : '80'))) throw new Error('origin');
      }
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && req.headers['sec-fetch-site'] === 'cross-site') throw new Error('cross-site');
      next();
    } catch {
      res.status(403).json({ error: 'Este aplicativo aceita acesso somente pela sua origem local.' });
    }
  });
  app.use(express.json({ limit: '2mb' }));
  app.get('/api/health', (_req, res) => res.json({ ok: true, app: 'oficina', version: '0.4.0', instanceId, database: cloud ? 'postgresql' : 'sqlite', mode: cloud ? 'cloud' : 'local' }));

  const platform = registerPlatformRoutes(app, store, resolve(dataDir), { cloud, sessionSecret });
  const business = registerBusinessRoutes(app, store, resolve(dataDir), { cloud });
  const workshop = registerWorkshopRoutes(app, store, resolve(dataDir), { cloud, onStoreFulfillment: entry => business.fulfillStoreOrder(entry) });
  const transitionOrder = store.transitionOrder;
  store.transitionOrder = (id, status) => {
    if (status === 'completed' && store.get('orders', id).status !== 'completed') workshop.service.assertOrderCompletion(id);
    return transitionOrder(id, status);
  };
  registerVehicleImageRoutes(app, store);
  const attachments = registerAttachmentRoutes(app, store, resolve(dataDir));
  const operations = registerOperationsRoutes(app, store, resolve(dataDir));
  const workbooks = registerWorkbookRoutes(app, store, resolve(dataDir), { cloud });
  const assistant = registerAssistantRoutes(app, store, resolve(dataDir), { resolveAttachments: attachments.resolveAttachments, business, workshop: workshop.service, workbooks });
  const account=registerAccountRoutes(app,store);
  const agents=registerAgentRoutes(app,store,{business,workshop:workshop.service,workbooks,assistant,cloud});
  assistant.attachAgents(agents);app.locals.agents=agents;
  const readiness=registerReadinessRoutes(app,store);

  app.get('/api/state', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(platform.filterState({ ...store.state(), ...business.state(), ...workshop.state(), ...(workbooks?.state?.() || {}), ...(assistant?.state?.() || {}), ...(operations?.state?.() || {}), ...(attachments?.state?.() || {}), ...platform.state(req), ...account.state(req), ...agents.state(), ...readiness.state(req), runtime: { mode: cloud ? 'cloud' : 'local', storage: cloud ? 'postgresql' : 'sqlite', uploadLimitMb: cloud ? 3 : 20 } }, req));
  });
  app.post('/api/quotes/:id/approve', (req, res) => res.json(store.approveQuote(req.params.id)));
  app.post('/api/quotes/:id/convert', (req, res) => res.json(store.convertQuote(req.params.id)));
  app.post('/api/orders/:id/status', (req, res) => res.json(store.transitionOrder(req.params.id, req.body?.status)));
  app.post('/api/orders/:id/invoice', (req, res) => res.json(store.prepareInvoice(req.params.id)));

  app.get('/api/invoices/:id/export', (req, res) => {
    const invoice = store.get('invoices', req.params.id);
    res.setHeader('Content-Disposition', `attachment; filename="${invoice.number}-rascunho.json"`);
    res.type('application/json').send(JSON.stringify(invoice, null, 2));
  });
  app.get('/api/export/:collection', (req, res) => {
    if (!exportable.has(req.params.collection)) throw new DomainError('Exportação indisponível.', 404);
    const rows = store.list(req.params.collection);
    const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
    const csv = '\uFEFF' + [columns.map(csvValue).join(';'), ...rows.map((row) => columns.map((key) => csvValue(row[key])).join(';'))].join('\r\n');
    res.setHeader('Content-Disposition', `attachment; filename="${req.params.collection}-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.type('text/csv; charset=utf-8').send(csv);
  });
  app.get('/api/:collection/:id', (req, res, next) => {
    if (!exportable.has(req.params.collection)) return next();
    res.json(store.get(req.params.collection, req.params.id));
  });
  app.get('/api/:collection', (req, res, next) => {
    if (!exportable.has(req.params.collection) && req.params.collection !== 'activities') return next();
    res.json(store.list(req.params.collection));
  });
  app.post('/api/:collection', (req, res, next) => {
    if (!writable.has(req.params.collection)) return next();
    res.status(201).json(store.save(req.params.collection, req.body));
  });
  app.patch('/api/:collection/:id', (req, res, next) => {
    if (!writable.has(req.params.collection)) return next();
    res.json(store.save(req.params.collection, req.body, req.params.id));
  });
  app.use('/api', (_req, res) => res.status(404).json({ error: 'Rota não encontrada.' }));

  const dist = join(projectDir, 'dist');
  if (existsSync(join(dist, 'index.html'))) {
    app.use(express.static(dist, { index: false, etag: true, maxAge: '1h' }));
    app.get('/{*path}', (_req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.sendFile(join(dist, 'index.html'));
    });
  } else {
    app.get('/', (_req, res) => res.type('text').send('Servidor da oficina ativo. Execute npm run build para gerar a interface ou npm run dev para desenvolvimento.'));
  }
  app.use((error, _req, res, _next) => {
    let status = error.status || error.statusCode || 500;
    if (!Number.isInteger(status) || status < 400 || status > 599) status = 500;
    if (error.code === 'LIMIT_FILE_SIZE') status = 413;
    if (error instanceof SyntaxError && error.type === 'entity.parse.failed') status = 400;
    const message = error.code === 'LIMIT_FILE_SIZE' ? 'O arquivo excede o limite permitido.' : status >= 500 ? 'Não foi possível concluir a operação. Consulte o registro do servidor.' : error.message;
    if (status >= 500) console.error(`[${new Date().toISOString()}] ${error.name || 'Error'}: ${error.message}`);
    res.status(status).json({ error: message, ...(error.details ? { details: error.details } : {}) });
  });
  return app;
}

const isDirect = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isDirect) {
  const port = Number(process.env.PORT || 4319);
  const host = process.env.HOST || '127.0.0.1';
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('PORT deve ser um número entre 1024 e 65535.');
  if (!['127.0.0.1', '0.0.0.0'].includes(host)) throw new Error('HOST deve ser 127.0.0.1 ou 0.0.0.0.');
  const app = createApp();
  const server = app.listen(port, host, () => console.log(`Central da oficina disponível em http://127.0.0.1:${port} (escuta ${host})`));
  let closing = false,agentTickBusy=false;
  const agentTimer=setInterval(async()=>{if(closing||agentTickBusy)return;agentTickBusy=true;try{await app.locals.agents.tick();}catch(error){console.error('Agenda de agentes: '+(error.status?error.message:'falha na execução'));}finally{agentTickBusy=false;}},30000);agentTimer.unref();
  const shutdown = () => {
    if (closing) return;
    closing = true;clearInterval(agentTimer);
    server.close(() => { app.locals.store.close(); process.exit(0); });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

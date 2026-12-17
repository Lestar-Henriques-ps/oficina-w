import { randomBytes, randomUUID, scryptSync, timingSafeEqual, createHash, createHmac, createCipheriv, createDecipheriv } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DomainError } from './db.mjs';
import { createIntake, receiveStock } from './operations.mjs';
import { workbookAccessCategory } from './workbooks.mjs';

const COOKIE = '__Host-oficina_user';
const HOURS = 12 * 60 * 60;
export const ACCESS_ROLES = { admin: 'Administrador', manager: 'Gestor', operator: 'Operação', finance: 'Financeiro', viewer: 'Consulta' };
const hash = value => createHash('sha256').update(Buffer.isBuffer(value) ? value : String(value)).digest('hex');
const canonical = value => JSON.stringify(value, (_key, entry) => entry && typeof entry === 'object' && !Array.isArray(entry) ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry);
const same = (a, b) => timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));
const fail = (message, status = 400) => { throw new DomainError(message, status); };
const text = (value, max = 200) => { if (typeof value !== 'string' || value.length > max) fail('Texto inválido.'); return value.trim(); };
const now = () => new Date().toISOString();
function authorizationPath(value) {
  let path;
  try { path = decodeURIComponent(value); } catch { fail('Caminho da solicitação inválido.'); }
  if (/[\u0000-\u001f\u007f]/.test(path)) fail('Caminho da solicitação inválido.');
  return path.toLowerCase().replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
}
export function readUserSession(req, secret, at = Date.now(), { allowLocal = false } = {}) {
  const cookieName = allowLocal ? 'oficina_user_local' : COOKIE;
  const cookie = String(req.headers.cookie || '').split(';').map(part => part.trim()).find(part => part.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  if (!cookie || cookie.length > 2048 || !secret) return null;
  const [body, signature, extra] = cookie.split('.');
  if (extra || !signature || !same(signature, createHmac('sha256', secret).update(body).digest('base64url'))) return null;
  try { const value = JSON.parse(Buffer.from(body, 'base64url')); return typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 100 && Number.isInteger(value.version) && value.version > 0 && Number.isSafeInteger(value.exp) && value.exp > at / 1000 && value.exp <= at / 1000 + HOURS + 1 ? value : null; } catch { return null; }
}
function userSession(member, secret) {
  const body = Buffer.from(JSON.stringify({ id: member.id, version: member.version, exp: Math.floor(Date.now() / 1000) + HOURS })).toString('base64url');
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}
function passwordHash(password) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 1000) fail('A senha precisa ter entre 12 e 1.000 caracteres.');
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(password, salt, 32).toString('hex')}`;
}
function checkPassword(password, digest) {
  if (typeof password !== 'string' || password.length > 1000) return false;
  const [salt, expected] = String(digest || '').split(':');
  if (!salt || !expected) return false;
  return same(scryptSync(password, salt, 32).toString('hex'), expected);
}
function publicUser(user) { return { id: user.id, name: user.name, email: user.email, role: user.role, active: user.active, createdAt: user.createdAt, updatedAt: user.updatedAt }; }
function keyFor(dataDir) {
  if (process.env.OFICINA_ENCRYPTION_KEY) {
    if (!/^[a-fA-F0-9]{64}$/.test(process.env.OFICINA_ENCRYPTION_KEY)) fail('A chave de proteção do ambiente deve conter 64 caracteres hexadecimais.', 503);
    return Buffer.from(process.env.OFICINA_ENCRYPTION_KEY, 'hex');
  }
  const file = join(dataDir, '.platform-key');
  if (!existsSync(file)) { try { writeFileSync(file, randomBytes(32), { mode: 0o600, flag: 'wx' }); } catch (error) { if (error.code !== 'EEXIST') throw error; } }
  const key = readFileSync(file); if (key.length !== 32) fail('A chave local de proteção está inválida. Restaure-a a partir do backup.', 503); return key;
}
function encrypt(value, key) { const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv); const body = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]); return { iv: iv.toString('hex'), tag: cipher.getAuthTag().toString('hex'), data: body.toString('hex') }; }
function decrypt(value, key) { const cipher = createDecipheriv('aes-256-gcm', key, Buffer.from(value.iv, 'hex')); cipher.setAuthTag(Buffer.from(value.tag, 'hex')); return Buffer.concat([cipher.update(Buffer.from(value.data, 'hex')), cipher.final()]).toString('utf8'); }

export function registerPlatformRoutes(app, store, dataDir, { cloud = false, sessionSecret = process.env.OFICINA_SESSION_SECRET || '' } = {}) {
  store.raw.exec(`CREATE TABLE IF NOT EXISTS platform_users(id TEXT PRIMARY KEY,email TEXT NOT NULL UNIQUE COLLATE NOCASE,data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS platform_tokens(id TEXT PRIMARY KEY,digest TEXT NOT NULL UNIQUE,data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS platform_vehicle_cache(plate TEXT PRIMARY KEY,data TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS platform_attempts(bucket TEXT PRIMARY KEY,failures INTEGER NOT NULL,started_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS platform_api_requests(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,result TEXT NOT NULL CHECK(json_valid(result)),created_at TEXT NOT NULL);`);
  const users = () => store.raw.prepare('SELECT data FROM platform_users ORDER BY email').all().map(row => JSON.parse(row.data));
  const tokens = () => store.raw.prepare('SELECT data FROM platform_tokens ORDER BY id').all().map(row => JSON.parse(row.data));
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);
  const assertAdmin = req => { if (req.oficinaIdentity?.role !== 'admin') fail('Esta ação é reservada ao administrador.', 403); };
  const sessionKey = sessionSecret || hash(keyFor(dataDir));
  const hasUsers = () => Boolean(store.raw.prepare('SELECT 1 FROM platform_users LIMIT 1').get());
  const cookieName = cloud ? COOKIE : 'oficina_user_local';
  const setSession = (res, member, { clearMaster = false } = {}) => {
    const cookie = `${cookieName}=${userSession(member, sessionKey)}; Path=/; HttpOnly; ${cloud ? 'Secure; ' : ''}SameSite=Strict; Max-Age=${HOURS}`;
    res.setHeader('Set-Cookie', cloud && clearMaster ? [cookie, '__Host-oficina_session=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0'] : cookie);
  };
  const hasTable = name => Boolean(store.raw.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  function financialWorkbookIds() {
    if (!hasTable('wb_workbooks')) return new Set();
    const financial = new Set(hasTable('wb_imports') ? store.raw.prepare("SELECT DISTINCT workbook_id FROM wb_imports WHERE target='records'").all().map(row => row.workbook_id) : []);
    for (const row of store.raw.prepare('SELECT id,data_json FROM wb_workbooks').all()) {
      try { if (workbookAccessCategory(JSON.parse(row.data_json)) === 'financial') financial.add(row.id); }
      catch { financial.add(row.id); } // Invalid or legacy metadata must not turn into an authorization bypass.
    }
    return financial;
  }
  const canUseAssistant = role => ['admin', 'manager'].includes(role);
  function filterActivities(activities, role) {
    return (activities || []).filter(item => {
      if (!canUseAssistant(role) && item.type === 'assistant') return false;
      if (role !== 'operator') return true;
      if (['records', 'invoices'].includes(item.detail?.collection)) return false;
      return !/^(?:finance_|order_receivable$|purchase_|cash_|pos_sale$|fiscal_|nfe_xml_|invoice_|workbook$|import$)/.test(item.type || '');
    });
  }
  function filterState(value, req) {
    const role = req?.oficinaIdentity?.role;
    let result = { ...value, activities: filterActivities(value.activities, role) };
    if (!canUseAssistant(role)) result = { ...result, chatMessages: [], proposals: [], agents: {items:[],runs:[],templates:[]} };
    if (role === 'operator') {
      const financial = financialWorkbookIds();
      result = { ...result, records: [], invoices: [], business: { branches: (value.business?.branches || []).map(({ id, name, active }) => ({ id, name, active })) }, workbooks: (value.workbooks || []).filter(row => row.accessCategory !== 'financial' && !financial.has(row.id)), dashboard: { ...value.dashboard, cashBalance: 0 } };
    }
    return result;
  }

  app.post('/api/auth/login', route((req, res) => {
    const email = text(req.body?.email || '', 254).toLowerCase();
    const bucket = hash(`${email}:${req.socket?.remoteAddress || ''}`), time = Date.now();
    const attempt = store.raw.prepare('SELECT * FROM platform_attempts WHERE bucket=?').get(bucket);
    if (attempt && time - attempt.started_at < 900000 && attempt.failures >= 8) fail('Muitas tentativas. Aguarde 15 minutos.', 429);
    const user = users().find(row => row.email === email && row.active);
    if (!user || !checkPassword(req.body?.password, user.passwordHash)) {
      store.raw.prepare('INSERT INTO platform_attempts(bucket,failures,started_at) VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET failures=CASE WHEN started_at<? THEN 1 ELSE failures+1 END,started_at=CASE WHEN started_at<? THEN excluded.started_at ELSE started_at END').run(bucket, time, time - 900000, time - 900000);
      fail('E-mail ou senha inválidos.', 401);
    }
    store.raw.prepare('DELETE FROM platform_attempts WHERE bucket=?').run(bucket);
    setSession(res, user, { clearMaster: true });
    store.addActivity('sign_in', `Acesso de ${user.name}`, { userId: user.id });
    res.json({ required: true, authenticated: true, user: publicUser(user), workshop: 'Oficina' });
  }));

  app.use('/api', (req, res, next) => {
    try {
      const path = authorizationPath(req.path);
      const publicRead = ['GET', 'HEAD'].includes(req.method) && (/^\/public\/catalog(?:\/images\/[^/]+)?$/.test(path) || path === '/health');
      if (publicRead || (path === '/public/shop-orders' && req.method === 'POST')) return next();
      if (path === '/auth/logout' && req.method === 'POST') {
        res.setHeader('Set-Cookie', `${cookieName}=; Path=/; HttpOnly; ${cloud ? 'Secure; ' : ''}SameSite=Strict; Max-Age=0`);
        return res.json({ authenticated: false, required: cloud || hasUsers() });
      }
      const preliminary = readUserSession(req, sessionKey, Date.now(), { allowLocal: !cloud });
      const member = preliminary && users().find(row => row.id === preliminary.id && row.version === preliminary.version && row.active);
      const bootstrap = !cloud && !hasUsers();
      let identity = member ? publicUser(member) : req.oficinaMaster === true || bootstrap ? { id: 'owner', name: 'Responsável pela oficina', role: 'admin', active: true } : null;
      const integrationRoute = /^\/v1(?:\/|$)/.test(path);
      if (integrationRoute) {
        const match = /^Bearer\s+(ofc_[a-zA-Z0-9_-]{43})$/i.exec(String(req.headers.authorization || ''));
        if (!match) fail('Use uma credencial Bearer própria para acessar a API de integração.', 401);
        const token = match[1];
        const row = store.raw.prepare('SELECT data FROM platform_tokens WHERE digest=?').get(hash(token));
        const saved = row && JSON.parse(row.data);
        if (!saved?.active || (saved.expiresAt && (!Number.isFinite(Date.parse(saved.expiresAt)) || Date.parse(saved.expiresAt) <= Date.now()))) fail('Credencial da API inválida ou expirada.', 401);
        if (!saved.scopes.includes('read') || (!['GET', 'HEAD'].includes(req.method) && !saved.scopes.includes('write'))) fail('A credencial permite apenas consulta.', 403);
        identity = { id: saved.id, name: saved.name, role: 'integration', scopes: saved.scopes };
      }
      req.oficinaIdentity = identity;
      if (path === '/auth/session' && req.method === 'GET') return res.json({ required: cloud || hasUsers(), authenticated: Boolean(identity), user: identity, bootstrap, workshop: 'Oficina' });
      if (!identity) return res.status(401).json({ error: 'Entre na Oficina para continuar.', code: 'AUTH_REQUIRED' });
      if (identity.role === 'integration' && !integrationRoute) fail('A credencial só pode acessar a API de integração.', 403);
      const write = !['GET', 'HEAD'].includes(req.method);
      const readOnlyPost = req.method === 'POST' && (/^\/(?:workshop\/labels\/pdf|operations\/intake\/preview|operations\/suppliers\/search)$/.test(path) || /^\/workbooks\/[^/]+\/preview$/.test(path));
      if (write && identity.role === 'viewer' && !readOnlyPost && !(path === '/account' && req.method === 'PATCH') && !(path === '/account/password' && req.method === 'POST')) fail('Seu perfil permite apenas consultas.', 403);
      if (!canUseAssistant(identity.role) && /^\/(?:agents|chat|actions|chatmessages)(?:\/|$)/.test(path)) fail('O histórico e as ações do assistente são reservados a administradores e gestores.', 403);
      if (identity.role === 'operator') {
        const restrictedModule = /^\/(?:business|settings|integrations|platform|maintenance|records|invoices)(?:\/|$)/.test(path);
        const restrictedExport = /^\/(?:export|workbooks\/export)\/(?:records|invoices)(?:\/|$)/.test(path) || /^\/orders\/[^/]+\/invoice$/.test(path);
        const workshopConfiguration = /^\/workshop\/(?:settings|checklist-templates|labor-rates|service-times|similar-groups|label-templates|custom-fields|store-products|store-orders)(?:\/|$)/.test(path);
        if (restrictedModule || restrictedExport || (write && (path === '/operations/settings' || workshopConfiguration))) fail('Seu perfil não tem acesso a esta operação.', 403);
        if (path.startsWith('/workbooks')) {
          const headers = req.body?.headers;
          const financialHeaders = Array.isArray(headers) && headers.length <= 100 && workbookAccessCategory({ sheets: [{ grid: [headers], headerRow: 0, columnCount: headers.length }] }) === 'financial';
          if (req.body?.target === 'records' || req.body?.template === 'records' || financialHeaders) fail('Seu perfil não pode trabalhar com planilhas financeiras.', 403);
          const financial = financialWorkbookIds(), id = path.split('/')[2];
          if (id && financial.has(id)) fail('Esta planilha contém registros financeiros e exige um perfil autorizado.', 403);
          const originalJson = res.json.bind(res);
          res.json = value => originalJson(value?.workbooks ? { ...value, workbooks: value.workbooks.filter(row => row.accessCategory !== 'financial' && !financial.has(row.id)) } : value);
        }
      }
      const financeStoreOperation = req.method === 'POST' && /^\/workshop\/store-orders(?:\/[^/]+\/status)?$/.test(path);
      if (identity.role === 'finance' && write && !readOnlyPost && !financeStoreOperation && (/^\/(?:settings|integrations|platform|maintenance|workshop)(?:\/|$)/.test(path) || path === '/operations/settings')) fail('Seu perfil não permite alterar este módulo.', 403);
      if (path === '/activities') {
        const originalJson = res.json.bind(res);
        res.json = value => originalJson(Array.isArray(value) ? filterActivities(value, identity.role) : value);
      }
      next();
    } catch (error) { next(error); }
  });

  app.post('/api/account/password', (req,res,next) => {
    try {
      const identity=req.oficinaIdentity;
      if(identity.id==='owner')fail('A senha geral é administrada no ambiente da Oficina. Crie seu usuário individual em Usuários para ter uma senha pessoal.',409);
      const user=users().find(row=>row.id===identity.id&&row.active);
      if(!user||!checkPassword(req.body?.currentPassword,user.passwordHash))fail('A senha atual está incorreta.',401);
      const updated={...user,passwordHash:passwordHash(req.body?.newPassword),version:(user.version||0)+1,updatedAt:now()};
      store.raw.prepare('UPDATE platform_users SET data=? WHERE id=?').run(JSON.stringify(updated),user.id);
      setSession(res,updated,{clearMaster:true});res.json({ok:true,message:'Senha atualizada. As outras sessões deste usuário foram encerradas.'});
    }catch(error){next(error);}
  });

  app.get('/api/platform/users', (req, res) => { assertAdmin(req); res.json({ users: users().map(publicUser), roles: ACCESS_ROLES }); });
  const saveUser = (req, res) => {
    assertAdmin(req);
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) fail('Envie um cadastro válido.');
    const result = store.transaction(() => {
      const firstLocal = !cloud && !hasUsers();
      const old = req.params.id ? users().find(user => user.id === req.params.id) : null;
      if (req.params.id && !old) fail('Usuário não encontrado.', 404);
      const input = { ...old, ...req.body }, email = text(input.email || '', 254).toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail('Informe um e-mail válido.');
      const name = text(input.name || ''); if (!name || !Object.hasOwn(ACCESS_ROLES, input.role)) fail('Informe nome e perfil do usuário.');
      if (input.active !== undefined && typeof input.active !== 'boolean') fail('O estado do usuário deve ser ativo ou desativado.');
      if (users().some(user => user.email === email && user.id !== old?.id)) fail('Este e-mail já está cadastrado.', 409);
      if (firstLocal && (input.role !== 'admin' || input.active === false)) fail('O primeiro usuário local precisa ser um administrador ativo.');
      if (old?.id === req.oficinaIdentity.id && (input.active === false || input.role !== 'admin')) fail('Mantenha seu próprio acesso administrativo ativo.');
      const value = { id: old?.id || randomUUID(), name, email, role: input.role, active: input.active !== false, passwordHash: req.body.password ? passwordHash(req.body.password) : old?.passwordHash || passwordHash(''), version: (old?.version || 0) + 1, createdAt: old?.createdAt || now(), updatedAt: now() };
      store.raw.prepare('INSERT INTO platform_users(id,email,data) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET email=excluded.email,data=excluded.data').run(value.id, email, JSON.stringify(value));
      store.addActivity('user_updated', `Acesso de ${name} ${old ? 'atualizado' : 'criado'}`, { userId: value.id, role: value.role });
      return { value, old, firstLocal };
    });
    if (result.firstLocal || result.value.id === req.oficinaIdentity.id) setSession(res, result.value);
    res.status(result.old ? 200 : 201).json(publicUser(result.value));
  };
  app.post('/api/platform/users', saveUser); app.patch('/api/platform/users/:id', saveUser);
  app.get('/api/platform/tokens', (req, res) => { assertAdmin(req); res.json({ tokens: tokens().map(({ id, name, scopes, active, lastFour, expiresAt, createdAt }) => ({ id, name, scopes, active, lastFour, expiresAt, createdAt })) }); });
  app.post('/api/platform/tokens', (req, res) => {
    assertAdmin(req); const name = text(req.body?.name || ''); if (!name) fail('Informe o nome da integração.');
    const inputScopes = req.body?.scopes || ['read']; if (!Array.isArray(inputScopes) || inputScopes.some(scope => !['read','write'].includes(scope)) || !inputScopes.includes('read')) fail('Permissões inválidas.');
    const scopes = [...new Set(inputScopes)];
    const token = `ofc_${randomBytes(32).toString('base64url')}`;
    const value = { id: randomUUID(), name, scopes, active: true, lastFour: token.slice(-4), createdAt: now(), expiresAt: req.body?.expiresAt || null };
    if (value.expiresAt && (typeof value.expiresAt !== 'string' || !Number.isFinite(Date.parse(value.expiresAt)) || Date.parse(value.expiresAt) <= Date.now())) fail('Informe uma validade futura.');
    if (value.expiresAt) value.expiresAt = new Date(value.expiresAt).toISOString();
    store.raw.prepare('INSERT INTO platform_tokens(id,digest,data) VALUES(?,?,?)').run(value.id, hash(token), JSON.stringify(value));
    res.status(201).json({ ...value, token });
  });
  app.post('/api/platform/tokens/:id/revoke', (req, res) => { assertAdmin(req); const token = tokens().find(item => item.id === req.params.id); if (!token) fail('Chave não encontrada.', 404); token.active = false; store.raw.prepare('UPDATE platform_tokens SET data=? WHERE id=?').run(JSON.stringify(token), token.id); res.json({ id: token.id, active: false }); });

  app.get('/api/v1/catalog', (_req, res) => res.json({ products: store.state().inventory, services: store.list('services') }));
  app.get('/api/v1/customers', (_req, res) => res.json({ customers: store.list('customers'), vehicles: store.list('vehicles') }));
  app.get('/api/v1/orders', (_req, res) => res.json({ orders: store.list('orders') }));
  function apiWrite(req, operation, fn) {
    const externalKey = text(req.get('Idempotency-Key') || '', 160);
    if (!/^[a-zA-Z0-9._:-]{1,160}$/.test(externalKey)) fail('Informe Idempotency-Key com letras, números, ponto, hífen, dois-pontos ou sublinhado.');
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) fail('Envie um objeto JSON válido.');
    const key = `api:${hash(`${req.oficinaIdentity.id}:${operation}:${externalKey}`)}`, fingerprint = hash(canonical(req.body));
    return store.transaction(() => {
      const previous = store.raw.prepare('SELECT fingerprint,result FROM platform_api_requests WHERE id=?').get(key);
      if (previous) { if (previous.fingerprint !== fingerprint) fail('Esta Idempotency-Key já foi usada com outro conteúdo neste endpoint.', 409); return JSON.parse(previous.result); }
      const result = fn(key);
      store.raw.prepare('INSERT INTO platform_api_requests(id,fingerprint,result,created_at) VALUES(?,?,?,?)').run(key, fingerprint, JSON.stringify(result), now());
      return result;
    });
  }
  app.post('/api/v1/customers', (req, res) => res.status(201).json(apiWrite(req, 'customers', () => store.save('customers', { ...req.body, source: 'api' }))));
  app.post('/api/v1/orders', (req, res) => res.status(201).json(apiWrite(req, 'orders', key => createIntake(store, req.body, { idempotencyKey: key }))));
  app.post('/api/v1/stock/receive', (req, res) => res.json(apiWrite(req, 'stock/receive', key => receiveStock(store, { ...req.body, requestId: key }))));
  app.get('/api/platform/api-spec', (req, res) => { assertAdmin(req); res.json({ version: 'v1', authentication: 'Authorization: Bearer <token>', writeHeaders: ['Content-Type: application/json', 'Origin: endereço público da Oficina', 'Idempotency-Key: identificador único para criação de cliente, ordem ou recebimento'], idempotency: 'Repita a mesma chave e o mesmo JSON para tentar novamente. A chave tem escopo por credencial e endpoint; alterar o conteúdo retorna 409.', endpoints: ['GET /api/v1/catalog','GET /api/v1/customers','GET /api/v1/orders','POST /api/v1/customers','POST /api/v1/orders','POST /api/v1/stock/receive'], orderExample: { customer: { name: 'Cliente' }, vehicle: { plate: 'ABC1D23', make: 'Marca', model: 'Modelo' }, items: [{ kind: 'service', description: 'Serviço', quantity: 1, unitPrice: 100 }], branchId: 'main' } }); });

  app.get('/api/platform/vehicle-provider', (req, res) => { assertAdmin(req); const setting = store.getSetting('vehicleProvider') || {}; res.json({ provider: 'placafipe', enabled: setting.enabled === true, hasToken: Boolean(setting.token), documentation: 'https://doc.placafipe.com.br/api/getplaca.html' }); });
  app.patch('/api/platform/vehicle-provider', (req, res) => {
    assertAdmin(req); const old = store.getSetting('vehicleProvider') || {};
    const value = { ...old, enabled: req.body.enabled === true };
    if (req.body.token) value.token = encrypt(text(req.body.token, 1000), keyFor(dataDir));
    if (req.body.clearToken === true) { delete value.token; value.enabled = false; }
    if (value.enabled && !value.token) fail('Informe a credencial da consulta veicular.');
    store.setSetting('vehicleProvider', value); res.json({ provider: 'placafipe', enabled: value.enabled, hasToken: Boolean(value.token) });
  });
  app.post('/api/vehicles/lookup', route(async (req, res) => {
    const plate = text(req.body?.plate || '', 12).toUpperCase().replace(/[\s-]/g, '');
    if (!/^[A-Z]{3}[0-9][A-Z0-9][0-9]{2}$/.test(plate)) fail('Informe uma placa brasileira válida.');
    const cached = store.raw.prepare('SELECT data FROM platform_vehicle_cache WHERE plate=?').get(plate);
    if (cached && req.body.refresh !== true) return res.json({ ...JSON.parse(cached.data), cached: true });
    const existing = store.list('vehicles').find(vehicle => vehicle.plate === plate);
    if (existing && req.body.refresh !== true) return res.json({ vehicle: { plate, make: existing.make, model: existing.model, year: existing.year, color: existing.color || '', fuel: existing.fuel || '' }, source: 'cadastro', cached: true });
    const setting = store.getSetting('vehicleProvider') || {};
    if (!setting.enabled || !setting.token) fail('Ative a consulta veicular em Configurações com a credencial do provedor. O cadastro manual continua disponível.', 409);
    let response, payload;
    try { response = await fetch('https://api.placafipe.com.br/getplaca', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ placa: plate, token: decrypt(setting.token, keyFor(dataDir)) }), redirect: 'error', signal: AbortSignal.timeout(15000) }); const raw = await response.text(); if (raw.length > 100000) throw new Error(); payload = JSON.parse(raw); } catch { fail('O provedor de consulta veicular não respondeu. Tente novamente mais tarde.', 502); }
    if (!response.ok || payload.codigo !== 1 || !payload.informacoes_veiculo) fail('O provedor não retornou o veículo. Confira a placa, a credencial e o saldo da conta.', 422);
    const source = payload.informacoes_veiculo;
    const clean = value => String(value || '').slice(0, 150);
    const year = Number(source.ano_modelo || source.ano);
    const result = { vehicle: { plate, make: clean(source.marca), model: clean(source.modelo), color: clean(source.cor), fuel: clean(source.combustivel), year: Number.isInteger(year) && year > 1900 && year < 2100 ? year : null }, source: 'Placa Fipe', consultedAt: now(), cached: false };
    store.raw.prepare('INSERT INTO platform_vehicle_cache(plate,data,created_at) VALUES(?,?,?) ON CONFLICT(plate) DO UPDATE SET data=excluded.data,created_at=excluded.created_at').run(plate, JSON.stringify(result), now());
    res.json(result);
  }));
  app.get('/api/maintenance/backup', route(async (req, res) => {
    assertAdmin(req); store.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const { packWorkspace } = await import('./cloud-runtime.mjs');
    const backup = await packWorkspace(dataDir);
    res.type('application/gzip').attachment(`oficina-backup-${now().slice(0,10)}.oficina.gz`).send(backup.data);
  }));
  app.get('/api/maintenance/backups', route(async (req, res) => { assertAdmin(req); res.json({ backups: req.oficinaBackupStore ? await req.oficinaBackupStore.list() : [], automatic: Boolean(req.oficinaBackupStore), retentionDays: 7 }); }));
  app.get('/api/maintenance/backups/:id/download', route(async (req, res) => { assertAdmin(req); if (!req.oficinaBackupStore) fail('Histórico de backups disponível no ambiente em nuvem.', 409); const backup = await req.oficinaBackupStore.get(req.params.id); if (!backup) fail('Backup não encontrado.', 404); res.type('application/gzip').attachment(`oficina-${backup.date}.oficina.gz`).send(backup.snapshot); }));
  return {
    state(req) { const identity = req?.oficinaIdentity || { id: 'owner', role: 'admin', name: 'Responsável pela oficina' }; return { access: { user: identity, roles: ACCESS_ROLES, users: identity.role === 'admin' ? users().map(publicUser) : [], unlimitedUsers: true, bootstrap: !cloud && !hasUsers(), vehicleLookupEnabled: store.getSetting('vehicleProvider')?.enabled === true } }; },
    filterState,
  };
}

import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect } from 'node:net';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = resolve(process.env.OFICINA_DATA_DIR || process.env.WILLIAN_DATA_DIR || join(root, 'data'));
const port = Number(process.env.PORT || 4319);
const url = `http://127.0.0.1:${port}`;
const normalizedDataDir = process.platform === 'win32' ? dataDir.toLowerCase() : dataDir;
const expectedInstance = createHash('sha256').update(normalizedDataDir).digest('hex').slice(0, 16);
const noOpen = process.argv.includes('--no-open');

if (process.argv.includes('--help')) {
  console.log('node scripts/start.mjs [--no-open]\nInicia a central local em segundo plano e abre o navegador. Os registros ficam em data/server.log.');
  process.exit(0);
}
if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Use Node.js 24 ou superior.');
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('PORT deve estar entre 1024 e 65535.');
if (!existsSync(join(root, 'dist', 'index.html'))) throw new Error('A interface ainda não foi gerada. Execute npm run build ou abra Iniciar-Oficina.cmd.');

function portIsListening() {
  return new Promise((done) => {
    const socket = connect({ host: '127.0.0.1', port });
    let finished = false;
    const finish = (value) => { if (finished) return; finished = true; socket.destroy(); done(value); };
    socket.setTimeout(700, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}
async function probe() {
  try {
    const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1000) });
    if (!response.ok) return 'other';
    const body = await response.json();
    return body.ok === true && body.app === 'oficina' && body.instanceId === expectedInstance ? 'ready' : 'other';
  } catch {
    return await portIsListening() ? 'other' : 'offline';
  }
}
function openBrowser() {
  if (noOpen) return;
  const options = { cwd: root, detached: true, windowsHide: true, stdio: 'ignore' };
  const child = process.platform === 'win32'
    ? spawn('cmd.exe', ['/d', '/c', `start "" "${url}"`], options)
    : process.platform === 'darwin' ? spawn('open', [url], options) : spawn('xdg-open', [url], options);
  child.on('error', () => console.log(`Abra ${url} no seu navegador.`));
  child.unref();
}

let state = await probe();
if (state === 'other') throw new Error(`A porta ${port} está sendo usada por outro aplicativo ou outra cópia deste projeto. Nenhum processo foi encerrado.`);
if (state === 'offline') {
  mkdirSync(dataDir, { recursive: true });
  const logPath = join(dataDir, 'server.log');
  const log = openSync(logPath, 'a');
  let spawnError;
  const child = spawn(process.execPath, [join(root, 'server', 'main.mjs')], {
    cwd: root, detached: true, windowsHide: true, stdio: ['ignore', log, log],
    env: { ...process.env, NODE_ENV: 'production', PORT: String(port), WILLIAN_DATA_DIR: dataDir },
  });
  child.on('error', (error) => { spawnError = error; });
  child.unref();
  closeSync(log);
  const deadline = Date.now() + 8000;
  do {
    await new Promise((done) => setTimeout(done, 250));
    if (spawnError) throw spawnError;
    state = await probe();
  } while (state === 'offline' && Date.now() < deadline);
  if (state !== 'ready') {
    const tail = existsSync(logPath) ? readFileSync(logPath, 'utf8').trim().split(/\r?\n/).slice(-6).join('\n') : '';
    throw new Error(`Não foi possível iniciar a central. Confira data/server.log.${tail ? `\n${tail}` : ''}`);
  }
}
console.log(`Central da oficina pronta: ${url}`);
openBrowser();

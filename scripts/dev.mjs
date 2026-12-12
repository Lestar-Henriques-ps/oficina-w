import { spawn } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
if (Number(process.versions.node.split('.')[0]) < 24) {
  console.error('Use Node.js 24 ou superior para executar a central da oficina.');
  process.exit(1);
}
const children = [];
let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) if (child.exitCode === null) child.kill('SIGTERM');
  process.exitCode = code;
}
for (const [entry, args] of [
  [join(root, 'server', 'main.mjs'), []],
  [join(root, 'node_modules', 'vite', 'bin', 'vite.js'), ['--host', '127.0.0.1', '--port', '5174', '--strictPort']],
]) {
  const child = spawn(process.execPath, [entry, ...args], { cwd: root, stdio: 'inherit', env: { ...process.env, NODE_ENV: 'development', PORT: '4319' } });
  children.push(child);
  child.on('error', (error) => { console.error(`Falha ao iniciar: ${error.message}`); stop(1); });
  child.on('exit', (code) => { if (!stopping) stop(code || 0); });
}
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
console.log('Desenvolvimento: http://127.0.0.1:5174 · API: http://127.0.0.1:4319');

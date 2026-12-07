#!/usr/bin/env node
// Checks that a built binary works: it reports its version, starts with an empty data directory, applies the
// migrations, answers /api/health and serves the web app. Usage: node scripts/smoke-binary.mjs [path-to-binary]
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const binary = path.resolve(process.argv[2] ?? path.join(root, 'build', 'binary', process.platform === 'win32' ? 'parsimony.exe' : 'parsimony'));

function fail(message) {
  console.error(`smoke-binary: ${message}`);
  process.exitCode = 1;
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });

const version = execFileSync(binary, ['--version'], { encoding: 'utf8' }).trim();
console.log(`version: ${version}`);

// Run from an empty directory so nothing from the repository (.env, data/) is picked up.
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'parsimony-smoke-'));
const port = await freePort();
const env = { ...process.env, PORT: String(port), HOST: '127.0.0.1', JWT_SECRET: '', DATA_DIR: '', WEB_DIST: '', DATABASE_PATH: '' };
const server = spawn(binary, [], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
server.stdout.on('data', (c) => (log += c));
server.stderr.on('data', (c) => (log += c));
const exited = new Promise((resolve) => server.on('exit', resolve));

try {
  const base = `http://127.0.0.1:${port}`;
  let health;
  for (let i = 0; i < 100 && !health; i++) {
    if (server.exitCode !== null) throw new Error(`the server exited with code ${server.exitCode}`);
    health = await fetch(`${base}/api/health`).then((r) => (r.ok ? r.json() : null), () => null);
    if (!health) await new Promise((r) => setTimeout(r, 200));
  }
  if (!health) throw new Error('/api/health did not answer within 20 s');
  if (health.version !== version) throw new Error(`/api/health reports version ${health.version}, expected ${version}`);
  console.log(`health: ${JSON.stringify(health)}`);

  const page = await fetch(`${base}/some/client/route`);
  const html = await page.text();
  if (!page.ok || !html.includes('<div id="root">')) throw new Error(`the web app was not served (HTTP ${page.status})`);
  const script = /src="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
  const asset = script && (await fetch(base + script, { headers: { 'accept-encoding': 'br' } }));
  if (!asset?.ok) throw new Error(`the web app's script ${script} was not served`);
  console.log(`web app: index.html and ${script} served`);

  if (!fs.existsSync(path.join(cwd, 'data', 'parsimony.sqlite'))) throw new Error('no database was created in ./data');
  if (!log.includes('Applied migrations')) throw new Error('the migrations were not applied');
  console.log('database: created in ./data with migrations applied');
  console.log('OK');
} catch (e) {
  fail(`${e.message}\n--- server output ---\n${log}`);
} finally {
  server.kill();
  await exited;
  fs.rmSync(cwd, { recursive: true, force: true });
}

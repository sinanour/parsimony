#!/usr/bin/env node
// Checks that a built binary works: it reports its version, starts with an empty data directory, applies the
// migrations, answers /api/health and serves the web app. Then it checks what the desktop launcher relies on
// (packaging/desktop/parsimony-desktop.c): `parsimony app --desktop` reports its address, with the setup code, and
// stops gracefully when its standard input closes. Usage: node scripts/smoke-binary.mjs [path-to-binary]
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

if (!process.exitCode) await smokeDesktop();

async function smokeDesktop() {
  // The app's folder (bin.ts appDir) goes in an empty home directory, on every platform.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'parsimony-smoke-home-'));
  const port = await freePort();
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    PORT: String(port),
    HOST: '127.0.0.1',
    JWT_SECRET: '',
    DATA_DIR: '',
    WEB_DIST: '',
    DATABASE_PATH: '',
    ADMIN_EMAIL: '',
    ADMIN_PASSWORD: '',
  };
  const app = spawn(binary, ['app', '--desktop'], { cwd: home, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let log = '';
  app.stderr.on('data', (c) => (log += c));
  const ready = new Promise((resolve) => {
    app.stdout.on('data', (c) => {
      log += c;
      const url = /^PARSIMONY_READY (\S+)\r?$/m.exec(log)?.[1];
      if (url) resolve(url);
    });
  });
  const exited = new Promise((resolve) => app.on('exit', (code, signal) => resolve(signal ?? code)));
  const within = (promise, ms, what) =>
    Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${what} within ${ms / 1000} s`)), ms))]);
  try {
    const url = await within(Promise.race([ready, exited.then((c) => Promise.reject(new Error(`it exited (${c})`)))]), 20000, 'no PARSIMONY_READY line');
    const base = `http://127.0.0.1:${port}`;
    if (!url.startsWith(`${base}/?setup=`)) throw new Error(`PARSIMONY_READY ${url}: expected ${base}/?setup=<code>`);
    if (!(await fetch(`${base}/api/health`)).ok) throw new Error('/api/health did not answer');
    console.log(`desktop: PARSIMONY_READY ${base}/?setup=…`);

    app.stdin.end(); // what the launcher does when it quits
    const code = await within(exited, 10000, 'it did not stop after its standard input closed');
    if (code !== 0) throw new Error(`it exited with ${code} after its standard input closed, expected 0`);
    const stillUp = await fetch(`${base}/api/health`).then(() => true, () => false);
    if (stillUp) throw new Error('the server still answers after exiting');
    console.log('desktop: stopped gracefully when its standard input closed');
    console.log('OK');
  } catch (e) {
    fail(`app --desktop: ${e.message}\n--- output ---\n${log}`);
  } finally {
    app.kill();
    await exited;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

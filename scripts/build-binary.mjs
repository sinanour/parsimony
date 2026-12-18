#!/usr/bin/env node
// Builds Parsimony as one self-contained executable for the platform this runs on: a Node.js single executable
// application (https://nodejs.org/api/single-executable-applications.html) carrying the bundled API server, the
// built web app and the SQLite migrations. The result needs no Node.js, npm or repository on the target machine.
//
//   npm run build:binary                     builds build/binary/parsimony (parsimony.exe on Windows)
//   npm run build:binary -- --skip-web       reuses an existing web-frontend/dist
//   npm run build:binary -- --version 1.2.3  version reported by the binary (default: PARSIMONY_VERSION,
//                                            then a v1.2.3 tag in GITHUB_REF_NAME, then backend-api/package.json)
//
// Needs Node.js 26+. The executable is the Node.js that runs this script, unless that one cannot host a single
// executable application (e.g. Homebrew's, which is built as a shared library): then the official build of the
// same version is downloaded from nodejs.org, checked against its published SHA-256, and cached in build/node/.
// Builds only for the current OS and CPU; the release workflow (.github/workflows/release.yml) runs it on each.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import * as esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const out = path.join(root, 'build', 'binary');
const work = path.join(out, 'work');
const isWindows = process.platform === 'win32';

const { values: args } = parseArgs({
  options: { 'skip-web': { type: 'boolean', default: false }, version: { type: 'string' } },
});

function fail(message) {
  console.error(`build-binary: ${message}`);
  process.exit(1);
}

if (Number(process.versions.node.split('.')[0]) < 26) fail(`Node.js 26 or newer is required (this is ${process.version}).`);

const version =
  args.version ||
  process.env.PARSIMONY_VERSION ||
  /^v(\d+\.\d+\.\d+.*)$/.exec(process.env.GITHUB_REF_NAME ?? '')?.[1] ||
  JSON.parse(fs.readFileSync(path.join(root, 'backend-api', 'package.json'), 'utf8')).version;

const run = (cmd, argv, opts = {}) => execFileSync(cmd, argv, { stdio: 'inherit', cwd: root, ...opts });

/**
 * The system's bsdtar, which also unpacks .zip files: Windows' own tar.exe, not whichever tar comes first on the
 * PATH. Under Git Bash (the release workflow's shell) that is GNU tar, which reads D:\… as a remote host:path.
 */
const systemTar = () => (isWindows ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar');

function* walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(p);
    else yield p;
  }
}

/** A Node.js executable that can host a single executable application. */
async function seaCapableNode() {
  if (!process.config.variables.node_shared) return process.execPath;
  const os = { darwin: 'darwin', linux: 'linux', win32: 'win' }[process.platform];
  if (!os) fail(`no official Node.js build for ${process.platform}`);
  const name = `node-${process.version}-${os}-${process.arch}`;
  const archive = `${name}.${isWindows ? 'zip' : 'tar.gz'}`;
  const cache = path.join(root, 'build', 'node');
  const exe = path.join(cache, name, isWindows ? 'node.exe' : path.join('bin', 'node'));
  if (fs.existsSync(exe)) return exe;

  console.log(`${process.execPath} cannot build a single executable; downloading the official ${archive}`);
  const base = `https://nodejs.org/dist/${process.version}`;
  const get = async (url) => {
    const res = await fetch(url);
    if (!res.ok) fail(`GET ${url}: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  };
  const sums = (await get(`${base}/SHASUMS256.txt`)).toString('utf8');
  const expected = sums.split('\n').find((l) => l.endsWith(`  ${archive}`))?.split(/\s+/)[0];
  if (!expected) fail(`${archive} is not listed in ${base}/SHASUMS256.txt`);
  const data = await get(`${base}/${archive}`);
  const actual = crypto.createHash('sha256').update(data).digest('hex');
  if (actual !== expected) fail(`${archive}: SHA-256 ${actual} does not match the published ${expected}`);
  fs.mkdirSync(cache, { recursive: true });
  const file = path.join(cache, archive);
  fs.writeFileSync(file, data);
  run(systemTar(), ['-xf', file, '-C', cache]);
  fs.rmSync(file);
  return exe;
}

// 1. The web app.
const dist = path.join(root, 'web-frontend', 'dist');
if (!args['skip-web']) run('npm', ['run', 'build', '-w', 'web-frontend'], { shell: isWindows });
if (!fs.existsSync(path.join(dist, 'index.html'))) fail('web-frontend/dist/index.html is missing; build the web app first.');

// 2. The API server and its dependencies, as one ES module.
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(work, { recursive: true });
const bundle = path.join(work, 'parsimony.mjs');
await esbuild.build({
  entryPoints: [path.join(root, 'backend-api', 'src', 'bin.ts')],
  outfile: bundle,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: `node${process.versions.node.split('.')[0]}`,
  define: { __PARSIMONY_VERSION__: JSON.stringify(version) },
  // CommonJS dependencies (nodemailer) require() Node's built-in modules; give the ES module a require for them.
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(process.execPath);" },
  legalComments: 'none',
  logLevel: 'warning',
});

// 3. The files embedded next to it: the web app (without source maps) under web/, migrations under migrations/.
const assets = {};
for (const file of walk(dist)) {
  if (file.endsWith('.map')) continue;
  assets[`web/${path.relative(dist, file).split(path.sep).join('/')}`] = file;
}
const migrations = path.join(root, 'backend-api', 'src', 'migrations');
for (const name of fs.readdirSync(migrations).filter((f) => f.endsWith('.sql'))) {
  assets[`migrations/${name}`] = path.join(migrations, name);
}

// 4. The executable.
const output = path.join(out, isWindows ? 'parsimony.exe' : 'parsimony');
const seaConfig = path.join(work, 'sea-config.json');
fs.writeFileSync(
  seaConfig,
  JSON.stringify(
    {
      main: bundle,
      mainFormat: 'module',
      output,
      disableExperimentalSEAWarning: true,
      useSnapshot: false,
      useCodeCache: false,
      // node:sqlite still announces itself as experimental on some Node.js versions.
      execArgv: ['--disable-warning=ExperimentalWarning'],
      assets,
    },
    null,
    2,
  ),
);
run(await seaCapableNode(), ['--build-sea', seaConfig]);
// Apple Silicon refuses to run unsigned code; an ad-hoc signature is enough for a locally built binary.
if (process.platform === 'darwin') run('codesign', ['--sign', '-', '--force', output]);
fs.rmSync(work, { recursive: true, force: true });

const mb = (fs.statSync(output).size / 1024 / 1024).toFixed(0);
console.log(`Built ${path.relative(root, output)} (Parsimony ${version}, ${process.platform}-${process.arch}, ${mb} MB)`);

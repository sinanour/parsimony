/**
 * Entry point of the standalone binary (scripts/build-binary.mjs):
 *
 *   parsimony                 runs the server (as `npm start`)
 *   parsimony users …         user administration (as `npm run users -- …`)
 *   parsimony demo-data       loads the demo dataset (as `npm run demo-data`)
 *   parsimony --version
 *   parsimony app [command]   as above, but in the user's Parsimony folder rather than the current directory; with
 *                             no command it also opens Parsimony in the browser (the installers' shortcuts run this)
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Where the installed app keeps its .env, database and backups. */
function appDir(): string {
  const home = os.homedir();
  if (process.platform === 'win32') return path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Parsimony');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Parsimony');
  // In a Flatpak, XDG_DATA_HOME is the app's own ~/.var/app/<id>/data.
  return path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'parsimony');
}

// macOS started the executable of Parsimony.app (the DMG's app bundle): run as `parsimony app`. Old versions of
// macOS pass a -psn_… process serial number to apps they launch.
process.argv = process.argv.filter((a, i) => i < 2 || !a.startsWith('-psn_'));
const inAppBundle = process.platform === 'darwin' && /\.app\/Contents\/MacOS\/[^/]+$/.test(process.execPath);
const appMode = process.argv[2] === 'app' || (inAppBundle && process.argv.length === 2);
if (process.argv[2] === 'app') process.argv.splice(2, 1);
// The working directory decides where .env and the data are found (config.ts), so change it before loading
// anything. Inside a Flatpak the working directory means nothing to the user, so the app's folder is always used.
if (appMode || process.env.FLATPAK_ID) {
  const dir = appDir();
  fs.mkdirSync(dir, { recursive: true });
  process.chdir(dir);
}

// While loading, pdfjs warns that it cannot load @napi-rs/canvas (a native addon, which a single executable
// cannot carry) and so cannot polyfill DOMMatrix and Path2D. Those are only used to render pages; text
// extraction, the only thing Parsimony uses pdfjs for, is unaffected. Hide just those lines, just during loading.
const log = console.log;
const canvasWarning = /^Warning: Cannot (load "@napi-rs\/canvas"|polyfill `(DOMMatrix|Path2D)`)/;
console.log = (...args: unknown[]) => {
  if (typeof args[0] !== 'string' || !canvasWarning.test(args[0])) log(...args);
};
const { VERSION } = await import('./app');
console.log = log;

const USAGE = `Parsimony ${VERSION}

Usage:
  parsimony                 Start the server (settings come from the environment and ./.env)
  parsimony users <command> Manage users: list | create | reset-password | set-role (run without a command for help)
  parsimony demo-data       Load a small fictional dataset into an empty database
  parsimony --version       Print the version
  parsimony --help          Print this help
  parsimony app [command]   Run a command in the installed app's folder rather than the current directory;
                            with no command, start the server and open it in the browser

Relative paths, such as the default DATA_DIR (./data), are resolved against the current directory.
The installed app's folder is ${appDir()}.`;

const command = process.argv[2];
// The CLIs read their own arguments from process.argv.slice(2), so drop the subcommand first.
const shift = () => process.argv.splice(2, 1);

switch (command) {
  case undefined:
    if (appMode) await openApp();
    else await import('./index');
    break;
  case 'users':
    shift();
    await import('./cli/users');
    break;
  case 'demo-data':
    shift();
    await import('./cli/demo-data');
    break;
  case '--version':
  case '-v':
    console.log(VERSION);
    break;
  case '--help':
  case '-h':
  case 'help':
    console.log(USAGE);
    break;
  default:
    console.error(`Unknown command: ${command}\n\n${USAGE}`);
    process.exit(2);
}

/** Starts the server unless it is already running, then opens it in the browser. */
async function openApp(): Promise<void> {
  const { loadDotEnv } = await import('./dotenv');
  const { loadConfig } = await import('./config');
  let base: string | undefined;
  try {
    loadDotEnv();
    const { host, port } = loadConfig();
    const local = ['0.0.0.0', '::', ''].includes(host) ? '127.0.0.1' : host;
    base = `http://${local.includes(':') ? `[${local}]` : local}:${port}`;
  } catch {
    // Starting the server below reports the configuration error.
  }
  const running =
    base &&
    (await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(2000) }).then(
      (r) => r.ok,
      () => false,
    ));
  if (running) {
    console.log(`Parsimony is already running on ${base}`);
  } else {
    const server = await import('./index');
    await server.listening;
    // A new installation: hand the one-time setup code to the setup form rather than make the user find the log.
    if (base && server.setupCode) base += `/?setup=${encodeURIComponent(server.setupCode)}`;
  }
  if (base) openBrowser(base);
}

function openBrowser(url: string): void {
  const [command, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['cmd.exe', ['/d', '/c', 'start', '""', `"${url}"`]]
        : ['xdg-open', [url]];
  spawn(command, args, { detached: true, stdio: 'ignore', windowsVerbatimArguments: true })
    .on('error', () => console.log(`Open ${url} in a browser.`))
    .unref();
}

export {};

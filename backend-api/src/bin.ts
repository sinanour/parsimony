/**
 * Entry point of the standalone binary (scripts/build-binary.mjs):
 *
 *   parsimony                 runs the server (as `npm start`)
 *   parsimony users …         user administration (as `npm run users -- …`)
 *   parsimony demo-data       loads the demo dataset (as `npm run demo-data`)
 *   parsimony --version
 */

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

Relative paths, such as the default DATA_DIR (./data), are resolved against the current directory.`;

const command = process.argv[2];
// The CLIs read their own arguments from process.argv.slice(2), so drop the subcommand first.
const shift = () => process.argv.splice(2, 1);

switch (command) {
  case undefined:
    await import('./index');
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

export {};

import path from 'node:path';
import { parseArgs } from 'node:util';
import { deploy, deploymentRoot, logs, rollback, status, updateCerts, users } from './commands';
import { DeployError, Log } from './log';
import { KIND_LABELS, Profiles, type Profile } from './profiles';
import { Prompter } from './prompt';
import { driverFor } from './targets';
import { offerFirstAdmin, setupWizard } from './wizard';

const HELP = `Parsimony deployment

Usage: npm run setup                                   choose a target and enter its settings (guided)
       npm run <command> [-- --profile <name>]         use a target saved by setup
       npm run <command> -- --target [user@]host       SSH mode with deployment/config/.env (no setup needed)
       (or: npm run cli -- <command> … from deployment/)

Targets: Fly.io Sprite, Fly.io Machines, Docker Compose + Caddy on this machine, or an SSH host.

Commands
  setup          Create or edit a deployment target, then optionally deploy it
  targets        List saved targets
  deploy         Deploy the current code (SSH: rolls back automatically if the release isn't healthy)
  rollback       Go back to the previous release (SSH and Sprite targets)
  status         Show the deployment's state
  logs           Show server logs
  update-certs   SSH targets: upload renewed TLS certificates and restart nginx
  users          Run the user CLI, e.g. npm run users -- -- reset-password --email you@example.com

Options
  -P, --profile <name>   A target saved by setup (optional when there is only one)
  -t, --target <host>    SSH target: host, user@host or an ~/.ssh/config alias; "local" for this machine
  -p, --port <n>         SSH port
  -i, --identity <file>  SSH private key
  -d, --dir <path>       Directory on the host (default: parsimony, under the SSH user's home)
      --env-file <file>  Configuration (default: deployment/config/.env)
      --certs <dir>      Certificates (default: deployment/config/certs)
      --build-mode <m>   local (build here, copy images; default) or remote (build on the host)
      --install-docker   Install Docker on a Linux host that doesn't have it (needs passwordless sudo)
      --timeout <s>      Seconds to wait for health checks (default: 180)
      --service <name>   logs: backend or frontend
  -f, --follow           logs: keep streaming
      --tail <n>         logs: lines to show (default: 200)
  -v, --verbose          Show every command and build output
  -h, --help
`;

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const sep = argv.indexOf('--');
  const passthrough = sep >= 0 ? argv.slice(sep + 1) : [];
  const { values, positionals } = parseArgs({
    args: sep >= 0 ? argv.slice(0, sep) : argv,
    allowPositionals: true,
    options: {
      target: { type: 'string', short: 't' },
      profile: { type: 'string', short: 'P' },
      port: { type: 'string', short: 'p' },
      identity: { type: 'string', short: 'i' },
      dir: { type: 'string', short: 'd', default: 'parsimony' },
      'env-file': { type: 'string', default: path.join(deploymentRoot, 'config', '.env') },
      certs: { type: 'string', default: path.join(deploymentRoot, 'config', 'certs') },
      'build-mode': { type: 'string', default: 'local' },
      'install-docker': { type: 'boolean', default: false },
      timeout: { type: 'string', default: '180' },
      service: { type: 'string' },
      follow: { type: 'boolean', short: 'f', default: false },
      tail: { type: 'string', default: '200' },
      verbose: { type: 'boolean', short: 'v', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const command = positionals[0];
  if (values.help || !command) {
    process.stdout.write(HELP);
    return command || values.help ? 0 : 1;
  }
  const log = new Log(values.verbose);
  const profiles = new Profiles(PROFILES_DIR);
  if (command === 'setup') {
    await setupWizard(profiles, log, { profile: values.profile });
    return 0;
  }
  if (command === 'targets') {
    const all = profiles.list();
    if (!all.length) process.stdout.write('No saved targets. Run `npm run setup`.\n');
    for (const t of all) process.stdout.write(`${t.name.padEnd(20)} ${KIND_LABELS[t.kind].padEnd(42)} ${t.deployedAt ? `deployed ${t.deployedAt.slice(0, 16).replace('T', ' ')}` : 'not deployed yet'}\n`);
    return 0;
  }
  if (!values.target) return runProfile(command, await resolveProfile(profiles, values.profile), profiles, log, { follow: !!values.follow, args: passthrough });
  if (values['build-mode'] !== 'local' && values['build-mode'] !== 'remote') throw new DeployError('--build-mode must be local or remote');
  if (values.dir!.includes('..') || /['"$`\\]/.test(values.dir!)) throw new DeployError('--dir must be a plain path');

  const common = {
    target: values.target,
    port: values.port ? Number(values.port) : undefined,
    identity: values.identity,
    dir: values.dir!.replace(/\/+$/, ''),
    verbose: !!values.verbose,
  };
  const healthTimeout = Number(values.timeout);
  const envFile = path.resolve(values['env-file']!);
  const certsDir = path.resolve(values.certs!);

  switch (command) {
    case 'deploy':
      await deploy({ ...common, envFile, certsDir, buildMode: values['build-mode'] as 'local' | 'remote', installDocker: !!values['install-docker'], healthTimeout }, log);
      return 0;
    case 'rollback':
      await rollback({ ...common, healthTimeout }, log);
      return 0;
    case 'status':
      await status(common, log);
      return 0;
    case 'logs':
      await logs({ ...common, service: values.service, follow: !!values.follow, tail: Number(values.tail) || 200 }, log);
      return 0;
    case 'update-certs':
      await updateCerts({ ...common, envFile, certsDir, healthTimeout }, log);
      return 0;
    case 'users':
      return users({ ...common, args: passthrough }, log);
    default:
      throw new DeployError(`Unknown command "${command}". Run with --help.`);
  }
}

const PROFILES_DIR = path.join(deploymentRoot, '.targets');

/** The profile named with --profile, the only one there is, or (on a terminal) the one the user picks. */
async function resolveProfile(profiles: Profiles, name?: string): Promise<Profile> {
  if (name) return profiles.load(name);
  const all = profiles.list();
  if (all.length === 1) return all[0];
  if (!all.length) throw new DeployError('No deployment target yet. Run `npm run setup` (or pass --target <host> to use deployment/config/.env over SSH).');
  if (!process.stdin.isTTY) throw new DeployError(`Several targets are saved (${all.map((t) => t.name).join(', ')}); pass --profile <name>.`);
  const p = new Prompter();
  try {
    return profiles.load(await p.choose('Which target?', all.map((t) => ({ value: t.name, label: `${t.name} (${KIND_LABELS[t.kind]})` }))));
  } finally {
    p.close();
  }
}

async function runProfile(command: string, profile: Profile, profiles: Profiles, log: Log, opts: { follow: boolean; args: string[] }): Promise<number> {
  const driver = driverFor(profile);
  log.info(`Target "${profile.name}" (${KIND_LABELS[profile.kind]})`);
  switch (command) {
    case 'deploy': {
      await driver.deploy(profile, profiles.envPath(profile.name), log);
      const first = !profile.deployedAt;
      profiles.markDeployed(profile);
      if (first && process.stdin.isTTY) {
        const p = new Prompter();
        try {
          await offerFirstAdmin(p, log, profile);
        } finally {
          p.close();
        }
      }
      const url = driver.url(profile, profiles.loadEnv(profile.name));
      if (url) log.ok(`Open ${url}/`);
      return 0;
    }
    case 'rollback':
      await driver.rollback(profile, log);
      return 0;
    case 'status':
      await driver.status(profile, log);
      return 0;
    case 'logs':
      await driver.logs(profile, log, opts.follow);
      return 0;
    case 'users':
      if (!opts.args.length) throw new DeployError('Pass the user command after --, e.g. npm run users -- -- list');
      return driver.users(profile, log, opts.args);
    case 'update-certs':
      if (profile.kind !== 'ssh') throw new DeployError(`${KIND_LABELS[profile.kind]} manages HTTPS certificates itself.`);
      await updateCerts({ target: profile.target, port: profile.port, identity: profile.identity, dir: profile.dir, verbose: log.verbose, envFile: profiles.envPath(profile.name), certsDir: profile.certsDir, healthTimeout: 180 }, log);
      return 0;
    default:
      throw new DeployError(`Unknown command "${command}". Run with --help.`);
  }
}

main().then(
  (code) => process.exit(code),
  (e) => {
    process.stderr.write(`\n✗ ${e instanceof Error ? e.message : String(e)}\n`);
    if (!(e instanceof DeployError) && e instanceof Error && e.stack) process.stderr.write(`${e.stack}\n`);
    process.exit(1);
  },
);

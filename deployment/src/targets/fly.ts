import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { deploymentRoot, repoRoot } from '../commands';
import { DeployError } from '../log';
import type { FlyProfile } from '../profiles';
import { parseEnv } from '../release';
import { run, runVisible, type RunResult } from '../shell';
import { findTool, plainArgs, type TargetDriver } from './types';

export const VOLUME = 'parsimony_data';
const FLY_DIRS = ['~/.fly/bin'];
let flyBin = 'fly';

/** Kept in fly.toml's [env]; everything else in the target's settings goes in as Fly secrets. */
export const FLY_FIXED_ENV = ['DATA_DIR', 'TRUST_PROXY', 'COOKIE_SECURE'];

/**
 * The repository's fly.toml with this target's app and region, and without [env] entries the target's
 * settings provide (those become secrets, which would otherwise be shadowed by or duplicate [env]).
 */
export function renderFlyToml(template: string, opts: { app: string; region: string; settingKeys: string[] }): string {
  let section = '';
  const out: string[] = [];
  for (const line of template.split('\n')) {
    const header = /^\s*\[{1,2}([^\]]+)\]{1,2}\s*$/.exec(line);
    if (header) section = header[1].trim();
    if (!section && /^app\s*=/.test(line)) {
      out.push(`app = "${opts.app}"`);
      continue;
    }
    if (!section && /^primary_region\s*=/.test(line)) {
      out.push(`primary_region = "${opts.region}"`);
      continue;
    }
    const key = /^\s*([A-Z_][A-Z0-9_]*)\s*=/.exec(line)?.[1];
    if (section === 'env' && key && opts.settingKeys.includes(key)) continue;
    out.push(line);
  }
  return `# Generated from the repository's fly.toml for app ${opts.app}.\n${out.join('\n')}`;
}

/** NAME=VALUE lines for `fly secrets import` (fixed [env] keys and empty values left out). */
export function flySecrets(env: Map<string, string>): string {
  return [...env].filter(([k, v]) => v !== '' && !FLY_FIXED_ENV.includes(k)).map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
}

const fly = (args: string[], input?: string) => run(flyBin, args, { input });
async function flyMust(args: string[], what: string, input?: string): Promise<string> {
  const r = await fly(args, input);
  if (r.code !== 0) throw new DeployError(`${what} failed:\n${(r.stderr || r.stdout).trim().split('\n').slice(-15).join('\n')}`);
  return r.stdout;
}
const flyVisible = async (args: string[], what: string) => {
  const code = await runVisible(flyBin, args, { cwd: repoRoot });
  if (code !== 0) throw new DeployError(`${what} failed (exit ${code}).`);
};

async function ensureFly(): Promise<void> {
  const found = await findTool(['fly', 'flyctl'], FLY_DIRS);
  if (!found) throw new DeployError('flyctl is not installed: https://fly.io/docs/flyctl/install/');
  flyBin = found;
}

/** Names in a JSON array of objects with a Name/name field (flyctl's --json listings). */
function jsonNames(text: string): string[] {
  try {
    const data = JSON.parse(text);
    const items: unknown[] = Array.isArray(data) ? data : [];
    return items.map((i) => (i as { Name?: string; name?: string }).Name ?? (i as { name?: string }).name ?? '').filter(Boolean);
  } catch {
    return [];
  }
}

const usersCommand = (args: string[]) => `sh -c 'cd /app && su-exec parsimony npm run --silent users -- ${plainArgs(args).join(' ')}'`;

/** Fly.io Machines: the single-container image on one machine with a volume, stopped when idle. */
export const flyDriver: TargetDriver<FlyProfile> = {
  async setup(p, log, name, existing, env) {
    p.heading('Fly.io Machines');
    p.print('One small machine with a 1 GB volume for the database. It stops when idle and starts on the');
    p.print('next request. The image is built by Fly’s remote builder, so Docker isn’t needed here.');
    for (;;) {
      const found = await findTool(['fly', 'flyctl'], FLY_DIRS);
      if (!found) {
        p.print('\nflyctl is not installed. Install it in another terminal (https://fly.io/docs/flyctl/install/):');
        p.print('  brew install flyctl      # or: curl -L https://fly.io/install.sh | sh');
      } else {
        flyBin = found;
        const who = await fly(['auth', 'whoami']).catch(() => null);
        if (who?.code === 0 && who.stdout.trim()) {
          log.ok(`Signed in to Fly.io as ${who.stdout.trim().split('\n').pop()}`);
          break;
        }
        p.print('\nflyctl is not signed in. In another terminal run:');
        p.print(`  ${flyBin} auth login`);
      }
      if (!(await p.confirm('Done? Check again', true))) throw new DeployError('Install and sign in to flyctl, then run setup again.');
    }
    p.print('\nThe app name becomes the address https://<name>.fly.dev and must be unique across Fly.io.');
    const app = await p.text('App name', {
      default: existing?.app ?? `parsimony-${crypto.randomBytes(3).toString('hex')}`,
      validate: (v) => (/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(v) ? null : 'Use lowercase letters, digits and dashes.'),
    });
    const org = await p.text('Fly.io organization', { default: existing?.org ?? 'personal', validate: (v) => (/^[\w-]+$/.test(v) ? null : 'Use the organization’s slug.') });
    p.print(`Regions: run \`${flyBin} platform regions\` for the list (e.g. yyz Toronto, iad Virginia, ams Amsterdam).`);
    const region = await p.text('Region', { default: existing?.region ?? 'yyz', validate: (v) => (/^[a-z]{3}$/.test(v) ? null : 'Use a three-letter region code.') });
    const size = await p.text('Volume size in GB', { default: String(existing?.volumeSizeGb ?? 1), validate: (v) => (/^[1-9]\d{0,2}$/.test(v) ? null : 'Use a whole number of GB.') });
    return {
      profile: { kind: 'fly', name, app, org, region, volumeSizeGb: Number(size), deployedAt: existing?.deployedAt },
      env: new Map(env),
      settings: { publicUrl: `https://${app}.fly.dev` },
    };
  },

  async deploy(profile, envFile, log) {
    await ensureFly();
    const env = parseEnv(fs.readFileSync(envFile, 'utf8'));

    log.step(`Preparing Fly.io app ${profile.app}`);
    const apps = jsonNames(await flyMust(['apps', 'list', '--json'], 'Listing apps'));
    if (apps.includes(profile.app)) log.ok(`App ${profile.app} exists`);
    else {
      await flyMust(['apps', 'create', profile.app, '--org', profile.org], `Creating app ${profile.app}`);
      log.ok(`Created app ${profile.app} in ${profile.org}`);
    }
    const volumes = jsonNames(await flyMust(['volumes', 'list', '--app', profile.app, '--json'], 'Listing volumes'));
    if (volumes.includes(VOLUME)) log.ok(`Volume ${VOLUME} exists`);
    else {
      await flyMust(['volumes', 'create', VOLUME, '--app', profile.app, '--region', profile.region, '--size', String(profile.volumeSizeGb), '--yes'], 'Creating the volume');
      log.ok(`Created a ${profile.volumeSizeGb} GB volume in ${profile.region}`);
    }
    await flyMust(['secrets', 'import', '--app', profile.app, '--stage'], 'Setting secrets', flySecrets(env));
    log.ok('Settings stored as Fly secrets');

    log.step('Building and deploying (Fly remote builder)');
    // flyctl resolves fly.toml's relative paths (the Dockerfile) against the config's directory, so the
    // generated config goes in the repository root, next to the original.
    const config = path.join(repoRoot, `.fly-${profile.name}-${process.pid}.toml`);
    fs.writeFileSync(config, renderFlyToml(fs.readFileSync(path.join(repoRoot, 'fly.toml'), 'utf8'), { app: profile.app, region: profile.region, settingKeys: [...env.keys()] }));
    try {
      await flyVisible(
        ['deploy', repoRoot, '--config', config, '--dockerfile', path.join(deploymentRoot, 'dockerfiles', 'Dockerfile'), '--app', profile.app, '--primary-region', profile.region, '--ha=false', '--yes'],
        'fly deploy',
      );
    } finally {
      fs.rmSync(config, { force: true });
    }
    log.ok(`Deployed: https://${profile.app}.fly.dev/`);
  },

  url: (profile) => `https://${profile.app}.fly.dev`,
  async status(profile) {
    await ensureFly();
    await flyVisible(['status', '--app', profile.app], 'fly status');
  },
  async logs(profile, _log, follow) {
    await ensureFly();
    await flyVisible(['logs', '--app', profile.app, ...(follow ? [] : ['--no-tail'])], 'fly logs');
  },
  async users(profile, _log, args) {
    await ensureFly();
    return runVisible(flyBin, ['ssh', 'console', '--app', profile.app, '--pty', '-C', usersCommand(args)]);
  },
  async usersCapture(profile, _log, args, input): Promise<RunResult> {
    await ensureFly();
    return fly(['ssh', 'console', '--app', profile.app, '-C', usersCommand(args)], input);
  },
  async rollback(profile) {
    throw new DeployError(
      `Fly keeps every release's image. Find the previous one with \`${flyBin} releases --app ${profile.app}\` ` +
        `(or in the dashboard), then run \`${flyBin} deploy --app ${profile.app} --image <that image>\` from the repository root.`,
    );
  },
};

import fs from 'node:fs';
import path from 'node:path';
import { deploymentRoot } from '../commands';
import { localRuntime } from '../host';
import { DeployError, type Log } from '../log';
import { writeEnvFile, type ComposeProfile } from '../profiles';
import { parseEnv } from '../release';
import { run, runVisible, type RunResult } from '../shell';
import { validHostname } from '../settings';
import type { TargetDriver } from './types';

const DIR = path.join(deploymentRoot, 'compose');
const PROJECT = 'parsimony-caddy';
const LOCAL_IMAGE = 'parsimony:local';
const PUBLISHED_IMAGE = 'ghcr.io/sinanour/parsimony:latest';

async function composeArgs(log: Log): Promise<{ cli: string; base: string[] }> {
  const cli = await localRuntime(log);
  return { cli, base: ['compose', '-p', PROJECT, '-f', path.join(DIR, 'docker-compose.yml')] };
}

async function compose(log: Log, args: string[], what: string): Promise<void> {
  const { cli, base } = await composeArgs(log);
  const code = await runVisible(cli, [...base, ...args], { cwd: DIR });
  if (code !== 0) throw new DeployError(`${what} failed (exit ${code}).`);
}

/** The single-container image behind Caddy (automatic HTTPS), with Docker Compose on this machine. */
export const composeDriver: TargetDriver<ComposeProfile> = {
  async setup(p, log, name, existing, env) {
    p.heading('Docker Compose + Caddy on this machine');
    p.print('For a VPS, home server or NAS: run this setup on that machine. Caddy gets a free certificate');
    p.print('from Let’s Encrypt, so the domain’s DNS must point here and ports 80 and 443 must be reachable');
    p.print('from the internet.');
    for (;;) {
      try {
        const cli = await localRuntime(log);
        log.ok(`Using ${cli} compose`);
        break;
      } catch {
        p.print('\nNeither Docker nor Finch is running here. Install Docker (https://docs.docker.com/engine/install/) and start it.');
        if (!(await p.confirm('Done? Check again', true))) throw new DeployError('Install Docker, then run setup again.');
      }
    }
    const domain = (await p.text('Domain name', { default: existing?.domain, validate: validHostname })).toLowerCase();
    const image = await p.choose<'build' | 'published'>(
      'Which image?',
      [
        { value: 'build', label: 'Build from this checkout', hint: 'Runs exactly the code you have here.' },
        { value: 'published', label: `Pull the published image (${PUBLISHED_IMAGE})`, hint: 'Faster; the latest release.' },
      ],
      existing?.image ?? 'build',
    );
    return {
      profile: { kind: 'compose', name, domain, image, deployedAt: existing?.deployedAt },
      env: new Map(env),
      settings: { publicUrl: `https://${domain}` },
    };
  },

  async deploy(profile, envFile, log) {
    log.step('Writing deployment/compose/.env');
    const env = parseEnv(fs.readFileSync(envFile, 'utf8'));
    env.set('PARSIMONY_DOMAIN', profile.domain);
    env.set('PARSIMONY_IMAGE', profile.image === 'build' ? LOCAL_IMAGE : PUBLISHED_IMAGE);
    writeEnvFile(path.join(DIR, '.env'), env, `Copied from deployment target "${profile.name}" by the deploy CLI; edit that target with \`npm run setup\`.`);

    log.step('Starting containers');
    if (profile.image === 'published') await compose(log, ['pull'], 'Pulling images');
    await compose(log, ['up', '-d', ...(profile.image === 'build' ? ['--build'] : [])], 'Starting containers');

    const { cli, base } = await composeArgs(log);
    for (let i = 0; i < 90; i++) {
      const r = await run(cli, [...base, 'exec', '-T', 'parsimony', 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1:3001/api/health'], { cwd: DIR }).catch(() => null);
      if (r?.code === 0) {
        log.ok(`Parsimony is running. Caddy is getting the certificate for https://${profile.domain}/ (watch \`npm run logs\` if it doesn't load).`);
        return;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new DeployError('Parsimony did not become healthy within 90 seconds; see `npm run logs`.');
  },

  url: (profile) => `https://${profile.domain}`,
  status: (_profile, log) => compose(log, ['ps'], 'Reading the status'),
  logs: (_profile, log, follow) => compose(log, ['logs', '--tail', '200', ...(follow ? ['-f'] : [])], 'Reading the logs'),
  async users(_profile, log, args) {
    const { cli, base } = await composeArgs(log);
    return runVisible(cli, [...base, 'exec', '-u', 'parsimony', 'parsimony', 'npm', 'run', '--silent', 'users', '--', ...args], { cwd: DIR });
  },
  async usersCapture(_profile, log, args, input): Promise<RunResult> {
    const { cli, base } = await composeArgs(log);
    return run(cli, [...base, 'exec', '-T', '-u', 'parsimony', 'parsimony', 'npm', 'run', '--silent', 'users', '--', ...args], { cwd: DIR, input });
  },
  async rollback() {
    throw new DeployError('Compose targets have no release history. Check out the previous commit (or image tag) and run `npm run deploy` again.');
  },
};

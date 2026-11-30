import fs from 'node:fs';
import path from 'node:path';
import { deploy, deploymentRoot, logs, rollback, status, users, usersCapture, type CommonOptions } from '../commands';
import { run } from '../shell';
import { DeployError } from '../log';
import { Ssh } from '../ssh';
import { checkCertificates } from '../release';
import type { SshProfile } from '../profiles';
import { validPort } from '../settings';
import type { TargetDriver } from './types';

const HEALTH_TIMEOUT = 180;

const common = (p: SshProfile): CommonOptions => ({ target: p.target, port: p.port, identity: p.identity, dir: p.dir, verbose: false });

/** The deploy CLI's original mode: two containers (nginx + API) on a host reached over SSH. */
export const sshDriver: TargetDriver<SshProfile> = {
  async setup(p, log, name, existing, env) {
    p.heading('SSH host');
    p.print('Any Linux host with Docker (or a Mac with Finch or Docker Desktop) that you can reach with');
    p.print('`ssh` without a password prompt. Enter "local" to deploy to this machine.');
    const target = await p.text('SSH target (host, user@host or ~/.ssh/config alias)', {
      default: existing?.target,
      validate: (v) => (/^[\w.@:-]+$/.test(v) ? null : 'Use host, user@host or an alias.'),
    });
    let port: number | undefined;
    let identity: string | undefined;
    if (target !== 'local') {
      const portAnswer = await p.text('SSH port', { default: String(existing?.port ?? 22), validate: validPort });
      port = portAnswer === '22' ? undefined : Number(portAnswer);
      identity =
        (await p.text('SSH private key file', {
          default: existing?.identity,
          optional: true,
          validate: (v) => (fs.existsSync(v.replace(/^~/, process.env.HOME ?? '~')) ? null : 'No such file.'),
        })) || undefined;
      if (identity) identity = identity.replace(/^~/, process.env.HOME ?? '~');

      log.info(`Checking SSH access to ${target}…`);
      const ssh = new Ssh({ target, port, identity }, log);
      try {
        await ssh.check();
        log.ok(`Connected to ${target}`);
      } catch (e) {
        p.print(e instanceof Error ? e.message : String(e));
        if (!(await p.confirm('Keep these SSH settings anyway?', false))) throw new DeployError('Fix SSH access, then run setup again.');
      } finally {
        ssh.close();
      }
    }
    const dir = await p.text('Directory on the host (relative to the home directory)', {
      default: existing?.dir ?? 'parsimony',
      validate: (v) => (v.includes('..') || /['"$`\\\s]/.test(v) ? 'Use a plain path.' : null),
    });

    const localBuild = (await run('docker', ['info']).catch(() => null))?.code === 0 || (await run('finch', ['vm', 'status']).catch(() => null))?.code === 0;
    const buildMode = await p.choose<'local' | 'remote'>(
      'Where should the images be built?',
      [
        { value: 'local', label: 'On this machine, then copied over SSH', hint: localBuild ? 'Docker/Finch found here.' : 'Needs Docker or Finch here (not found).' },
        { value: 'remote', label: 'On the host', hint: 'Nothing needed here; uses the host’s CPU and network.' },
      ],
      existing?.buildMode ?? (localBuild ? 'local' : 'remote'),
    );
    const installDocker = target !== 'local' && (await p.confirm('Install Docker on the host if it is missing (Linux, needs passwordless sudo)?', existing?.installDocker ?? false));

    p.heading('Web server');
    const out = new Map(env);
    out.set('HTTP_PORT', await p.text('HTTP port on the host', { default: env.get('HTTP_PORT') ?? '80', validate: validPort }));
    const https = await p.confirm('Serve HTTPS with your own certificate? (strongly recommended unless another proxy does TLS)', env.get('ENABLE_HTTPS') === 'true');
    out.set('ENABLE_HTTPS', String(https));
    let certsDir = existing?.certsDir ?? path.join(deploymentRoot, 'config', 'certs');
    let host = target === 'local' ? 'localhost' : target.replace(/^.*@/, '');
    if (https) {
      out.set('HTTPS_PORT', await p.text('HTTPS port on the host', { default: env.get('HTTPS_PORT') ?? '443', validate: validPort }));
      p.print('The certificate and key go in one directory, named fullchain.pem + privkey.pem (Let’s Encrypt),');
      p.print('server.crt + server.key, or cert.pem + key.pem.');
      for (;;) {
        certsDir = path.resolve((await p.text('Certificate directory', { default: certsDir })).replace(/^~/, process.env.HOME ?? '~'));
        try {
          const c = checkCertificates(certsDir);
          log.ok(`Certificate for ${c.subject}, valid until ${c.validTo.toISOString().slice(0, 10)}`);
          const cn = /(?:^|, )CN=([^,]+)/.exec(c.subject)?.[1];
          if (cn && !cn.includes('*')) host = cn;
          break;
        } catch (e) {
          p.print(`  ${e instanceof Error ? e.message : e}`);
          if (!(await p.confirm('Try another directory?', true))) throw new DeployError('Add a certificate, then run setup again.');
        }
      }
      const name = await p.text('Server name (the domain in the certificate)', { default: env.get('SERVER_NAME') || undefined, optional: true });
      if (name) out.set('SERVER_NAME', name);
      else out.delete('SERVER_NAME');
    } else {
      out.delete('HTTPS_PORT');
      p.print('Without HTTPS, passwords cross the network unencrypted: use this only on a trusted network or');
      p.print('behind another proxy that terminates TLS (then set BIND_ADDRESS=127.0.0.1 in the target’s .env).');
    }
    const scheme = https ? 'https' : 'http';
    const shownPort = https ? out.get('HTTPS_PORT') : out.get('HTTP_PORT');
    const defaultPort = https ? '443' : '80';
    return {
      profile: { kind: 'ssh', name, target, port, identity, dir, certsDir, buildMode, installDocker, deployedAt: existing?.deployedAt },
      env: out,
      settings: { publicUrl: `${scheme}://${host}${shownPort === defaultPort ? '' : `:${shownPort}`}` },
    };
  },

  async deploy(profile, envFile, log) {
    await deploy({ ...common(profile), envFile, certsDir: profile.certsDir, buildMode: profile.buildMode, installDocker: profile.installDocker, healthTimeout: HEALTH_TIMEOUT }, log);
  },
  url: (_profile, env) => env.get('PUBLIC_URL') ?? null,
  status: (profile, log) => status(common(profile), log),
  logs: (profile, log, follow) => logs({ ...common(profile), follow, tail: 200 }, log),
  users: (profile, log, args) => users({ ...common(profile), args }, log),
  usersCapture: (profile, log, args, input) => usersCapture({ ...common(profile), args, input }, log),
  rollback: (profile, log) => rollback({ ...common(profile), healthTimeout: HEALTH_TIMEOUT }, log),
};

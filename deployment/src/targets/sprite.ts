import os from 'node:os';
import path from 'node:path';
import { deploymentRoot } from '../commands';
import { DeployError } from '../log';
import type { SpriteProfile } from '../profiles';
import { run, runVisible, type RunResult } from '../shell';
import { findTool, type TargetDriver } from './types';

const SCRIPT = path.join(deploymentRoot, 'sprite', 'parsimony-sprite.sh');
/** The sprite installer puts the CLI in ~/.local/bin, which may not be on PATH yet. */
const PATH_WITH_SPRITE = `${process.env.PATH ?? ''}:${path.join(os.homedir(), '.local', 'bin')}`;
const scriptEnv = { ...process.env, PATH: PATH_WITH_SPRITE, PARSIMONY_SKIP_ADMIN_PROMPT: '1' };

const script = (args: string[]) => runVisible('bash', [SCRIPT, ...args], { env: scriptEnv });
async function must(args: string[], what: string): Promise<void> {
  const code = await script(args);
  if (code !== 0) throw new DeployError(`${what} failed (exit ${code}).`);
}

/** Fly.io Sprites through deployment/sprite/parsimony-sprite.sh, which does the work on the Sprite. */
export const spriteDriver: TargetDriver<SpriteProfile> = {
  async setup(p, log, name, existing, env) {
    p.heading('Fly.io Sprite');
    p.print('A Sprite is a small Linux VM that keeps its disk and sleeps when idle; a request wakes it in a');
    p.print('second or two. You pay only while it is awake.');
    for (;;) {
      if (!(await findTool(['sprite'], ['~/.local/bin']))) {
        p.print('\nThe `sprite` CLI is not installed. Install it in another terminal:');
        p.print('  curl -fsSL https://sprites.dev/install.sh | sh');
      } else {
        const r = await run('sprite', ['list', '--json'], { env: scriptEnv }).catch(() => null);
        if (r?.code === 0) {
          log.ok('The sprite CLI is installed and signed in');
          break;
        }
        p.print('\nThe sprite CLI is not signed in. In another terminal run:');
        p.print('  sprite login');
      }
      if (!(await p.confirm('Done? Check again', true))) throw new DeployError('Install and sign in to the sprite CLI, then run setup again.');
    }
    const sprite = await p.text('Sprite name (created on the first deploy if it does not exist)', {
      default: existing?.sprite ?? 'parsimony',
      validate: (v) => (/^[a-z0-9][a-z0-9-]{0,62}$/.test(v) ? null : 'Use lowercase letters, digits and dashes.'),
    });
    const out = new Map(env);
    // The Sprite proxy terminates HTTPS and isn't documented to overwrite a client's X-Real-IP.
    out.set('TRUST_PROXY', 'false');
    out.set('COOKIE_SECURE', 'true');
    return {
      profile: { kind: 'sprite', name, sprite, deployedAt: existing?.deployedAt },
      env: out,
      settings: { publicUrlHint: 'The Sprite’s address is shown after the first deploy (`npm run status`); you can add it here later.' },
    };
  },

  deploy: (profile, envFile) => must(['deploy', '-s', profile.sprite, '--config', envFile], 'Deploying to the Sprite'),
  url: (_profile, env) => env.get('PUBLIC_URL') ?? null,
  async status(profile) {
    await must(['url', '-s', profile.sprite], 'Reading the Sprite URL');
    await must(['status', '-s', profile.sprite], 'Reading the status');
  },
  logs: (profile, _log, follow) => must(['logs', '-s', profile.sprite, ...(follow ? ['-f'] : [])], 'Reading the logs'),
  users: (profile, _log, args) => script(['users', '-s', profile.sprite, ...args]),
  usersCapture: (profile, _log, args, input): Promise<RunResult> => run('bash', [SCRIPT, 'users', '-s', profile.sprite, ...args], { env: scriptEnv, input }),
  rollback: (profile) => must(['rollback', '-s', profile.sprite], 'Rolling back'),
};

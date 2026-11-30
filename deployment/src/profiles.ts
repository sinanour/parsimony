import fs from 'node:fs';
import path from 'node:path';
import { DeployError } from './log';
import { parseEnv } from './release';

/**
 * A saved deployment target, written by `npm run setup`. The settings and credentials Parsimony runs
 * with are in `<name>.env` next to it (mode 0600); the JSON holds only how to reach the target.
 */
export type Profile = SshProfile | SpriteProfile | FlyProfile | ComposeProfile;

interface Base {
  name: string;
  /** Set after the first successful deploy. */
  deployedAt?: string;
}

export interface SshProfile extends Base {
  kind: 'ssh';
  /** host, user@host, an ~/.ssh/config alias, or "local". */
  target: string;
  port?: number;
  identity?: string;
  dir: string;
  certsDir: string;
  buildMode: 'local' | 'remote';
  installDocker: boolean;
}

export interface SpriteProfile extends Base {
  kind: 'sprite';
  sprite: string;
}

export interface FlyProfile extends Base {
  kind: 'fly';
  app: string;
  org: string;
  region: string;
  volumeSizeGb: number;
}

export interface ComposeProfile extends Base {
  kind: 'compose';
  domain: string;
  /** Build the image from this checkout, or pull the published one. */
  image: 'build' | 'published';
}

export const KIND_LABELS: Record<Profile['kind'], string> = {
  ssh: 'SSH host (Docker/Finch, nginx, your own certificates)',
  sprite: 'Fly.io Sprite',
  fly: 'Fly.io Machines',
  compose: 'Docker Compose + Caddy on this machine',
};

export const PROFILE_NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;

export class Profiles {
  constructor(readonly dir: string) {}

  private jsonPath(name: string) {
    return path.join(this.dir, `${name}.json`);
  }

  envPath(name: string): string {
    return path.join(this.dir, `${name}.env`);
  }

  list(): Profile[] {
    if (!fs.existsSync(this.dir)) return [];
    return fs
      .readdirSync(this.dir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => this.load(f.slice(0, -5)));
  }

  exists(name: string): boolean {
    return fs.existsSync(this.jsonPath(name));
  }

  load(name: string): Profile {
    const file = this.jsonPath(name);
    if (!fs.existsSync(file)) throw new DeployError(`No deployment target named "${name}". Run \`npm run setup\` to create one.`);
    try {
      return { ...JSON.parse(fs.readFileSync(file, 'utf8')), name } as Profile;
    } catch (e) {
      throw new DeployError(`${file} is not valid JSON: ${e instanceof Error ? e.message : e}`);
    }
  }

  loadEnv(name: string): Map<string, string> {
    const file = this.envPath(name);
    return fs.existsSync(file) ? parseEnv(fs.readFileSync(file, 'utf8')) : new Map();
  }

  save(profile: Profile, env?: Map<string, string>): void {
    if (!PROFILE_NAME.test(profile.name)) throw new DeployError(`"${profile.name}" is not a valid target name`);
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.jsonPath(profile.name), `${JSON.stringify(profile, null, 2)}\n`);
    if (env) writeEnvFile(this.envPath(profile.name), env, `Parsimony settings for deployment target "${profile.name}" (${KIND_LABELS[profile.kind]}).`);
  }

  markDeployed(profile: Profile): void {
    this.save({ ...profile, deployedAt: new Date().toISOString() });
  }
}

/**
 * Quotes a value only when a parser could misread it. Single quotes are literal for every reader of
 * these files: bash (the Sprite sources its config), Docker Compose, Node's loadEnvFile and parseEnv.
 */
function envValue(key: string, v: string): string {
  if (/[\r\n']/.test(v)) throw new DeployError(`${key} can't contain a single quote or a line break`);
  return /^[\w@%+=:,./-]*$/.test(v) ? v : `'${v}'`;
}

/** For prompts: the same rule envValue enforces, as a validation message. */
export const envSafe = (v: string): string | null => (/[\r\n']/.test(v) ? "Can't contain a single quote (')." : null);

export function renderEnvFile(env: Map<string, string>, header: string): string {
  const lines = [`# ${header}`, '# Written by `npm run setup`; run it again to change these settings.', ''];
  for (const [k, v] of env) lines.push(`${k}=${envValue(k, v)}`);
  return `${lines.join('\n')}\n`;
}

/** Writes an env file readable only by this user (it holds credentials). */
export function writeEnvFile(file: string, env: Map<string, string>, header: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, renderEnvFile(env, header), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

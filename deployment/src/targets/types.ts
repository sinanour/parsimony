import os from 'node:os';
import path from 'node:path';
import { DeployError, type Log } from '../log';
import type { Profile } from '../profiles';
import type { Prompter } from '../prompt';
import type { SettingsContext } from '../settings';
import { run, type RunResult } from '../shell';

/** What `setup` gets back from a target's own questions. */
export interface TargetSetup<P extends Profile> {
  profile: P;
  /** Settings the target adds or fixes (e.g. ports for SSH); merged before the shared questions. */
  env: Map<string, string>;
  settings: SettingsContext;
}

/** One kind of deployment target. Each implements every command, or explains why it can't. */
export interface TargetDriver<P extends Profile> {
  /** Checks tools and sign-in, then asks the target-specific questions. */
  setup(p: Prompter, log: Log, name: string, existing: P | null, env: Map<string, string>): Promise<TargetSetup<P>>;
  /** Deploys with the settings file written by setup. */
  deploy(profile: P, envFile: string, log: Log): Promise<void>;
  /** The address to print after a deploy, when known. */
  url(profile: P, env: Map<string, string>): string | null;
  status(profile: P, log: Log): Promise<void>;
  logs(profile: P, log: Log, follow: boolean): Promise<void>;
  /** The user CLI on this terminal (interactive). Resolves with its exit code. */
  users(profile: P, log: Log, args: string[]): Promise<number>;
  /** The user CLI with `input` on stdin, output captured (first-administrator setup). */
  usersCapture(profile: P, log: Log, args: string[], input: string): Promise<RunResult>;
  rollback(profile: P, log: Log): Promise<void>;
}

/** Finds a CLI on PATH or in the places its installer puts it. */
export async function findTool(names: string[], extraDirs: string[] = []): Promise<string | null> {
  for (const name of names) {
    for (const candidate of [name, ...extraDirs.map((d) => path.join(d.replace(/^~/, os.homedir()), name))]) {
      const r = await run(candidate, ['--help']).catch(() => null);
      if (r && (r.code === 0 || r.stdout || r.stderr)) return candidate;
    }
  }
  return null;
}

/** Arguments passed through to the user CLI on platforms where they go through a remote shell string. */
export function plainArgs(args: string[]): string[] {
  for (const a of args) {
    if (!/^[\w@.+=:-]+$/.test(a)) throw new DeployError(`Unsupported character in "${a}" for this target`);
  }
  return args;
}

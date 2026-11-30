import type { Profile } from '../profiles';
import { composeDriver } from './compose';
import { flyDriver } from './fly';
import { spriteDriver } from './sprite';
import { sshDriver } from './ssh';
import type { TargetDriver } from './types';

const DRIVERS: { [K in Profile['kind']]: TargetDriver<Extract<Profile, { kind: K }>> } = {
  ssh: sshDriver,
  sprite: spriteDriver,
  fly: flyDriver,
  compose: composeDriver,
};

export function driverFor<P extends Profile>(profile: P | P['kind']): TargetDriver<P> {
  const kind = typeof profile === 'string' ? profile : profile.kind;
  return DRIVERS[kind] as unknown as TargetDriver<P>;
}

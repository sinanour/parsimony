/**
 * Renders the fly.toml that .github/workflows/fly.yml deploys. A workflow has no saved target, so what
 * `npm run deploy` reads from the profile comes from the app itself: the region from its volume, and which
 * [env] entries to leave out from the names of its secrets.
 *
 *   tsx src/fly-ci.ts <app> <volumes.json> <secrets.json> <output.toml>
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { repoRoot } from './commands';
import { DeployError } from './log';
import { FLY_FIXED_ENV, renderFlyToml, VOLUME } from './targets/fly';

type Item = Record<string, unknown>;

/** A flyctl `--json` listing. Anything else is refused: read as empty, it would hide the volume or the settings. */
function listing(text: string, what: string): Item[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = undefined;
  }
  if (!Array.isArray(data) || data.some((x) => typeof x !== 'object' || x === null)) throw new DeployError(`Could not read the app's ${what} from flyctl.`);
  return data as Item[];
}

/**
 * The region of the volume with the database. An app without exactly one is refused: `fly deploy --yes` would
 * create a missing volume, and so start with an empty database.
 */
export function volumeRegion(volumesJson: string): string {
  const found = listing(volumesJson, 'volumes').filter((v) => v.name === VOLUME);
  if (found.length !== 1) throw new DeployError(`Expected one volume named ${VOLUME}, found ${found.length}. Nothing was deployed.`);
  const { region } = found[0];
  if (typeof region !== 'string' || !/^[a-z]{3}$/.test(region)) throw new DeployError(`The volume ${VOLUME} has no region.`);
  return region;
}

/** The [env] entries the app's secrets stand in for. The fixed ones always come from fly.toml. */
export function secretKeys(secretsJson: string): string[] {
  return listing(secretsJson, 'secrets')
    .map((s) => {
      const name = s.name ?? s.Name;
      if (typeof name !== 'string' || !name) throw new DeployError("Could not read the app's secrets from flyctl.");
      return name;
    })
    .filter((name) => !FLY_FIXED_ENV.includes(name));
}

export function ciFlyToml(template: string, app: string, volumesJson: string, secretsJson: string): string {
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(app)) throw new DeployError('Set the repository variable FLY_APP to the name of the Fly.io app.');
  return renderFlyToml(template, { app, region: volumeRegion(volumesJson), settingKeys: secretKeys(secretsJson) });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [app = '', volumes, secrets, output] = process.argv.slice(2);
    if (!volumes || !secrets || !output) throw new DeployError('Usage: fly-ci.ts <app> <volumes.json> <secrets.json> <output.toml>');
    const read = (file: string) => fs.readFileSync(file, 'utf8');
    fs.writeFileSync(output, ciFlyToml(read(path.join(repoRoot, 'fly.toml')), app, read(volumes), read(secrets)));
  } catch (e) {
    if (!(e instanceof DeployError)) throw e;
    console.error(e.message);
    process.exit(1);
  }
}

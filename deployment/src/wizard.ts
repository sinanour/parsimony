import { DeployError, type Log } from './log';
import { KIND_LABELS, PROFILE_NAME, type Profile, type Profiles } from './profiles';
import { Prompter } from './prompt';
import { askAppSettings, validEmail } from './settings';
import { driverFor } from './targets';

const NEXT_STEPS = (name: string, only: boolean) => {
  const t = only ? '' : ` -- --profile ${name}`;
  return [
    `npm run deploy${t}     deploy again (after pulling new code)`,
    `npm run status${t}     state of the deployment`,
    `npm run logs${t}       server logs`,
    only ? 'npm run users -- -- list' : `npm run users -- --profile ${name} -- list`,
    `npm run setup${t}      change these settings`,
  ];
};

/**
 * `npm run setup`: picks (or edits) a deployment target, asks for everything it needs, saves it as a
 * profile, and offers to deploy and create the first administrator.
 */
export async function setupWizard(profiles: Profiles, log: Log, opts: { profile?: string; prompter?: Prompter }): Promise<void> {
  const p = opts.prompter ?? new Prompter();
  try {
    p.print('Parsimony deployment setup');
    p.print('Answers are saved locally in deployment/.targets/ (credentials in a file only you can read).');

    let existing: Profile | null = null;
    const all = profiles.list();
    if (opts.profile && profiles.exists(opts.profile)) existing = profiles.load(opts.profile);
    else if (!opts.profile && all.length) {
      const pick = await p.choose(
        '\nExisting deployment targets:',
        [...all.map((t) => ({ value: t.name, label: `Edit "${t.name}" (${KIND_LABELS[t.kind]})` })), { value: '\0new', label: 'Add a new target' }],
        all.length === 1 ? all[0].name : '\0new',
      );
      if (pick !== '\0new') existing = profiles.load(pick);
    }

    const kind =
      existing?.kind ??
      (await p.choose<Profile['kind']>(
        '\nWhere should Parsimony run?',
        [
          { value: 'sprite', label: KIND_LABELS.sprite, hint: 'Sleeps when idle, pay per use. Best for a few occasional users.' },
          { value: 'fly', label: KIND_LABELS.fly, hint: 'The Docker image on one machine that stops when idle; daily volume snapshots.' },
          { value: 'compose', label: KIND_LABELS.compose, hint: 'Your VPS, home server or NAS with a domain; automatic HTTPS. Run setup on that machine.' },
          { value: 'ssh', label: KIND_LABELS.ssh, hint: 'Deploy from here to a host over SSH; versioned releases and rollback.' },
        ],
        'sprite',
      ));

    let name = existing?.name ?? opts.profile ?? '';
    if (!name) {
      const suggestion = profiles.exists(kind) ? undefined : kind;
      name = await p.text('\nName for this target', {
        default: suggestion,
        validate: (v) => (!PROFILE_NAME.test(v) ? 'Use lowercase letters, digits and dashes.' : profiles.exists(v) ? 'A target with that name exists.' : null),
      });
    }

    const driver = driverFor(kind);
    const current = existing ? profiles.loadEnv(existing.name) : new Map<string, string>();
    const target = await driver.setup(p, log, name, existing as never, current);
    const env = await askAppSettings(p, target.env, target.settings);

    profiles.save(target.profile, env);
    p.heading('Saved');
    p.print(`Target:   ${profiles.envPath(name).replace(/\.env$/, '.json')}`);
    p.print(`Settings: ${profiles.envPath(name)} (mode 600)`);

    if (!(await p.confirm('\nDeploy now?', true))) {
      p.print(`\nDeploy later with: npm run deploy${profiles.list().length > 1 ? ` -- --profile ${name}` : ''}`);
      return;
    }
    await driver.deploy(target.profile, profiles.envPath(name), log);
    profiles.markDeployed(target.profile);

    await offerFirstAdmin(p, log, target.profile);
    const url = driver.url(target.profile, env);
    p.heading('Done');
    if (url) p.print(`Open ${url}/`);
    p.print('Next time:');
    for (const line of NEXT_STEPS(name, profiles.list().length === 1)) p.print(`  ${line}`);
  } finally {
    if (!opts.prompter) p.close();
  }
}

/** If nobody can sign in yet, offers to create the first administrator (password over stdin only). */
export async function offerFirstAdmin(p: Prompter, log: Log, profile: Profile): Promise<void> {
  const driver = driverFor(profile);
  const listed = await driver.usersCapture(profile, log, ['list'], '').catch(() => null);
  if (!listed || listed.code !== 0) {
    log.warn('Could not check for users. Create the first administrator with: npm run users -- -- create --email you@example.com --role ADMINISTRATOR');
    return;
  }
  if (!listed.stdout.includes('No users yet')) return;

  p.heading('First administrator');
  p.print('Create the account you will sign in with (leave the email empty to skip).');
  const email = await p.text('Administrator email', { optional: true, validate: validEmail });
  if (!email) {
    p.print('Skipped. Later: npm run users -- -- create --email you@example.com --role ADMINISTRATOR');
    return;
  }
  let password: string;
  for (;;) {
    password = await p.secret('Password (8-128 characters)', { validate: (v) => (v.length >= 8 && v.length <= 128 ? null : 'Use 8 to 128 characters.') });
    if ((await p.secret('Repeat the password')) === password) break;
    p.print('  The passwords do not match.');
  }
  const r = await driver.usersCapture(profile, log, ['create', '--email', email.toLowerCase(), '--role', 'ADMINISTRATOR'], `${password}\n`);
  if (r.code !== 0) {
    throw new DeployError(`Creating the administrator failed:\n${(r.stderr || r.stdout).trim()}\nTry: npm run users -- -- create --email ${email} --role ADMINISTRATOR`);
  }
  log.ok(r.stdout.trim() || `Created ${email}`);
}

import type { Prompter } from './prompt';
import { envSafe } from './profiles';

// ---------- validators (each returns an error message or null) ----------

export const validCurrency = (v: string) => (/^[A-Z]{3}$/.test(v) ? null : 'Use a three-letter ISO 4217 code such as CAD, USD or EUR.');

export function validLocale(v: string): string | null {
  try {
    return Intl.getCanonicalLocales(v).length === 1 ? null : 'Use a locale such as en-CA or fr-FR.';
  } catch {
    return 'Use a locale such as en-CA or fr-FR.';
  }
}

export const validDuration = (v: string) => (/^\d+\s*[smhd]?$/.test(v) ? null : 'Use a duration such as 0, 12h or 1d.');
export const validCount = (v: string) => (/^[1-9]\d{0,3}$/.test(v) ? null : 'Use a whole number from 1 to 9999.');
export const validPort = (v: string) => (/^\d+$/.test(v) && +v >= 1 && +v <= 65535 ? null : 'Use a port number from 1 to 65535.');
export const validEmail = (v: string) => (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? null : 'That is not an email address.');
export const validHostname = (v: string) =>
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(v) ? null : 'Use a domain name such as books.example.com.';

export function validHttpUrl(v: string): string | null {
  try {
    const u = new URL(v);
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || !u.host) throw new Error();
    return u.pathname === '/' && !u.search ? null : 'Use only the address, without a path (e.g. https://books.example.com).';
  } catch {
    return 'Use a URL such as https://books.example.com.';
  }
}

const both = (...checks: ((v: string) => string | null)[]) => (v: string) => {
  for (const c of checks) {
    const e = c(v);
    if (e) return e;
  }
  return null;
};

// ---------- off-site backup providers ----------

export type StorageProvider = 'aws' | 'r2' | 'b2' | 'other';

/** The endpoint and signing region for a provider, from what the user knows about their bucket. */
export function s3Endpoint(provider: StorageProvider, answer: string): { endpoint: string; region: string } {
  switch (provider) {
    case 'aws':
      return { endpoint: `https://s3.${answer}.amazonaws.com`, region: answer };
    case 'r2':
      return { endpoint: `https://${answer}.r2.cloudflarestorage.com`, region: 'auto' };
    case 'b2':
      return { endpoint: `https://s3.${answer}.backblazeb2.com`, region: answer };
    default:
      throw new Error('other providers give the endpoint directly');
  }
}

export function detectProvider(endpoint: string): StorageProvider {
  if (/\.amazonaws\.com$/.test(new URL(endpoint).host)) return 'aws';
  if (/\.r2\.cloudflarestorage\.com$/.test(new URL(endpoint).host)) return 'r2';
  if (/\.backblazeb2\.com$/.test(new URL(endpoint).host)) return 'b2';
  return 'other';
}

// ---------- the questions ----------

export interface SettingsContext {
  /** Suggested public address (e.g. https://app.fly.dev), when the target knows it. */
  publicUrl?: string;
  /** Explains PUBLIC_URL when the target can't suggest one. */
  publicUrlHint?: string;
}

/** Keys these questions own; anything else already in the file is kept as is. */
const OWNED = [
  'CURRENCY', 'LOCALE', 'PUBLIC_URL', 'BACKUP_INTERVAL', 'BACKUP_KEEP',
  'BACKUP_S3_ENDPOINT', 'BACKUP_S3_REGION', 'BACKUP_S3_BUCKET', 'BACKUP_S3_ACCESS_KEY_ID', 'BACKUP_S3_SECRET_ACCESS_KEY', 'BACKUP_S3_PREFIX',
  'SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASSWORD', 'SMTP_FROM',
];

/**
 * Asks for the settings every target needs (formatting, address, backups, off-site storage, email) and
 * returns `current` updated with the answers. Existing values are offered as defaults.
 */
export async function askAppSettings(p: Prompter, current: Map<string, string>, ctx: SettingsContext): Promise<Map<string, string>> {
  const env = new Map([...current].filter(([k]) => !OWNED.includes(k)));
  const cur = (k: string) => current.get(k) ?? '';

  p.heading('Formatting');
  env.set('CURRENCY', (await p.text('Currency (ISO code)', { default: cur('CURRENCY') || 'CAD', validate: (v) => validCurrency(v.toUpperCase()) })).toUpperCase());
  env.set('LOCALE', await p.text('Locale for numbers and dates', { default: cur('LOCALE') || 'en-CA', validate: validLocale }));

  p.heading('Address');
  if (ctx.publicUrlHint) p.print(ctx.publicUrlHint);
  p.print('The address people open. Needed for password-reset emails; leave empty if unsure.');
  const publicUrl = await p.text('Public URL', { default: cur('PUBLIC_URL') || ctx.publicUrl, optional: true, validate: validHttpUrl });
  if (publicUrl) env.set('PUBLIC_URL', publicUrl.replace(/\/+$/, ''));

  p.heading('Backups');
  p.print('A backup is taken on start (and before upgrades), then again whenever the newest is older than the interval.');
  env.set('BACKUP_INTERVAL', await p.text('Backup interval (0 = on every start)', { default: cur('BACKUP_INTERVAL') || '24h', validate: validDuration }));
  env.set('BACKUP_KEEP', await p.text('Backups to keep', { default: cur('BACKUP_KEEP') || '30', validate: validCount }));

  const hadS3 = !!cur('BACKUP_S3_BUCKET');
  p.print('\nBackups are kept on the same disk as the database. Copying each one to S3-compatible storage');
  p.print('protects against losing the machine. Use a private bucket: the backups are your books, unencrypted.');
  if (await p.confirm('Copy backups off-site?', hadS3)) {
    const known = hadS3 ? detectProvider(cur('BACKUP_S3_ENDPOINT')) : undefined;
    const provider = await p.choose<StorageProvider>(
      'Storage provider:',
      [
        { value: 'aws', label: 'Amazon S3' },
        { value: 'r2', label: 'Cloudflare R2' },
        { value: 'b2', label: 'Backblaze B2' },
        { value: 'other', label: 'Other S3-compatible service' },
      ],
      known ?? 'aws',
    );
    let endpoint: string;
    let region: string;
    const curHost = hadS3 ? new URL(cur('BACKUP_S3_ENDPOINT')).host : '';
    if (provider === 'aws') {
      const r = await p.text("Bucket's AWS region", { default: known === 'aws' ? cur('BACKUP_S3_REGION') : 'ca-central-1', validate: (v) => (/^[a-z]{2}(-[a-z]+)+-\d$/.test(v) ? null : 'Use a region such as ca-central-1.') });
      ({ endpoint, region } = s3Endpoint('aws', r));
    } else if (provider === 'r2') {
      p.print('Your account ID is on the R2 overview page in the Cloudflare dashboard.');
      const id = await p.text('Cloudflare account ID', { default: known === 'r2' ? curHost.split('.')[0] : undefined, validate: (v) => (/^[0-9a-f]{32}$/.test(v) ? null : 'An account ID is 32 hexadecimal characters.') });
      ({ endpoint, region } = s3Endpoint('r2', id));
    } else if (provider === 'b2') {
      p.print("The region is in the bucket's endpoint, e.g. s3.us-west-004.backblazeb2.com → us-west-004.");
      const r = await p.text('Bucket region', { default: known === 'b2' ? cur('BACKUP_S3_REGION') : undefined, validate: (v) => (/^[a-z]{2}-[a-z]+-\d{3}$/.test(v) ? null : 'Use a region such as us-west-004.') });
      ({ endpoint, region } = s3Endpoint('b2', r));
    } else {
      endpoint = await p.text('S3 endpoint URL (without the bucket)', { default: known === 'other' ? cur('BACKUP_S3_ENDPOINT') : undefined, validate: validHttpUrl });
      region = await p.text('Signing region', { default: cur('BACKUP_S3_REGION') || 'us-east-1' });
    }
    env.set('BACKUP_S3_ENDPOINT', endpoint.replace(/\/+$/, ''));
    env.set('BACKUP_S3_REGION', region);
    env.set('BACKUP_S3_BUCKET', await p.text('Bucket name', { default: cur('BACKUP_S3_BUCKET') || undefined, validate: (v) => (/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(v) ? null : 'Use the bucket name exactly (lowercase letters, digits, dots and dashes).') }));
    p.print('Create an access key that can write to this bucket only.');
    env.set('BACKUP_S3_ACCESS_KEY_ID', await p.text('Access key ID', { default: cur('BACKUP_S3_ACCESS_KEY_ID') || undefined, validate: envSafe }));
    env.set('BACKUP_S3_SECRET_ACCESS_KEY', await p.secret('Secret access key', { keep: cur('BACKUP_S3_SECRET_ACCESS_KEY') || undefined, validate: envSafe }));
    env.set('BACKUP_S3_PREFIX', await p.text('Key prefix inside the bucket', { default: cur('BACKUP_S3_PREFIX') || 'parsimony/' }));
  }

  p.heading('Password-reset email');
  if (await p.confirm('Send password-reset emails (needs an SMTP server and the public URL)?', !!cur('SMTP_HOST'))) {
    if (!env.get('PUBLIC_URL')) {
      const url = await p.text('Public URL (required for reset links)', { default: ctx.publicUrl, validate: validHttpUrl });
      env.set('PUBLIC_URL', url.replace(/\/+$/, ''));
    }
    env.set('SMTP_HOST', await p.text('SMTP server', { default: cur('SMTP_HOST') || undefined, validate: (v) => (/^[\w.-]+$/.test(v) ? null : 'Use a host name such as smtp.example.com.') }));
    const port = await p.text('SMTP port (587 STARTTLS, 465 TLS)', { default: cur('SMTP_PORT') || '587', validate: validPort });
    env.set('SMTP_PORT', port);
    env.set('SMTP_SECURE', port === '465' ? 'true' : 'false');
    const user = await p.text('SMTP user name', { default: cur('SMTP_USER') || undefined, optional: true, validate: envSafe });
    if (user) {
      env.set('SMTP_USER', user);
      env.set('SMTP_PASSWORD', await p.secret('SMTP password', { keep: cur('SMTP_PASSWORD') || undefined, validate: envSafe }));
    }
    env.set('SMTP_FROM', await p.text('Sender ("Name <address>")', { default: cur('SMTP_FROM') || (user && !validEmail(user) ? `Parsimony <${user}>` : undefined), validate: both(envSafe, (v) => (/@/.test(v) ? null : 'Include an email address.')) }));
  }
  return env;
}

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { StaticRoot } from './http';
import { embeddedFiles, isBinary } from './runtime';

const here = path.dirname(fileURLToPath(import.meta.url));
/** backend-api/ */
export const packageRoot = path.resolve(here, '..');
/** The repository root (parent of backend-api/). */
export const repoRoot = path.resolve(packageRoot, '..');
/**
 * What relative paths (DATA_DIR, ...) and .env are resolved against: the repository root, so the server behaves
 * the same from any cwd, or for a standalone binary, which has no repository, the directory it is started in.
 */
export const baseDir = isBinary ? process.cwd() : repoRoot;

function env(name: string, fallback: string): string {
  const v = process.env[name];
  return v === undefined || v.trim() === '' ? fallback : v.trim();
}

function bool(name: string, fallback: boolean): boolean {
  const v = env(name, String(fallback)).toLowerCase();
  return v === 'true' || v === '1' || v === 'yes';
}

function int(name: string, fallback: number): number {
  const n = Number(env(name, String(fallback)));
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer`);
  return n;
}

function positiveInt(name: string, fallback: number): number {
  const n = int(name, fallback);
  if (n === 0) throw new Error(`${name} must be a positive integer`);
  return n;
}

export interface S3Target {
  /** e.g. https://s3.ca-central-1.amazonaws.com or https://<account>.r2.cloudflarestorage.com (no bucket). */
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Prepended to each backup's file name to form its object key. */
  prefix: string;
}

/** Parses durations like "900", "15m", "12h", "7d" into seconds. */
export function parseDuration(name: string, value: string): number {
  const m = /^(\d+)\s*([smhd]?)$/.exec(value.trim());
  if (!m) throw new Error(`${name} must be a duration such as 15m, 12h or 7d`);
  const unit = { '': 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2] as '' | 's' | 'm' | 'h' | 'd'];
  return Number(m[1]) * unit;
}

const resolvePath = (p: string) => (path.isAbsolute(p) ? p : path.resolve(baseDir, p));

/** WEB_DIST if set; otherwise the build in the repository, or the copy embedded in a standalone binary. */
function webDist(): StaticRoot {
  const dir = env('WEB_DIST', '');
  if (dir) return resolvePath(dir);
  return isBinary ? embeddedFiles('web/') : path.join(repoRoot, 'web-frontend', 'dist');
}

export function loadConfig() {
  const dataDir = resolvePath(env('DATA_DIR', 'data'));
  const cookieSecure = env('COOKIE_SECURE', 'auto').toLowerCase();
  if (!['auto', 'true', 'false'].includes(cookieSecure)) throw new Error('COOKIE_SECURE must be auto, true or false');
  const smtpHost = env('SMTP_HOST', '');

  const s3Bucket = env('BACKUP_S3_BUCKET', '');
  let backupS3: S3Target | null = null;
  if (s3Bucket) {
    const required = ['BACKUP_S3_ENDPOINT', 'BACKUP_S3_ACCESS_KEY_ID', 'BACKUP_S3_SECRET_ACCESS_KEY'];
    const missing = required.filter((n) => env(n, '') === '');
    if (missing.length) throw new Error(`BACKUP_S3_BUCKET is set, so ${missing.join(', ')} must be set too`);
    const endpoint = env('BACKUP_S3_ENDPOINT', '');
    if (!/^https?:\/\/[^/]+/.test(endpoint)) throw new Error('BACKUP_S3_ENDPOINT must be a URL such as https://s3.ca-central-1.amazonaws.com');
    backupS3 = {
      endpoint: endpoint.replace(/\/+$/, ''),
      bucket: s3Bucket,
      region: env('BACKUP_S3_REGION', 'us-east-1'),
      accessKeyId: env('BACKUP_S3_ACCESS_KEY_ID', ''),
      secretAccessKey: env('BACKUP_S3_SECRET_ACCESS_KEY', ''),
      prefix: env('BACKUP_S3_PREFIX', 'parsimony/').replace(/^\/+/, ''),
    };
  }

  return {
    dataDir,
    dbPath: resolvePath(env('DATABASE_PATH', path.join(dataDir, 'parsimony.sqlite'))),
    host: env('HOST', '127.0.0.1'),
    port: int('PORT', 3001),
    trustProxy: bool('TRUST_PROXY', false),
    backupDir: resolvePath(env('BACKUP_DIR', path.join(dataDir, 'backups'))),
    backupKeep: int('BACKUP_KEEP', 10),
    backupOnStart: bool('BACKUP_ON_START', true),
    /**
     * Seconds. 0: back up on every start. Otherwise a start backs up only when the newest backup is at least
     * this old (or migrations are pending), and a running server backs up again once it is this old.
     */
    backupInterval: parseDuration('BACKUP_INTERVAL', env('BACKUP_INTERVAL', '0')),
    /** Where each new backup is also uploaded (S3-compatible storage), or null. */
    backupS3,
    webDist: webDist(),
    currency: env('CURRENCY', 'CAD'),
    locale: env('LOCALE', 'en-CA'),
    auth: {
      jwtSecret: env('JWT_SECRET', ''),
      accessTokenTtl: parseDuration('ACCESS_TOKEN_TTL', env('ACCESS_TOKEN_TTL', '15m')),
      refreshTokenTtl: parseDuration('REFRESH_TOKEN_TTL', env('REFRESH_TOKEN_TTL', '7d')),
      passwordResetTtl: parseDuration('PASSWORD_RESET_TTL', env('PASSWORD_RESET_TTL', '30m')),
      cookieSecure: cookieSecure as 'auto' | 'true' | 'false',
      /** Per client IP, per route: setup, forgot-password and reset-password requests; per user: password changes. */
      authRateLimit: int('AUTH_RATE_LIMIT_PER_MINUTE', 10),
      /** Failed sign-ins per client IP per minute (successful sign-ins never count). */
      loginIpFailureLimit: int('LOGIN_IP_FAILURES_PER_MINUTE', 100),
      /** Consecutive failed sign-ins for one email before it is temporarily locked (0 disables). */
      loginLockoutThreshold: int('LOGIN_LOCKOUT_THRESHOLD', 5),
      /** First lock length; each further failure doubles it up to loginLockoutMax (seconds). */
      loginLockoutBase: parseDuration('LOGIN_LOCKOUT_BASE', env('LOGIN_LOCKOUT_BASE', '1m')),
      loginLockoutMax: parseDuration('LOGIN_LOCKOUT_MAX', env('LOGIN_LOCKOUT_MAX', '15m')),
      /** Refresh requests per session per minute. */
      refreshRateLimit: int('REFRESH_RATE_LIMIT_PER_MINUTE', 30),
      apiRateLimit: int('API_RATE_LIMIT_PER_MINUTE', 600),
      /** Expensive requests (rule runs and dry runs, statement parse and commit, statement-format writes) per user per minute. */
      heavyRateLimit: int('HEAVY_RATE_LIMIT_PER_MINUTE', 30),
      auditRetentionDays: int('AUDIT_RETENTION_DAYS', 365),
      adminEmail: env('ADMIN_EMAIL', ''),
      adminPassword: env('ADMIN_PASSWORD', ''),
    },
    smtp: smtpHost
      ? {
          host: smtpHost,
          port: int('SMTP_PORT', 587),
          secure: bool('SMTP_SECURE', false),
          user: env('SMTP_USER', ''),
          password: env('SMTP_PASSWORD', ''),
          from: env('SMTP_FROM', env('SMTP_USER', 'parsimony@localhost')),
        }
      : null,
    publicUrl: env('PUBLIC_URL', '').replace(/\/+$/, ''),
    limits: {
      /** Records one statement parse may produce, and records one import commit may insert. */
      importMaxRecords: positiveInt('IMPORT_MAX_RECORDS', 10_000),
      /** Categorization rules per scope (personal / business); a rule run evaluates at most this many. */
      maxRulesPerScope: positiveInt('RULES_MAX_PER_SCOPE', 2_000),
    },
  };
}

export type Config = ReturnType<typeof loadConfig>;

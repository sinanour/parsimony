import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { S3Target } from '../config';
import type { Db } from '../db';

const BACKUP_NAME = /^parsimony-(\d{8})-(\d{6})\.sqlite$/;

/** Backup file names, newest first. */
function listBackups(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => BACKUP_NAME.test(f))
    .sort()
    .reverse();
}

/** Writes a consistent snapshot with VACUUM INTO and keeps the newest `keep` backups. */
export function backupDatabase(db: Db, dir: string, keep: number): string {
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
  const file = path.join(dir, `parsimony-${stamp}.sqlite`);
  // Two backups within the same second (a restart loop) would collide; the existing one is fresh enough.
  if (fs.existsSync(file)) return file;
  db.raw.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);

  for (const old of listBackups(dir).slice(Math.max(keep, 1))) fs.rmSync(path.join(dir, old));
  return file;
}

/** Seconds since the newest backup in `dir` was taken (from its name, which is UTC), or Infinity if there is none. */
export function newestBackupAge(dir: string, now = Date.now()): number {
  const newest = listBackups(dir)[0];
  if (!newest) return Infinity;
  const [, d, t] = BACKUP_NAME.exec(newest)!;
  const taken = Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +t.slice(0, 2), +t.slice(2, 4), +t.slice(4, 6));
  return Math.max(0, (now - taken) / 1000);
}

// ---------- off-site copies (S3-compatible storage, AWS Signature Version 4) ----------

const sha256 = (data: string | Buffer) => crypto.createHash('sha256').update(data).digest('hex');
const hmac = (key: crypto.BinaryLike, data: string) => crypto.createHmac('sha256', key).update(data).digest();

/** RFC 3986 encoding of one path segment, as SigV4 requires. */
const encodeSegment = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export interface SignInput {
  method: string;
  /** The encoded path, e.g. /bucket/key. */
  path: string;
  /** Request headers to sign; must include host and x-amz-content-sha256. */
  headers: Record<string, string>;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** e.g. 20130524T000000Z */
  amzDate: string;
}

/** The Authorization header for an S3 request without a query string. */
export function signV4(input: SignInput): string {
  const date = input.amzDate.slice(0, 8);
  const scope = `${date}/${input.region}/s3/aws4_request`;
  const names = Object.keys(input.headers).map((h) => h.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(input.headers).map(([k, v]) => [k.toLowerCase(), v]));
  const canonicalHeaders = names.map((n) => `${n}:${lower[n].trim().replace(/\s+/g, ' ')}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalRequest = [input.method, input.path, '', canonicalHeaders, signedHeaders, lower['x-amz-content-sha256']].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', input.amzDate, scope, sha256(canonicalRequest)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${input.secretAccessKey}`, date), input.region), 's3'), 'aws4_request');
  const signature = crypto.createHmac('sha256', key).update(stringToSign).digest('hex');
  return `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

/** Uploads a backup file to the bucket (path-style URL) and returns its object key. */
export async function uploadBackup(target: S3Target, file: string, now = new Date()): Promise<string> {
  const body = fs.readFileSync(file);
  const key = `${target.prefix}${path.basename(file)}`;
  const endpoint = new URL(target.endpoint);
  const basePath = endpoint.pathname.replace(/\/+$/, '');
  const objectPath = `${basePath}/${encodeSegment(target.bucket)}/${key.split('/').map(encodeSegment).join('/')}`;
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const headers: Record<string, string> = {
    host: endpoint.host,
    'x-amz-content-sha256': sha256(body),
    'x-amz-date': amzDate,
  };
  const authorization = signV4({ method: 'PUT', path: objectPath, headers, amzDate, ...target });
  // fetch derives Host from the URL itself (the same value as endpoint.host), so it is not passed again.
  const { host: _host, ...sent } = headers;
  const res = await fetch(`${endpoint.origin}${objectPath}`, {
    method: 'PUT',
    headers: { ...sent, authorization, 'content-type': 'application/octet-stream' },
    body,
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    const text = (await res.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 300);
    throw new Error(`upload to ${target.bucket}/${key} failed: HTTP ${res.status} ${text}`);
  }
  return key;
}

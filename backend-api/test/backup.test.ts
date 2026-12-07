import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app';
import { loadConfig, type Config } from '../src/config';
import { newestBackupAge, signV4, uploadBackup } from '../src/services/backup';
import { serveStatic } from '../src/http';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'parsimony-backup-test-'));
}

function configFor(dir: string, overrides: Partial<Config> = {}): Config {
  const base = loadConfig();
  return {
    ...base,
    dataDir: dir,
    dbPath: path.join(dir, 'parsimony.sqlite'),
    backupDir: path.join(dir, 'backups'),
    webDist: path.join(dir, 'no-dist'),
    backupS3: null,
    ...overrides,
    auth: { ...base.auth, jwtSecret: '', adminEmail: '', adminPassword: '' },
  };
}

async function startAndClose(config: Config): Promise<string | null> {
  const app = await createApp(config, { mailer: null });
  // The server never listened; closing it still emits 'close', which closes the database.
  await new Promise((r) => app.server.close(r));
  return app.backupFile;
}

function backupName(msAgo: number): string {
  const stamp = new Date(Date.now() - msAgo).toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
  return `parsimony-${stamp}.sqlite`;
}

test('SigV4 matches the AWS documentation example (GET object)', () => {
  // https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
  const auth = signV4({
    method: 'GET',
    path: '/test.txt',
    headers: {
      host: 'examplebucket.s3.amazonaws.com',
      range: 'bytes=0-9',
      'x-amz-content-sha256': 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      'x-amz-date': '20130524T000000Z',
    },
    region: 'us-east-1',
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    amzDate: '20130524T000000Z',
  });
  assert.equal(
    auth,
    'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, ' +
      'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, ' +
      'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
  );
});

test('newestBackupAge reads the UTC time from the newest file name', () => {
  const dir = tempDir();
  assert.equal(newestBackupAge(dir), Infinity);
  fs.writeFileSync(path.join(dir, 'parsimony-20260101-000000.sqlite'), '');
  fs.writeFileSync(path.join(dir, 'parsimony-20260102-120000.sqlite'), '');
  fs.writeFileSync(path.join(dir, 'unrelated-20991231-000000.sqlite'), '');
  assert.equal(newestBackupAge(dir, Date.UTC(2026, 0, 2, 13, 0, 0)), 3600);
});

test('BACKUP_INTERVAL=0 backs up on every start', async () => {
  const dir = tempDir();
  const config = configFor(dir, { backupOnStart: true, backupInterval: 0 });
  assert.equal(await startAndClose(config), null, 'a new database has nothing to back up');
  fs.mkdirSync(config.backupDir, { recursive: true });
  fs.writeFileSync(path.join(config.backupDir, backupName(60_000)), '');
  const file = await startAndClose(config);
  assert.ok(file && fs.statSync(file).size > 0, 'backs up although the newest backup is a minute old');
});

test('with BACKUP_INTERVAL a start skips the backup while the newest is recent, and takes one once it is due', async () => {
  const dir = tempDir();
  const config = configFor(dir, { backupOnStart: true, backupInterval: 24 * 3600 });
  await startAndClose(config); // creates and migrates the database
  fs.mkdirSync(config.backupDir, { recursive: true });

  const recent = path.join(config.backupDir, backupName(3600_000));
  fs.writeFileSync(recent, '');
  assert.equal(await startAndClose(config), null);

  fs.rmSync(recent);
  fs.writeFileSync(path.join(config.backupDir, backupName(25 * 3600_000)), '');
  const file = await startAndClose(config);
  assert.ok(file && fs.statSync(file).size > 0);
});

test('with BACKUP_INTERVAL a start that will migrate backs up anyway', async () => {
  const dir = tempDir();
  const config = configFor(dir, { backupOnStart: true, backupInterval: 24 * 3600 });
  await startAndClose(config);
  fs.mkdirSync(config.backupDir, { recursive: true });
  fs.writeFileSync(path.join(config.backupDir, backupName(3600_000)), '');

  const { DatabaseSync } = await import('node:sqlite');
  const raw = new DatabaseSync(config.dbPath);
  // 006 only creates an index IF NOT EXISTS, so it can safely run again.
  raw.exec("DELETE FROM schema_migrations WHERE id LIKE '006_%'");
  raw.close();
  assert.ok(await startAndClose(config));
});

test('uploadBackup PUTs the file path-style with a valid signature', async () => {
  const dir = tempDir();
  const file = path.join(dir, 'parsimony-20260102-030405.sqlite');
  fs.writeFileSync(file, crypto.randomBytes(4096));
  const target = {
    endpoint: '',
    bucket: 'my-bucket',
    region: 'auto',
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'secret',
    prefix: 'household books/',
  };

  let received: { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: Buffer } | null = null;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      received = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) };
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  target.endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const key = await uploadBackup(target, file, new Date(Date.UTC(2026, 0, 2, 3, 4, 5)));
    assert.equal(key, 'household books/parsimony-20260102-030405.sqlite');
  } finally {
    server.close();
  }

  const r = received!;
  assert.equal(r.method, 'PUT');
  assert.equal(r.url, '/my-bucket/household%20books/parsimony-20260102-030405.sqlite');
  assert.deepEqual(r.body, fs.readFileSync(file));
  assert.equal(r.headers['x-amz-content-sha256'], crypto.createHash('sha256').update(r.body).digest('hex'));
  assert.equal(r.headers['x-amz-date'], '20260102T030405Z');
  // Re-derive the signature from what the server actually received.
  const expected = signV4({
    method: 'PUT',
    path: r.url!,
    headers: { host: r.headers.host!, 'x-amz-content-sha256': r.headers['x-amz-content-sha256'] as string, 'x-amz-date': '20260102T030405Z' },
    region: 'auto',
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'secret',
    amzDate: '20260102T030405Z',
  });
  assert.equal(r.headers.authorization, expected);
});

test('uploadBackup reports the storage error', async () => {
  const dir = tempDir();
  const file = path.join(dir, 'parsimony-20260102-030405.sqlite');
  fs.writeFileSync(file, 'x');
  const server = http.createServer((_req, res) => {
    res.writeHead(403);
    res.end('<Error><Code>AccessDenied</Code></Error>');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await assert.rejects(
      uploadBackup({ endpoint, bucket: 'b', region: 'us-east-1', accessKeyId: 'a', secretAccessKey: 's', prefix: '' }, file),
      /HTTP 403 .*AccessDenied/,
    );
  } finally {
    server.close();
  }
});

test('the backup configuration is validated', () => {
  const saved = { ...process.env };
  try {
    process.env.BACKUP_S3_BUCKET = 'b';
    delete process.env.BACKUP_S3_ENDPOINT;
    assert.throws(() => loadConfig(), /BACKUP_S3_ENDPOINT, BACKUP_S3_ACCESS_KEY_ID, BACKUP_S3_SECRET_ACCESS_KEY must be set/);
    Object.assign(process.env, { BACKUP_S3_ENDPOINT: 'https://s3.example.test/', BACKUP_S3_ACCESS_KEY_ID: 'a', BACKUP_S3_SECRET_ACCESS_KEY: 's', BACKUP_INTERVAL: '12h' });
    const c = loadConfig();
    assert.equal(c.backupS3?.endpoint, 'https://s3.example.test');
    assert.equal(c.backupS3?.prefix, 'parsimony/');
    assert.equal(c.backupInterval, 12 * 3600);
  } finally {
    process.env = saved;
  }
});

test('the web app is served pre-compressed when the client accepts it', async () => {
  const dir = tempDir();
  fs.mkdirSync(path.join(dir, 'assets'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<html></html>');
  fs.writeFileSync(path.join(dir, 'assets', 'app.js'), 'plain');
  fs.writeFileSync(path.join(dir, 'assets', 'app.js.br'), 'brotli');
  fs.writeFileSync(path.join(dir, 'assets', 'app.js.gz'), 'gzip');
  const server = http.createServer((req, res) => {
    if (!serveStatic(dir, req, res)) res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const get = (encoding: string) =>
    new Promise<{ body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
      http
        .get({ port, path: '/assets/app.js', headers: { 'accept-encoding': encoding } }, (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => resolve({ body, headers: res.headers }));
        })
        .on('error', reject);
    });
  try {
    const br = await get('gzip, deflate, br');
    assert.equal(br.body, 'brotli');
    assert.equal(br.headers['content-encoding'], 'br');
    assert.equal(br.headers['content-type'], 'text/javascript; charset=utf-8');
    assert.equal(br.headers.vary, 'Accept-Encoding');
    assert.equal((await get('gzip')).body, 'gzip');
    const plain = await get('identity');
    assert.equal(plain.body, 'plain');
    assert.equal(plain.headers['content-encoding'], undefined);
  } finally {
    server.close();
  }
});

test('the web app is served from embedded files (standalone binary), with the SPA fallback', async () => {
  const files = new Map([
    ['index.html', Buffer.from('<html>index</html>')],
    ['assets/app.js', Buffer.from('plain')],
    ['assets/app.js.br', Buffer.from('brotli')],
  ]);
  const server = http.createServer((req, res) => {
    if (!serveStatic(files, req, res)) res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const br = await fetch(`${base}/assets/app.js`, { headers: { 'accept-encoding': 'br' } });
    assert.equal(br.headers.get('content-encoding'), 'br');
    assert.equal(br.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    const plain = await fetch(`${base}/assets/app.js`, { headers: { 'accept-encoding': 'identity' } });
    assert.equal(await plain.text(), 'plain');
    for (const p of ['/', '/expenses/42', '/assets/missing.js', '/../../etc/passwd', '/%2e%2e/%2e%2e/etc/passwd']) {
      const res = await fetch(base + p);
      assert.equal(await res.text(), '<html>index</html>', p);
      assert.equal(res.headers.get('cache-control'), 'no-cache', p);
    }
    assert.equal(serveStatic(new Map(), { url: '/', headers: {} } as http.IncomingMessage, {} as http.ServerResponse), false);
  } finally {
    server.close();
  }
});

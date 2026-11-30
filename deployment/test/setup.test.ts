import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { Profiles, renderEnvFile } from '../src/profiles';
import { Prompter } from '../src/prompt';
import { parseEnv } from '../src/release';
import { askAppSettings, s3Endpoint, validCurrency, validDuration, validHostname, validHttpUrl, validLocale } from '../src/settings';
import { flySecrets, renderFlyToml } from '../src/targets/fly';

/** A Prompter fed these answers, one per line, with its output captured. */
function scripted(answers: string[]): { p: Prompter; output: () => string } {
  const input = new PassThrough();
  const out = new PassThrough();
  let text = '';
  out.on('data', (d) => (text += d));
  input.end(answers.map((a) => `${a}\n`).join(''));
  return { p: new Prompter(input, out), output: () => text };
}

test('renderFlyToml sets the app and region and drops [env] keys the settings provide', () => {
  const template = fs.readFileSync(path.join(import.meta.dirname, '..', '..', 'fly.toml'), 'utf8');
  const out = renderFlyToml(template, { app: 'books-abc', region: 'ams', settingKeys: ['BACKUP_INTERVAL', 'CURRENCY'] });
  assert.match(out, /^app = "books-abc"$/m);
  assert.match(out, /^primary_region = "ams"$/m);
  assert.doesNotMatch(out, /BACKUP_INTERVAL/);
  assert.match(out, /BACKUP_KEEP = "30"/, 'keys the settings do not provide stay');
  assert.match(out, /TRUST_PROXY = "false"/);
  assert.match(out, /destination = "\/data"/);
  assert.equal((out.match(/^app =/gm) ?? []).length, 1);
});

test('flySecrets leaves out fixed [env] keys and empty values', () => {
  const env = new Map([['CURRENCY', 'EUR'], ['TRUST_PROXY', 'true'], ['SMTP_USER', ''], ['SMTP_FROM', 'Books <b@example.com>']]);
  assert.equal(flySecrets(env), 'CURRENCY=EUR\nSMTP_FROM=Books <b@example.com>\n');
});

test('env files quote only when needed, refuse single quotes, and round-trip', () => {
  const env = new Map([['A', 'plain'], ['B', 'Parsimony <x@example.com>'], ['C', 'p@ss "word" $HOME']]);
  const text = renderEnvFile(env, 'test');
  assert.match(text, /^A=plain$/m);
  assert.match(text, /^B='Parsimony <x@example.com>'$/m);
  assert.match(text, /^C='p@ss "word" \$HOME'$/m);
  assert.deepEqual(parseEnv(text), env);
  assert.throws(() => renderEnvFile(new Map([['X', "it's"]]), 't'), /single quote/);
});

test('profiles are saved with a private settings file and listed by name', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsimony-profiles-'));
  const profiles = new Profiles(path.join(dir, '.targets'));
  assert.deepEqual(profiles.list(), []);
  profiles.save({ kind: 'sprite', name: 'home', sprite: 'books' }, new Map([['CURRENCY', 'CAD'], ['BACKUP_S3_SECRET_ACCESS_KEY', 's3cr3t']]));
  profiles.save({ kind: 'fly', name: 'cloud', app: 'a', org: 'personal', region: 'yyz', volumeSizeGb: 1 });
  assert.deepEqual(profiles.list().map((p) => p.name), ['cloud', 'home']);
  assert.equal(fs.statSync(profiles.envPath('home')).mode & 0o777, 0o600);
  assert.equal(profiles.loadEnv('home').get('BACKUP_S3_SECRET_ACCESS_KEY'), 's3cr3t');
  assert.equal(profiles.loadEnv('cloud').size, 0);
  assert.throws(() => profiles.load('missing'), /npm run setup/);
  assert.throws(() => profiles.save({ kind: 'sprite', name: 'Bad Name', sprite: 'x' }), /not a valid target name/);
});

test('validators', () => {
  assert.equal(validCurrency('CAD'), null);
  assert.ok(validCurrency('dollars'));
  assert.equal(validLocale('fr-CA'), null);
  assert.ok(validLocale('not a locale'));
  assert.equal(validDuration('24h'), null);
  assert.equal(validDuration('0'), null);
  assert.ok(validDuration('daily'));
  assert.equal(validHttpUrl('https://books.example.com'), null);
  assert.ok(validHttpUrl('https://books.example.com/app'));
  assert.ok(validHttpUrl('books.example.com'));
  assert.equal(validHostname('books.example.com'), null);
  assert.ok(validHostname('localhost'));
});

test('S3 endpoints for each provider', () => {
  assert.deepEqual(s3Endpoint('aws', 'ca-central-1'), { endpoint: 'https://s3.ca-central-1.amazonaws.com', region: 'ca-central-1' });
  assert.deepEqual(s3Endpoint('r2', 'abc'), { endpoint: 'https://abc.r2.cloudflarestorage.com', region: 'auto' });
  assert.deepEqual(s3Endpoint('b2', 'us-west-004'), { endpoint: 'https://s3.us-west-004.backblazeb2.com', region: 'us-west-004' });
});

test('askAppSettings walks through formatting, backups to R2 and email', async () => {
  const account = 'a'.repeat(32);
  const { p, output } = scripted([
    'eur', // currency (lowercase is accepted and upper-cased)
    'fr-FR',
    '', // public URL: take the suggestion
    '', // interval: 24h
    '14',
    'y', // off-site
    '2', // R2
    'not-hex', // rejected, asked again
    account,
    'parsimony-backups',
    'AKID',
    'secret-key',
    '', // prefix
    'y', // email
    'smtp.example.com',
    '465',
    'mailer@example.com',
    'mail-password',
    '', // sender: suggested from the user name
  ]);
  const env = await askAppSettings(p, new Map([['HTTP_PORT', '8080']]), { publicUrl: 'https://books.example.com' });
  p.close();
  assert.deepEqual(Object.fromEntries(env), {
    HTTP_PORT: '8080',
    CURRENCY: 'EUR',
    LOCALE: 'fr-FR',
    PUBLIC_URL: 'https://books.example.com',
    BACKUP_INTERVAL: '24h',
    BACKUP_KEEP: '14',
    BACKUP_S3_ENDPOINT: `https://${account}.r2.cloudflarestorage.com`,
    BACKUP_S3_REGION: 'auto',
    BACKUP_S3_BUCKET: 'parsimony-backups',
    BACKUP_S3_ACCESS_KEY_ID: 'AKID',
    BACKUP_S3_SECRET_ACCESS_KEY: 'secret-key',
    BACKUP_S3_PREFIX: 'parsimony/',
    SMTP_HOST: 'smtp.example.com',
    SMTP_PORT: '465',
    SMTP_SECURE: 'true',
    SMTP_USER: 'mailer@example.com',
    SMTP_PASSWORD: 'mail-password',
    SMTP_FROM: 'Parsimony <mailer@example.com>',
  });
  assert.match(output(), /account ID is 32 hexadecimal characters/);
  assert.doesNotMatch(output(), /secret-key|mail-password/, 'secrets are not echoed');
});

test('askAppSettings offers the current values, keeps secrets on an empty answer, and removes declined features', async () => {
  const current = new Map([
    ['CURRENCY', 'USD'], ['LOCALE', 'en-US'], ['BACKUP_INTERVAL', '12h'], ['BACKUP_KEEP', '5'],
    ['BACKUP_S3_ENDPOINT', 'https://s3.us-east-2.amazonaws.com'], ['BACKUP_S3_REGION', 'us-east-2'], ['BACKUP_S3_BUCKET', 'b-1'],
    ['BACKUP_S3_ACCESS_KEY_ID', 'K'], ['BACKUP_S3_SECRET_ACCESS_KEY', 'old-secret'], ['BACKUP_S3_PREFIX', 'p/'],
    ['SMTP_HOST', 'smtp.example.com'], ['SMTP_PASSWORD', 'x'], ['JWT_SECRET', 'kept-as-is'],
  ]);
  // Every answer empty (take the defaults), except declining email.
  const { p } = scripted(['', '', '', '', '', '', '', '', '', '', '', '', 'n']);
  const env = await askAppSettings(p, current, {});
  p.close();
  assert.equal(env.get('CURRENCY'), 'USD');
  assert.equal(env.get('BACKUP_INTERVAL'), '12h');
  assert.equal(env.get('BACKUP_S3_ENDPOINT'), 'https://s3.us-east-2.amazonaws.com');
  assert.equal(env.get('BACKUP_S3_SECRET_ACCESS_KEY'), 'old-secret');
  assert.equal(env.get('JWT_SECRET'), 'kept-as-is', 'settings the questions do not own are kept');
  assert.equal(env.has('SMTP_HOST'), false);
  assert.equal(env.has('SMTP_PASSWORD'), false);
});

test('the prompter fails instead of hanging when input ends', async () => {
  const { p } = scripted([]);
  await assert.rejects(p.text('Anything'), /Input ended/);
  p.close();
});

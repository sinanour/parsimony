import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ciFlyToml, secretKeys, volumeRegion } from '../src/fly-ci';

const root = path.join(import.meta.dirname, '..', '..');
const template = fs.readFileSync(path.join(root, 'fly.toml'), 'utf8');
const volumes = (...v: object[]) => JSON.stringify(v);
const data = { id: 'vol_1', name: 'parsimony_data', region: 'ams', attached_machine_id: 'm1' };

test('the config has the app, the region of its volume, and no [env] entry that is a secret', () => {
  const out = ciFlyToml(template, 'books-abc', volumes(data, { ...data, name: 'other', region: 'iad' }), JSON.stringify([{ name: 'BACKUP_KEEP' }, { Name: 'CURRENCY' }]));
  assert.match(out, /^app = "books-abc"$/m);
  assert.match(out, /^primary_region = "ams"$/m);
  assert.doesNotMatch(out, /^\s*BACKUP_KEEP/m);
  assert.match(out, /BACKUP_INTERVAL = "24h"/);
  assert.match(out, /source = "parsimony_data"/);
});

test('fixed [env] entries stay, whatever the secrets', () => {
  const all = ['DATA_DIR', 'TRUST_PROXY', 'COOKIE_SECURE'];
  assert.deepEqual(secretKeys(JSON.stringify(all.map((name) => ({ name })))), []);
  assert.deepEqual(secretKeys('[]'), []);
});

test('an app without exactly one data volume is refused', () => {
  assert.equal(volumeRegion(volumes(data)), 'ams');
  assert.throws(() => volumeRegion('[]'), /found 0/);
  assert.throws(() => volumeRegion(volumes({ ...data, name: 'data' })), /found 0/);
  assert.throws(() => volumeRegion(volumes(data, { ...data, id: 'vol_2' })), /found 2/);
  assert.throws(() => volumeRegion(volumes({ name: 'parsimony_data' })), /no region/);
});

test('listings that cannot be read, and bad app names, are refused', () => {
  for (const bad of ['', 'null', '{}', 'Error: not found', '[null]']) {
    assert.throws(() => volumeRegion(bad), /Could not read/, bad);
    assert.throws(() => secretKeys(bad), /Could not read/, bad);
  }
  assert.throws(() => secretKeys('[{"digest":"x"}]'), /Could not read/);
  for (const app of ['', 'Books', 'a"b', '--x']) assert.throws(() => ciFlyToml(template, app, volumes(data), '[]'), /FLY_APP/, app);
});

test('the command writes the file, or fails without writing it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parsimony-fly-ci-'));
  try {
    const file = (name: string, text: string) => {
      fs.writeFileSync(path.join(dir, name), text);
      return path.join(dir, name);
    };
    const secrets = file('secrets.json', '[]');
    const command = (vols: string, out: string) => ['--import', 'tsx', path.join(root, 'deployment', 'src', 'fly-ci.ts'), 'books', vols, secrets, path.join(dir, out)];
    const cwd = path.join(root, 'deployment');
    execFileSync(process.execPath, command(file('ok.json', volumes(data)), 'ok.toml'), { cwd });
    assert.match(fs.readFileSync(path.join(dir, 'ok.toml'), 'utf8'), /^app = "books"$/m);
    const bad = spawnSync(process.execPath, command(file('none.json', '[]'), 'bad.toml'), { cwd, encoding: 'utf8' });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /Nothing was deployed/);
    assert.ok(!fs.existsSync(path.join(dir, 'bad.toml')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { newKey, pack, unpack } from '../src/runner.ts';
import { tempPaths } from './helpers.ts';

test('packs the Offerstar folder encrypted, and opens it only with the key', async () => {
  const from = await tempPaths();
  await mkdir(join(from.home, 'profile', 'experience'), { recursive: true });
  await mkdir(join(from.home, 'addons', 'naukri'), { recursive: true });
  await mkdir(join(from.home, 'logs'), { recursive: true });
  await writeFile(join(from.home, 'config.yaml'), 'version: 1\n');
  await writeFile(join(from.home, 'profile', 'experience', 'acme.md'), '# Acme\n');
  await writeFile(join(from.home, '.env'), 'NAUKRI_PASSWORD="secret-value"\n');
  await writeFile(join(from.home, 'addons', 'naukri', 'big.bin'), 'x');
  await writeFile(join(from.home, 'logs', 'daily.log'), 'log');

  const key = newKey();
  const data = await pack(from, key, { 'board.json': Buffer.from('{"userId":"runner"}') });
  assert.ok(!data.includes(Buffer.from('secret-value')), 'nothing readable in the file');

  const to = await tempPaths();
  await mkdir(to.home, { recursive: true });
  await assert.rejects(unpack(to, newKey(), data), /wrong key/);
  const tampered = Buffer.from(data);
  tampered[tampered.length - 1]! ^= 1;
  await assert.rejects(unpack(to, key, tampered), /wrong key|changed/);

  const n = await unpack(to, key, data);
  assert.equal(n, 4);
  assert.equal(await readFile(join(to.home, 'profile', 'experience', 'acme.md'), 'utf8'), '# Acme\n');
  assert.equal(await readFile(join(to.home, 'board.json'), 'utf8'), '{"userId":"runner"}');
  assert.ok(!existsSync(join(to.home, 'addons')), 'add-ons are installed on the runner, not carried');
  assert.ok(!existsSync(join(to.home, 'logs')));
});

test('refuses a key of the wrong size', async () => {
  const p = await tempPaths();
  await mkdir(p.home, { recursive: true });
  await assert.rejects(pack(p, 'c2hvcnQ='), /32 bytes/);
});

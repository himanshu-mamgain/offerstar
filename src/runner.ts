// The scheduled runner: Offerstar's daily run on GitHub Actions, in a private
// repository of the user's own. Its Offerstar folder travels between runs as one
// encrypted file committed to that repository. The key is a GitHub secret, so
// the file is unreadable without it, even to someone who can read the repo.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { Paths } from './paths.ts';

const MAGIC = Buffer.from('OFRS1');
// Recreated on the runner, or too big and not needed there.
const SKIP = new Set(['addons', 'bin', 'logs', 'applications', 'node_modules']);
const MAX_FILE = 20 * 1024 * 1024;

export function newKey(): string {
  return randomBytes(32).toString('base64');
}

function keyBytes(key: string): Buffer {
  const k = Buffer.from(key.trim(), 'base64');
  if (k.length !== 32) throw new Error('the runner key must be 32 bytes, base64 (offerstar runner export prints one)');
  return k;
}

async function walk(root: string, dir = root, out: string[] = []): Promise<string[]> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const rel = relative(root, full);
    if (rel.split(sep).some((p) => SKIP.has(p))) continue;
    if (entry.isDirectory()) await walk(root, full, out);
    else if (entry.isFile() && (await stat(full)).size <= MAX_FILE) out.push(rel);
  }
  return out;
}

/** Packs the Offerstar folder (without add-ons, logs or tailored applications) into one encrypted file. */
export async function pack(paths: Paths, key: string, overrides: Record<string, Buffer> = {}): Promise<Buffer> {
  const files: Record<string, string> = {};
  for (const rel of await walk(paths.home)) files[rel.split(sep).join('/')] = (await readFile(join(paths.home, rel))).toString('base64');
  for (const [rel, data] of Object.entries(overrides)) files[rel] = data.toString('base64');
  const plain = gzipSync(Buffer.from(JSON.stringify({ v: 1, files })));
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyBytes(key), iv);
  cipher.setAAD(MAGIC);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), body]);
}

/** Opens a packed file into the Offerstar folder, replacing the files it holds. Returns how many it wrote. */
export async function unpack(paths: Paths, key: string, data: Buffer): Promise<number> {
  if (!data.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('not an Offerstar runner file');
  const iv = data.subarray(MAGIC.length, MAGIC.length + 12);
  const tag = data.subarray(MAGIC.length + 12, MAGIC.length + 28);
  const decipher = createDecipheriv('aes-256-gcm', keyBytes(key), iv);
  decipher.setAAD(MAGIC);
  decipher.setAuthTag(tag);
  let plain: Buffer;
  try {
    plain = Buffer.concat([decipher.update(data.subarray(MAGIC.length + 28)), decipher.final()]);
  } catch {
    throw new Error('could not open the runner file: wrong key, or the file was changed');
  }
  const { files } = JSON.parse(gunzipSync(plain).toString('utf8')) as { files: Record<string, string> };
  let n = 0;
  for (const [rel, b64] of Object.entries(files)) {
    // Paths come from our own pack, but never write outside the folder.
    if (rel.startsWith('/') || rel.split('/').includes('..')) continue;
    const target = join(paths.home, ...rel.split('/'));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, Buffer.from(b64, 'base64'), rel === '.env' || rel === 'board.json' ? { mode: 0o600 } : {});
    n++;
  }
  return n;
}

export async function packToFile(paths: Paths, key: string, file: string, overrides?: Record<string, Buffer>): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, await pack(paths, key, overrides));
}

export async function unpackFile(paths: Paths, key: string, file: string): Promise<number> {
  if (!existsSync(file)) throw new Error(`${file} does not exist; run offerstar runner export on your laptop first`);
  await mkdir(paths.home, { recursive: true });
  return unpack(paths, key, await readFile(file));
}

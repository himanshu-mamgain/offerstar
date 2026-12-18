import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { CALLBACK_URL, checkTarget, loadSession, login } from '../src/board/auth.ts';
import { syncBoard } from '../src/board/sync.ts';
import { initHome } from '../src/home.ts';
import { openDb } from '../src/db.ts';
import { tempPaths } from './helpers.ts';

test('refuses a secret key and a plain http address', () => {
  assert.throws(() => checkTarget('https://x.supabase.co', 'sb_secret_abc'), /secret key/);
  assert.throws(() => checkTarget('http://x.supabase.co', 'sb_publishable_abc'), /https/);
});

test('signs in, refreshes, and uploads jobs and resumes as that user', async () => {
  const paths = await tempPaths();
  await initHome(paths);
  const seen: { method: string; url: string; auth?: string; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const url = req.url!;
      seen.push({ method: req.method!, url, auth: req.headers.authorization, body });
      res.setHeader('content-type', 'application/json');
      if (url.startsWith('/auth/')) {
        const refresh = url.includes('refresh_token');
        // The first token is already expired, to force a refresh.
        return res.end(JSON.stringify({ access_token: refresh ? 'new' : 'old', refresh_token: 'r2', expires_in: refresh ? 3600 : 0, user: { id: 'u1' } }));
      }
      res.end(url.includes('/object/list/') ? '[{"name":"stale.pdf"}]' : '[]');
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  try {
    await login(paths, origin, 'sb_publishable_x', {
      log: () => {},
      open: (url) => {
        assert.equal(new URL(url).searchParams.get('redirect_to'), CALLBACK_URL);
        void fetch(`${CALLBACK_URL}?code=abc`);
      },
    });

    const folder = join(paths.applications, 'a');
    await mkdir(folder);
    await writeFile(join(folder, 'resume.pdf'), '%PDF-1.4');
    const db = openDb(paths.db);
    const now = new Date().toISOString();
    db.prepare(
      "INSERT INTO jobs (source, source_id, company_name, title, url, first_seen_at, last_seen_at, fingerprint) VALUES ('x', '1', 'A', 'Engineer', 'javascript:alert(1)', ?, ?, 'f')",
    ).run(now, now);
    db.prepare("INSERT INTO applications (job_id, stage, channel, folder, check_ok) VALUES (1, 'drafted', 'x', ?, 1)").run(folder);
    // A job with no stage and no resume here (as on the scheduled runner).
    db.prepare(
      "INSERT INTO jobs (source, source_id, company_name, title, url, first_seen_at, last_seen_at, fingerprint) VALUES ('x', '2', 'B', 'Engineer', 'https://b.example/2', ?, ?, 'g')",
    ).run(now, now);
    db.close();

    assert.deepEqual(await syncBoard(paths), { jobs: 2, resumes: 1 });
    // Its empty stage and resume are left out, so they never wipe another device's.
    const bare = seen.filter((r) => r.url.startsWith('/rest/') && r.method === 'POST').map((r) => JSON.parse(r.body)).flat().find((r) => r.source_id === '2');
    assert.ok(bare && !('stage' in bare) && !('resume_path' in bare));
    assert.equal((await loadSession(paths)).accessToken, 'new');

    const upsert = seen.find((r) => r.url.startsWith('/rest/') && r.method === 'POST')!;
    const [row] = JSON.parse(upsert.body);
    assert.equal(upsert.auth, 'Bearer new');
    assert.equal(row.user_id, 'u1');
    assert.equal(row.url, null);
    assert.match(row.resume_path, /^u1\/[0-9a-f]{24}\.pdf$/);
    assert.ok(!upsert.body.includes(folder), 'local paths are not sent');
    assert.match(seen.find((r) => r.method === 'DELETE')!.body, /u1\/stale\.pdf/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

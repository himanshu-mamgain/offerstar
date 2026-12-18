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
      if (url.includes('/object/list/')) return res.end('[{"name":"stale.pdf"}]');
      if (req.method === 'GET' && url.startsWith('/rest/v1/offerstar_jobs')) {
        // What other members shared: one new open job, one closed, and one this laptop already has.
        const later = new Date(Date.now() + 60_000).toISOString();
        return res.end(JSON.stringify([
          { source: 'greenhouse', source_id: '77', company: 'Razorpay', title: 'Backend Engineer', location: 'Bengaluru', url: 'https://jobs.example.com/77', description: 'Node.js and PostgreSQL', status: 'open', last_seen_at: later },
          { source: 'greenhouse', source_id: '78', company: 'Razorpay', title: 'Old role', location: null, url: null, description: null, status: 'closed', last_seen_at: later },
          { source: 'x', source_id: '1', company: 'A', title: 'Engineer', location: null, url: null, description: null, status: 'open', last_seen_at: later },
        ]));
      }
      res.end('[]');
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
    db.close();

    assert.deepEqual(await syncBoard(paths), { jobs: 1, resumes: 1, pulled: 1 });
    assert.equal((await loadSession(paths)).accessToken, 'new');

    // The posting is shared, with nothing about the user in it.
    const shared = seen.find((r) => r.url.startsWith('/rest/v1/offerstar_jobs?on_conflict=source,source_id') && r.method === 'POST')!;
    const [job] = JSON.parse(shared.body);
    assert.equal(shared.auth, 'Bearer new');
    assert.equal(job.url, null);
    for (const key of ['user_id', 'score', 'stage', 'resume_path', 'gaps']) assert.ok(!(key in job), `${key} is not shared`);

    // The score, stage and resume go to the user's own row.
    const own = seen.find((r) => r.url.startsWith('/rest/v1/offerstar_matches?on_conflict=user_id,source,source_id'))!;
    const [match] = JSON.parse(own.body);
    assert.equal(match.user_id, 'u1');
    assert.equal(match.stage, 'drafted');
    assert.match(match.resume_path, /^u1\/[0-9a-f]{24}\.pdf$/);
    for (const r of seen) assert.ok(!r.body.includes(folder), 'local paths are not sent');

    // Another member's open job is now on this laptop, ready to score.
    const local = openDb(paths.db);
    const pulled = local.prepare("SELECT company_name, title, url, status FROM jobs WHERE source = 'greenhouse'").all();
    local.close();
    assert.deepEqual(pulled.map((j) => ({ ...j })), [{ company_name: 'Razorpay', title: 'Backend Engineer', url: 'https://jobs.example.com/77', status: 'open' }]);
    assert.match(seen.find((r) => r.method === 'DELETE')!.body, /u1\/stale\.pdf/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

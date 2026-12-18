import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigSchema } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { initHome } from '../src/home.ts';
import type { Reply, Transport } from '../src/instahyre/addon.ts';
import { API, appliedToday, applyCandidates, instahyreApply, instahyreSearch, listItems, mergeDetails, parseJob, shapeOf, toFetched } from '../src/instahyre/instahyre.ts';
import { EvidenceBlockSchema, type Profile } from '../src/profile.ts';
import { dailyScript } from '../src/schedule.ts';
import { tempPaths } from './helpers.ts';

const config = ConfigSchema.parse({
  version: 1,
  role: 'Full Stack Developer',
  locations: ['Gurgaon', 'Remote'],
  experienceYears: 3,
  instahyre: { enabled: true, minScore: 60, dailyLimit: 2 },
});
const profile: Profile = {
  blocks: [
    EvidenceBlockSchema.parse({
      id: 'exp-acme',
      type: 'experience',
      title: 'Software Developer',
      organization: 'Acme',
      highlights: ['Built payment APIs in Node.js'],
      skills: ['node.js', 'typescript', 'react', 'postgresql', 'aws'],
      verified: 'self',
      updated: '2026-11-01',
    }),
  ],
  problems: [],
  hash: 'h',
};

const listItem = (id: number, title: string, extra: Record<string, unknown> = {}) => ({
  id,
  candidate_title: title,
  employer: { id: 900 + id, company_name: `Company ${id}` },
  locations: [{ name: 'Gurgaon' }],
  keywords: ['Node.js', 'TypeScript', 'React', 'PostgreSQL', 'AWS'],
  work_ex_min: 2,
  work_ex_max: 5,
  ...extra,
});

const reply = (status: number, body: unknown): Reply => ({ status, body, text: JSON.stringify(body) });

// A stand-in for the signed-in browser that answers from a script.
function fakeTransport(answer: (method: string, path: string, q?: Record<string, string | number>, body?: unknown) => Reply) {
  const calls: { method: string; path: string; query?: Record<string, string | number>; body?: unknown }[] = [];
  const t: Transport = {
    get: async (path, query) => (calls.push({ method: 'GET', path, query }), answer('GET', path, query)),
    post: async (path, body) => (calls.push({ method: 'POST', path, body }), answer('POST', path, undefined, body)),
    close: async () => {},
  };
  return { t, calls };
}

const noPause = async () => {};

test('reads jobs from the list shapes Instahyre may send', () => {
  assert.equal(listItems({ objects: [{ id: 1 }] }).length, 1);
  assert.equal(listItems({ results: [{ id: 1 }, { id: 2 }] }).length, 2);
  assert.equal(listItems({ data: { jobs: [{ id: 1 }] } }).length, 1);
  assert.equal(listItems([{ id: 1 }]).length, 1);
  assert.deepEqual(listItems({ nothing: true }), []);

  const job = parseJob(listItem(7, 'SDE 2 - Backend'))!;
  assert.equal(job.id, '7');
  assert.equal(job.employerId, '907');
  assert.equal(job.company, 'Company 7');
  assert.deepEqual(job.locations, ['Gurgaon']);
  assert.deepEqual([job.expMin, job.expMax], [2, 5]);
  assert.ok(job.skills.includes('Node.js'));

  const nested = parseJob({ job: { job_id: '8', title: 'Full Stack Engineer', experience: '3 - 6 yrs', location: 'Noida, Remote' }, employer_id: 55 })!;
  assert.deepEqual([nested.id, nested.employerId, nested.expMin, nested.expMax], ['8', '55', 3, 6]);
  assert.deepEqual(nested.locations, ['Noida', 'Remote']);
  assert.equal(parseJob({ id: 9 }), undefined, 'a job needs a title');
});

test('merges the employer page and builds a posting with experience and skills', () => {
  const job = parseJob(listItem(7, 'SDE 2'))!;
  const merged = mergeDetails({ ...job, description: undefined }, { employer: { company_name: 'Acme', jobs: [{ id: 7, title: 'SDE 2', description: '<p>Build payment services</p>' }] } });
  assert.equal(merged.description, '<p>Build payment services</p>');
  const fetched = toFetched(merged);
  assert.ok(fetched.html?.includes('Experience: 2-5 years'));
  assert.ok(fetched.html?.includes('Skills: Node.js'));
  assert.equal(fetched.location, 'Gurgaon');
});

test('search pages through each location, reads details of new jobs and stores them', async () => {
  const paths = await tempPaths();
  await initHome(paths);
  const db = openDb(paths.db);
  const { t, calls } = fakeTransport((method, path, q) => {
    if (path === API.navbarCount) return reply(200, { count: 3 });
    if (path === API.matching) return reply(200, { objects: q?.location === 'Gurgaon' ? [listItem(1, 'SDE 2 Node.js'), listItem(2, 'Full Stack Developer')] : [listItem(2, 'Full Stack Developer')] });
    if (path.startsWith('/api/v1/employer_misc/')) return reply(200, { employer: { jobs: [{ id: 1, description: 'Node.js and React work' }, { id: 2, description: 'TypeScript services' }] } });
    return reply(404, {});
  });
  const r = await instahyreSearch(db, config, t, { pause: noPause, now: Date.parse('2026-12-18T09:00:00Z') });
  assert.equal(r.found, 2);
  assert.equal(r.added, 2);
  assert.equal(calls.filter((c) => c.path === API.matching).length, 2, 'one page per location, since each page was short');
  assert.equal(calls.filter((c) => c.path.startsWith('/api/v1/employer_misc/')).length, 2);
  const rows = db.prepare("SELECT source_id, company_name, experience_min FROM jobs WHERE source = 'instahyre' ORDER BY source_id").all();
  assert.deepEqual(rows.map((x) => ({ ...x })), [
    { source_id: '1', company_name: 'Company 1', experience_min: 2 },
    { source_id: '2', company_name: 'Company 2', experience_min: 2 },
  ]);

  // A second run only touches what it already knows.
  const again = await instahyreSearch(db, config, t, { pause: noPause });
  assert.deepEqual([again.added, again.updated], [0, 2]);
  db.close();
});

test('search stops on an unreadable list instead of storing nothing quietly', async () => {
  const paths = await tempPaths();
  await initHome(paths);
  const db = openDb(paths.db);
  const { t } = fakeTransport((_m, path) => (path === API.navbarCount ? reply(200, {}) : reply(200, { surprise: { shape: 'x'.repeat(300) } })));
  await assert.rejects(instahyreSearch(db, config, t, { pause: noPause }), /could not read/);
  db.close();
});

async function seeded() {
  const paths = await tempPaths();
  await initHome(paths);
  const db = openDb(paths.db);
  const { t } = fakeTransport((_m, path, q) => {
    if (path === API.navbarCount) return reply(200, {});
    if (path === API.matching)
      return reply(200, {
        objects:
          q?.location === 'Gurgaon'
            ? [
                listItem(1, 'Full Stack Developer', { description: 'Node.js, TypeScript, React, PostgreSQL and AWS.' }),
                listItem(2, 'Full Stack Developer', { description: 'Node.js and React.' }),
                listItem(3, 'Full Stack Developer', { work_ex_min: 8, work_ex_max: 12, description: 'Node.js, TypeScript, React.' }),
                listItem(4, 'Full Stack Developer', { description: 'Node.js, React, TypeScript.' }),
                listItem(5, 'Android Developer', { keywords: ['Kotlin', 'Android'], description: 'Kotlin apps.' }),
              ]
            : [],
      });
    return reply(404, {});
  });
  await instahyreSearch(db, config, t, { pause: noPause });
  return { db };
}

test('only strong, in-reach, unapplied jobs are candidates, best first', async () => {
  const { db } = await seeded();
  const ids = applyCandidates(db, config, profile).map((c) => c.job.source_id);
  assert.ok(!ids.includes('3'), 'eight years minimum is out of reach');
  assert.ok(!ids.includes('5'), 'a weak match is left alone');
  assert.ok(ids.length >= 2);
  db.close();
});

test('without --yes nothing is sent; with it, applies up to the daily limit and records each', async () => {
  const { db } = await seeded();
  const dry = await instahyreApply(db, config, profile, undefined, { apply: false });
  assert.equal(dry.picks.length, 2, 'capped at the daily limit');
  assert.ok(dry.picks.every((p) => p.outcome === 'would apply'));

  const { t, calls } = fakeTransport((method, path) => (method === 'POST' && path === API.apply ? reply(200, { success: true }) : reply(404, {})));
  const now = Date.now();
  const live = await instahyreApply(db, config, profile, t, { apply: true, pause: noPause, now });
  assert.equal(live.picks.filter((p) => p.outcome === 'applied').length, 2);
  assert.deepEqual(calls[0]!.body, { job_id: Number(live.picks[0]!.sourceId), is_interested: true, is_activity_page_job: false });
  assert.equal(appliedToday(db, now), 2);
  const apps = db.prepare("SELECT stage, channel FROM applications").all().map((x) => ({ ...x }));
  assert.deepEqual(apps, [
    { stage: 'applied', channel: 'instahyre' },
    { stage: 'applied', channel: 'instahyre' },
  ]);

  // The limit is spent for today.
  const after = await instahyreApply(db, config, profile, t, { apply: true, pause: noPause, now });
  assert.equal(after.picks.length, 0);
  db.close();
});

test('two refusals in a row stop the run', async () => {
  const { db } = await seeded();
  const { t, calls } = fakeTransport(() => reply(400, { error: 'nope' }));
  const r = await instahyreApply(db, ConfigSchema.parse({ ...config, instahyre: { ...config.instahyre, dailyLimit: 10 } }), profile, t, { apply: true, pause: noPause });
  assert.equal(calls.length, 2);
  assert.ok(r.picks.every((p) => p.outcome === 'failed'));
  // A refused job is not retried on the next run.
  assert.ok(applyCandidates(db, config, profile).every((c) => !r.picks.some((p) => p.jobId === c.job.id)));
  db.close();
});

test('shapeOf keeps keys and types, never values', () => {
  assert.deepEqual(shapeOf({ objects: [{ id: 1, title: 'secret title', employer: { name: 'x' } }], meta: null }), {
    objects: [{ id: 'number', title: 'string', employer: { name: 'string' } }],
    meta: 'null',
  });
});

test('the daily run includes the Instahyre apply step', async () => {
  const paths = await tempPaths();
  const unix = dailyScript(paths, 'linux', ['/usr/bin/offerstar']);
  assert.ok(unix.text.includes("'/usr/bin/offerstar' instahyre apply --scheduled"));
  // Then the day's jobs are scored and sent to the dashboard, if this laptop is signed in.
  assert.ok(unix.text.indexOf('plan --limit 10') < unix.text.indexOf('board sync --scheduled'));
  assert.ok(unix.text.includes("'/usr/bin/offerstar' board sync --scheduled"));
});

test('the browser transport sends the CSRF header and parses JSON', async (t) => {
  // Uses a local Chromium when one is installed; skipped otherwise.
  let chromium: unknown;
  try {
    ({ chromium } = (await import('playwright' as string)) as { chromium: unknown });
  } catch {
    return t.skip('playwright is not installed here');
  }
  const { createServer } = await import('node:http');
  const seen: Record<string, string | undefined>[] = [];
  const server = createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'csrftoken=tok123; Path=/' });
      return res.end('<html><body>ok</body></html>');
    }
    seen.push({ url: req.url, csrf: req.headers['x-csrftoken'] as string | undefined, method: req.method });
    if (req.url?.startsWith('/expired')) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end('{"detail":"no"}');
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const site = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const paths = await tempPaths();
  const { openSession, SessionError } = await import('../src/instahyre/addon.ts');
  const session = await openSession(paths, ConfigSchema.parse({ version: 1, instahyre: { browser: 'chromium' } }), { chromium: chromium as never, site, headless: true });
  try {
    const got = await session.get('/api/x', { limit: 30, location: 'Gurgaon' });
    assert.deepEqual(got.body, { ok: true });
    const posted = await session.post('/api/apply', { job_id: 1 });
    assert.equal(posted.status, 200);
    assert.deepEqual(seen.slice(0, 2), [
      { url: '/api/x?limit=30&location=Gurgaon', csrf: 'tok123', method: 'GET' },
      { url: '/api/apply', csrf: 'tok123', method: 'POST' },
    ]);
    await assert.rejects(session.get('/expired'), (e) => e instanceof SessionError);
  } finally {
    await session.close();
    server.close();
  }
});

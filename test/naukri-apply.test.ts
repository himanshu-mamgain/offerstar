import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConfigSchema } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { initHome } from '../src/home.ts';
import type { BridgeRunner } from '../src/naukri/addon.ts';
import { naukriApply, naukriAppliedToday, naukriCandidates, naukriSearch } from '../src/naukri/naukri.ts';
import { EvidenceBlockSchema, type Profile } from '../src/profile.ts';
import { dailyScript } from '../src/schedule.ts';
import { tempPaths } from './helpers.ts';

const config = ConfigSchema.parse({
  version: 1,
  role: 'Full Stack Developer',
  locations: ['Gurgaon'],
  experienceYears: 3,
  naukri: { enabled: true, minScore: 60, dailyLimit: 3 },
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

const job = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
  jobId: id,
  title,
  company: `Company ${id}`,
  location: 'Gurgaon',
  experience: '2-5 Yrs',
  posted: '1 Day Ago',
  url: `https://www.naukri.com/job-listings-${id}`,
  description: 'Node.js, TypeScript, React, PostgreSQL and AWS services.',
  tags: ['Node.js', 'TypeScript', 'React', 'PostgreSQL', 'AWS'],
  ...extra,
});

async function seeded() {
  const paths = await tempPaths();
  await initHome(paths);
  const db = openDb(paths.db);
  const search: BridgeRunner = async () => ({
    jobs: [
      job('1', 'Full Stack Developer'),
      job('2', 'Full Stack Developer'),
      job('3', 'Full Stack Developer'),
      job('4', 'Full Stack Developer'),
      job('5', 'Full Stack Developer', { experience: '8-12 Yrs' }),
      job('6', 'Android Developer', { description: 'Kotlin apps.', tags: ['Kotlin', 'Android'] }),
    ],
  });
  await naukriSearch(db, config, search);
  return db;
}

test('only strong, in-reach, unapplied Naukri jobs are candidates', async () => {
  const db = await seeded();
  const ids = naukriCandidates(db, config, profile).map((c) => c.job.source_id);
  assert.ok(!ids.includes('5'), 'eight years minimum is out of reach');
  assert.ok(!ids.includes('6'), 'a weak match is left alone');
  assert.ok(ids.length >= 3);
  db.close();
});

test('applies in one bridge call, records each outcome, and leaves questionnaires and company sites alone', async () => {
  const db = await seeded();
  const dry = await naukriApply(db, config, profile, undefined, { apply: false });
  assert.equal(dry.picks.length, 3, 'capped at the daily limit');

  const calls: [string, unknown][] = [];
  const run: BridgeRunner = async (command, payload) => {
    calls.push([command, payload]);
    const jobs = (payload as { jobs: { jobId: string }[] }).jobs;
    const outcomes = ['applied', 'questionnaire', 'external'];
    return { results: jobs.map((j, i) => ({ jobId: j.jobId, outcome: outcomes[i] })) };
  };
  const now = Date.now();
  const r = await naukriApply(db, config, profile, run, { apply: true, now });
  assert.equal(calls.length, 1, 'one sign-in for the whole run');
  const sent = (calls[0]![1] as { jobs: { tags: string[] }[] }).jobs;
  assert.ok(sent[0]!.tags.includes('node.js'), 'the stored skills go along as tags');
  assert.deepEqual(r.picks.map((p) => p.outcome), ['applied', 'questionnaire', 'external']);
  assert.equal(naukriAppliedToday(db, now), 1);
  assert.equal(r.remainingToday, 2);
  const apps = db.prepare('SELECT stage, channel FROM applications').all().map((x) => ({ ...x }));
  assert.deepEqual(apps, [{ stage: 'applied', channel: 'naukri' }]);

  // Neither the applied job nor the two left for the user are offered again.
  const again = naukriCandidates(db, config, profile).map((c) => c.job.id);
  for (const p of r.picks) assert.ok(!again.includes(p.jobId));
  db.close();
});

test('the daily run applies on Naukri before Instahyre', async () => {
  const paths = await tempPaths();
  const text = dailyScript(paths, 'linux', ['/usr/bin/offerstar']).text;
  assert.ok(text.indexOf('naukri apply --scheduled') < text.indexOf('instahyre apply --scheduled'));
});

import type { DatabaseSync } from 'node:sqlite';
import type { Config } from '../config.ts';
import type { FetchedJob } from '../jobs/sources.ts';
import { profileSkills, scoreJob, type JobRow } from '../jobs/score.ts';
import { storeJobs, type StoreResult } from '../jobs/store.ts';
import type { Profile } from '../profile.ts';
import { recordOutcome } from '../track/tracker.ts';
import { SITE, type Transport } from './addon.ts';

// The requests the Instahyre site itself makes, as captured from the browser.
export const API = {
  navbarCount: '/api/v1/candidate_opportunities/candidate_matching/fetch_navbar_count',
  matching: '/api/v1/candidate_opportunities/candidate_matching',
  employer: (employerId: string) => `/api/v1/employer_misc/employer_profile/anon_employer/${encodeURIComponent(employerId)}`,
  apply: '/api/v1/candidate_opportunities/candidate_matching/apply',
};
const PAGE_SIZE = 30;

// Instahyre does not document its responses, so every field is read from a
// list of likely names. `offerstar instahyre probe` prints the shapes it
// actually gets, so a renamed field is a one-line fix here.
type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function at(o: unknown, path: string): unknown {
  let cur: unknown = o;
  for (const key of path.split('.')) {
    if (!isObj(cur)) return undefined;
    cur = cur[key];
  }
  return cur;
}

function first(o: unknown, ...paths: string[]): unknown {
  for (const p of paths) {
    const v = at(o, p);
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v.trim() || undefined : typeof v === 'number' ? String(v) : undefined);

// Strings, or objects carrying a name, as a list of names.
function names(v: unknown): string[] {
  const list = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/\s*,\s*/) : [];
  return list.map((x) => (typeof x === 'string' ? x.trim() : str(first(x, 'name', 'title', 'keyword', 'value')) ?? '')).filter(Boolean);
}

// The array of jobs in a list response, whatever it is called.
export function listItems(body: unknown): Obj[] {
  if (Array.isArray(body)) return body.filter(isObj);
  for (const key of ['objects', 'results', 'jobs', 'data', 'opportunities', 'items']) {
    const v = at(body, key);
    if (Array.isArray(v)) return v.filter(isObj);
    if (isObj(v)) {
      const inner = listItems(v);
      if (inner.length) return inner;
    }
  }
  return [];
}

export interface InstahyreJob {
  id: string;
  employerId?: string;
  title: string;
  company?: string;
  locations: string[];
  expMin?: number;
  expMax?: number;
  skills: string[];
  description?: string;
  url: string;
  postedAt?: string;
}

const num = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : undefined);

function isoDate(v: unknown): string | undefined {
  const s = str(v);
  if (!s) return undefined;
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}

// One job from a list item; the job may be the item itself or nested in it.
export function parseJob(item: Obj): InstahyreJob | undefined {
  const job = isObj(item.job) ? { ...item, ...item.job } : item;
  const id = str(first(job, 'id', 'job_id', 'jobId'));
  const title = str(first(job, 'candidate_title', 'title', 'designation', 'job_title', 'role'));
  if (!id || !title) return undefined;
  const exp = str(first(job, 'experience', 'work_experience', 'exp'));
  const expRange = exp?.match(/(\d+(?:\.\d+)?)\s*(?:-|to)\s*(\d+(?:\.\d+)?)/);
  return {
    id,
    employerId: str(first(job, 'employer.id', 'employer_id', 'employerId', 'company.id', 'company_id')),
    title,
    company: str(first(job, 'employer.company_name', 'employer.name', 'company_name', 'company.name', 'employer_name')),
    locations: names(first(job, 'locations', 'location', 'job_locations', 'city')),
    expMin: num(first(job, 'work_ex_min', 'min_experience', 'experience_min', 'min_exp', 'exp_min')) ?? (expRange ? Number(expRange[1]) : undefined),
    expMax: num(first(job, 'work_ex_max', 'max_experience', 'experience_max', 'max_exp', 'exp_max')) ?? (expRange ? Number(expRange[2]) : undefined),
    skills: names(first(job, 'keywords', 'skills', 'skill_set', 'tags', 'job_skills')),
    description: str(first(job, 'description', 'job_description', 'desc', 'about_job', 'details')),
    url: str(first(job, 'public_url', 'job_url', 'url')) ?? `${SITE}/candidate/opportunities/?matching=true&job_id=${id}`,
    postedAt: isoDate(first(job, 'created', 'created_at', 'posted_on', 'posted_at', 'published_at', 'updated')),
  };
}

// Fills in what the employer page adds: the full description and skills.
export function mergeDetails(job: InstahyreJob, body: unknown): InstahyreJob {
  const jobs = [...listItems(body), ...listItems(at(body, 'employer')), ...[at(body, 'job')].filter(isObj)];
  const match = jobs.map((j) => parseJob(j)).find((j) => j?.id === job.id);
  const about = str(first(body, 'employer.profile', 'employer.about', 'about', 'company_profile', 'description'));
  return {
    ...job,
    company: job.company ?? str(first(body, 'employer.company_name', 'company_name', 'name')),
    description: match?.description ?? job.description ?? about,
    skills: job.skills.length ? job.skills : (match?.skills ?? []),
    locations: job.locations.length ? job.locations : (match?.locations ?? []),
    expMin: job.expMin ?? match?.expMin,
    expMax: job.expMax ?? match?.expMax,
  };
}

export function toFetched(job: InstahyreJob): FetchedJob {
  const lines = [
    job.description ?? '',
    job.expMin !== undefined ? `Experience: ${job.expMin}${job.expMax !== undefined ? `-${job.expMax}` : '+'} years` : '',
    job.skills.length ? `Skills: ${job.skills.join(', ')}` : '',
  ].filter(Boolean);
  return {
    sourceId: job.id,
    title: job.title,
    company: job.company,
    location: job.locations.join(', ') || undefined,
    url: job.url,
    postedAt: job.postedAt,
    // The description may be HTML; the posting guard cleans either.
    ...(/<\w+[^>]*>/.test(job.description ?? '') ? { html: lines.join('\n<br>') } : { text: lines.join('\n') }),
  };
}

export interface RunOptions {
  pause?: () => Promise<void>;
  now?: number;
  log?: (line: string) => void;
}

const defaultPause = () => new Promise<void>((resolve) => setTimeout(resolve, 2000 + Math.random() * 3000));
const applyPause = () => new Promise<void>((resolve) => setTimeout(resolve, 30_000 + Math.random() * 60_000));

export function instahyreLocations(config: Config): string[] {
  const list = config.instahyre.locations.length ? config.instahyre.locations : config.locations;
  return list.length ? list.slice(0, 5) : [''];
}

// Fails fast when the sign-in has lapsed, before any search.
export async function checkSession(t: Transport): Promise<void> {
  const r = await t.get(API.navbarCount);
  if (r.status !== 200) throw new Error(`Instahyre answered ${r.status} to the sign-in check`);
}

// Pulls your matching jobs for each location, reads the details of new ones,
// and stores them through the posting guard.
export async function instahyreSearch(db: DatabaseSync, config: Config, t: Transport, opts: RunOptions = {}): Promise<StoreResult & { found: number; skipped: number }> {
  const pause = opts.pause ?? defaultPause;
  const now = opts.now ?? Date.now();
  await checkSession(t);

  const found = new Map<string, InstahyreJob>();
  for (const location of instahyreLocations(config)) {
    for (let page = 0; page < config.instahyre.pagesPerLocation; page++) {
      await pause();
      const r = await t.get(API.matching, {
        companies: '',
        company_size: '',
        industry_type: '',
        interest_facet: 0,
        job_categories: '',
        job_functions: '',
        job_type: '',
        limit: PAGE_SIZE,
        location,
        offset: page * PAGE_SIZE,
      });
      if (r.status !== 200) throw new Error(`Instahyre answered ${r.status} to the job list`);
      const items = listItems(r.body);
      if (page === 0 && items.length === 0 && r.body !== undefined && JSON.stringify(r.body).length > 200) {
        throw new Error('Instahyre sent a job list Offerstar could not read; run offerstar instahyre probe and update src/instahyre/instahyre.ts');
      }
      for (const item of items) {
        const job = parseJob(item);
        if (job && !found.has(job.id)) found.set(job.id, job);
      }
      if (items.length < PAGE_SIZE) break;
    }
  }

  const known = db.prepare("SELECT id FROM jobs WHERE source = 'instahyre' AND source_id = ?");
  const touch = db.prepare("UPDATE jobs SET last_seen_at = ?, status = 'open' WHERE id = ?");
  const seenAt = new Date(now).toISOString();
  const fresh: InstahyreJob[] = [];
  let updated = 0;
  for (const job of found.values()) {
    const row = known.get(job.id) as { id: number } | undefined;
    if (row) {
      touch.run(seenAt, row.id);
      updated++;
    } else fresh.push(job);
  }

  const reading = fresh.slice(0, config.instahyre.maxDetailsPerRun);
  const jobs: FetchedJob[] = [];
  for (const job of reading) {
    let full = job;
    if (job.employerId) {
      await pause();
      const r = await t.get(API.employer(job.employerId), { jobId: job.id });
      if (r.status === 200) full = mergeDetails(job, r.body);
      else opts.log?.(`details for job ${job.id} failed (${r.status}); keeping the list summary`);
    }
    jobs.push(toFetched(full));
  }
  const stored = storeJobs(db, { companyId: null, companyName: 'Instahyre', source: 'instahyre' }, jobs, { now: seenAt });
  return { ...stored, updated: stored.updated + updated, found: found.size, skipped: fresh.length - reading.length };
}

export interface ApplyPick {
  jobId: number;
  sourceId: string;
  title: string;
  company: string;
  score: number;
  outcome: 'would apply' | 'applied' | 'failed';
  detail?: string;
}

// Start of today on this laptop's clock, as an ISO timestamp.
function startOfDay(now: number): string {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

export function appliedToday(db: DatabaseSync, now = Date.now()): number {
  return (db.prepare("SELECT count(*) AS n FROM events WHERE kind = 'instahyre_apply' AND at >= ?").get(startOfDay(now)) as { n: number }).n;
}

// Instahyre jobs worth marking Interested: open, never applied to, clean
// through the posting guard, no deal-breaker, within reach on experience,
// and at or above the score cutoff. Best first.
export function applyCandidates(db: DatabaseSync, config: Config, profile: Profile, now = Date.now()) {
  const skills = profileSkills(profile);
  const rows = db
    .prepare(
      `SELECT j.* FROM jobs j WHERE j.source = 'instahyre' AND j.status = 'open'
         AND NOT EXISTS (SELECT 1 FROM applications a WHERE a.job_id = j.id)
         AND NOT EXISTS (SELECT 1 FROM events e WHERE e.job_id = j.id AND e.kind = 'instahyre_apply_failed')`,
    )
    .all() as unknown as (JobRow & { source_id: string })[];
  return rows
    .map((job) => ({ job, score: scoreJob(job, config, skills, now) }))
    .filter(({ job, score }) => {
      if (score.parts.dealBreaker || score.total < config.instahyre.minScore) return false;
      if (job.guard_flags && job.guard_flags !== '[]') return false;
      return job.experience_min === null || job.experience_min <= config.instahyre.maxExperienceMin;
    })
    .sort((a, b) => b.score.total - a.score.total);
}

// Marks the best matches Interested on Instahyre, up to the daily limit.
// Without `apply` it only lists what it would do.
export async function instahyreApply(
  db: DatabaseSync,
  config: Config,
  profile: Profile,
  t: Transport | undefined,
  { apply = false, ...opts }: RunOptions & { apply?: boolean } = {},
): Promise<{ picks: ApplyPick[]; remainingToday: number }> {
  const now = opts.now ?? Date.now();
  const pause = opts.pause ?? applyPause;
  const remaining = Math.max(0, config.instahyre.dailyLimit - appliedToday(db, now));
  const chosen = applyCandidates(db, config, profile, now).slice(0, remaining);
  const picks: ApplyPick[] = [];
  if (!apply || chosen.length === 0) {
    return { picks: chosen.map(({ job, score }) => ({ jobId: job.id, sourceId: job.source_id, title: job.title, company: job.company_name, score: score.total, outcome: 'would apply' })), remainingToday: remaining };
  }
  if (!t) throw new Error('applying needs a browser session');

  const event = db.prepare('INSERT INTO events (kind, job_id, data) VALUES (?, ?, ?)');
  let failuresInARow = 0;
  for (const [i, { job, score }] of chosen.entries()) {
    if (i > 0) await pause();
    const pick: ApplyPick = { jobId: job.id, sourceId: job.source_id, title: job.title, company: job.company_name, score: score.total, outcome: 'applied' };
    const jobId = Number(job.source_id);
    const r = await t.post(API.apply, { job_id: Number.isNaN(jobId) ? job.source_id : jobId, is_interested: true, is_activity_page_job: false });
    if (r.status >= 200 && r.status < 300) {
      recordOutcome(db, job.id, { stage: 'applied' });
      event.run('instahyre_apply', job.id, JSON.stringify({ score: score.total, matched: score.matched, gaps: score.gaps }));
      failuresInARow = 0;
    } else {
      pick.outcome = 'failed';
      pick.detail = `Instahyre answered ${r.status}: ${r.text.slice(0, 200)}`;
      event.run('instahyre_apply_failed', job.id, JSON.stringify({ status: r.status }));
      failuresInARow++;
    }
    picks.push(pick);
    opts.log?.(`${pick.outcome === 'applied' ? 'Applied' : 'Failed'}: [${pick.score}] ${pick.title}, ${pick.company}${pick.detail ? ` (${pick.detail})` : ''}`);
    // Two refusals in a row means something changed on Instahyre's side; stop and let you look.
    if (failuresInARow >= 2) break;
  }
  return { picks, remainingToday: remaining - picks.filter((p) => p.outcome === 'applied').length };
}

// The keys and value types of a response, without the values themselves, so
// a changed response can be mapped without printing anyone's data.
export function shapeOf(v: unknown, depth = 0): unknown {
  if (Array.isArray(v)) return v.length ? [shapeOf(v[0], depth + 1)] : [];
  if (isObj(v)) {
    if (depth > 4) return '{…}';
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shapeOf(x, depth + 1)]));
  }
  return v === null ? 'null' : typeof v;
}

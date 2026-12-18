// Syncs with the dashboard as the signed-in user, in both directions:
//  - up: the jobs found here go to the shared list every member sees; this user's
//    score, gaps, stage and checked tailored resumes go to their own private rows.
//  - down: jobs other members found are added to the local database, so this
//    user's own Offerstar can score them and tailor a resume.
import { readFile } from 'node:fs/promises';
import { openDb } from '../db.ts';
import { storeJobs } from '../jobs/store.ts';
import type { Paths } from '../paths.ts';
import { loadSession } from './auth.ts';
import { boardRows, KEEP_DAYS, type Match } from './rows.ts';

const BUCKET = 'offerstar-resumes';
const PAGE = 1000;
const BATCH = 500;

interface RemoteJob {
  source: string;
  source_id: string;
  company: string;
  title: string;
  location: string | null;
  url: string | null;
  description: string | null;
  status: string;
  last_seen_at: string;
}

export interface SyncResult {
  jobs: number;
  resumes: number;
  /** jobs other members found that were new to this laptop */
  pulled: number;
}

export async function syncBoard(paths: Paths, now = Date.now()): Promise<SyncResult> {
  const session = await loadSession(paths);
  const db = openDb(paths.db);
  const found = boardRows(db, session.userId, now);

  async function call(path: string, init: RequestInit & { headers?: Record<string, string> } = {}): Promise<Response> {
    const res = await fetch(`${session.url}${path}`, {
      ...init,
      headers: { apikey: session.key, authorization: `Bearer ${session.accessToken}`, ...init.headers },
    });
    if (res.ok) return res;
    const detail = await res.text();
    const hint = /row-level security/i.test(detail) ? ' Ask the dashboard owner to add you as a member.' : '';
    throw new Error(`dashboard request failed (${res.status}): ${detail}${hint}`);
  }
  const json = (body: unknown, method = 'POST') => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const upsert = (table: string, conflict: string, rows: unknown[]) =>
    call(`/rest/v1/${table}?on_conflict=${conflict}`, {
      ...json(rows),
      headers: { 'content-type': 'application/json', prefer: 'resolution=merge-duplicates,return=minimal' },
    });

  try {
    // Up: resumes first, so a match never points at a file that failed to upload.
    let resumes = 0;
    const matches: Match[] = [];
    for (const { resumeFile, match } of found) {
      if (!match) continue;
      const pdf = resumeFile ? await readFile(resumeFile).catch(() => undefined) : undefined;
      if (pdf) {
        await call(`/storage/v1/object/${BUCKET}/${match.resume_path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/pdf', 'x-upsert': 'true' },
          body: new Uint8Array(pdf),
        });
        resumes++;
      }
      matches.push(pdf ? match : { ...match, resume_path: null });
    }
    const jobs = found.map((f) => f.job);
    for (let i = 0; i < jobs.length; i += BATCH) await upsert('offerstar_jobs', 'source,source_id', jobs.slice(i, i + BATCH));
    for (let i = 0; i < matches.length; i += BATCH) await upsert('offerstar_matches', 'user_id,source,source_id', matches.slice(i, i + BATCH));

    // Down: the shared jobs seen in the last 30 days.
    const since = new Date(now - KEEP_DAYS * 86_400_000).toISOString();
    const remote: RemoteJob[] = [];
    for (let offset = 0; ; offset += PAGE) {
      const res = await call(
        `/rest/v1/offerstar_jobs?select=source,source_id,company,title,location,url,description,status,last_seen_at` +
          `&last_seen_at=gte.${encodeURIComponent(since)}&order=source.asc,source_id.asc&limit=${PAGE}&offset=${offset}`,
      );
      const page = (await res.json()) as RemoteJob[];
      remote.push(...page);
      if (page.length < PAGE) break;
    }
    const pulled = pullShared(db, remote, new Date(now).toISOString());

    // Remove resumes whose job was cleaned up or redrafted.
    const used = new Set<string>();
    for (let offset = 0; ; offset += PAGE) {
      const res = await call(
        `/rest/v1/offerstar_matches?select=resume_path&user_id=eq.${session.userId}&resume_path=not.is.null&order=source.asc,source_id.asc&limit=${PAGE}&offset=${offset}`,
      );
      const page = (await res.json()) as { resume_path: string }[];
      for (const r of page) used.add(r.resume_path);
      if (page.length < PAGE) break;
    }
    const unused: string[] = [];
    for (let offset = 0; ; offset += PAGE) {
      const res = await call(`/storage/v1/object/list/${BUCKET}`, json({ prefix: session.userId, limit: PAGE, offset }));
      const page = (await res.json()) as { name: string }[];
      unused.push(...page.map((f) => `${session.userId}/${f.name}`).filter((p) => !used.has(p)));
      if (page.length < PAGE) break;
    }
    if (unused.length) await call(`/storage/v1/object/${BUCKET}`, json({ prefixes: unused }, 'DELETE'));

    return { jobs: jobs.length, resumes, pulled };
  } finally {
    db.close();
  }
}

// Adds open shared jobs this laptop hasn't seen, through the same posting guard as
// a scan, and closes local jobs another member has since seen closed.
function pullShared(db: ReturnType<typeof openDb>, remote: RemoteJob[], now: string): number {
  const local = db.prepare('SELECT id, last_seen_at, status FROM jobs WHERE source = ? AND source_id = ?');
  const close = db.prepare("UPDATE jobs SET status = 'closed' WHERE id = ?");
  const fresh = new Map<string, RemoteJob[]>();
  for (const job of remote) {
    const known = local.get(job.source, job.source_id) as { id: number; last_seen_at: string; status: string } | undefined;
    if (known) {
      if (job.status === 'closed' && known.status === 'open' && job.last_seen_at > known.last_seen_at) close.run(known.id);
      continue;
    }
    if (job.status !== 'open') continue;
    fresh.set(job.source, [...(fresh.get(job.source) ?? []), job]);
  }
  let added = 0;
  for (const [source, list] of fresh) {
    const result = storeJobs(
      db,
      { companyId: null, companyName: list[0]!.company, source },
      list.map((j) => ({
        sourceId: j.source_id,
        title: j.title,
        company: j.company,
        location: j.location ?? undefined,
        // Only web links, as on the way up.
        url: /^https?:\/\//i.test(j.url ?? '') ? j.url! : undefined,
        text: j.description ?? undefined,
      })),
      { now },
    );
    added += result.added;
  }
  return added;
}

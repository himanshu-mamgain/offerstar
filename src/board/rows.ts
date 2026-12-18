// Shapes the local jobs for the dashboard. The posting is shared with every board
// member; the score, gaps, resume and stage are the user's own and stay private.
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

export const KEEP_DAYS = 30;
// Enough for any real posting; keeps one row well under the API's limits.
const MAX_DESCRIPTION = 20_000;

const QUERY = `
  SELECT j.source, j.source_id, j.company_name AS company, j.title, j.location, j.url, j.description,
         j.status, j.first_seen_at, j.last_seen_at, a.stage, a.folder, a.check_ok,
         s.total AS score, s.gaps, s.parts
  FROM jobs j
  LEFT JOIN applications a ON a.job_id = j.id
  LEFT JOIN scores s ON s.id =
    (SELECT id FROM scores WHERE job_id = j.id ORDER BY scored_at DESC, id DESC LIMIT 1)
  WHERE j.last_seen_at >= ? OR (a.stage IS NOT NULL AND a.stage <> 'drafted')`;

interface Stored {
  source: string;
  source_id: string;
  company: string;
  title: string;
  location: string | null;
  url: string | null;
  description: string | null;
  status: string;
  first_seen_at: string;
  last_seen_at: string;
  stage: string | null;
  folder: string | null;
  check_ok: number | null;
  score: number | null;
  gaps: string | null;
  parts: string | null;
}

export interface SharedJob {
  source: string;
  source_id: string;
  company: string;
  title: string;
  location: string | null;
  url: string | null;
  description: string | null;
  status: string;
  first_seen_at: string;
  last_seen_at: string;
}

export interface Match {
  user_id: string;
  source: string;
  source_id: string;
  score: number | null;
  gaps: string[];
  matched: string[];
  resume_path: string | null;
  stage: string | null;
}

export function boardRows(db: DatabaseSync, userId: string, now = Date.now()) {
  const since = new Date(now - KEEP_DAYS * 86_400_000).toISOString();
  const stored = db.prepare(QUERY).all(since) as unknown as Stored[];
  return stored.map((r) => {
    // Only resumes that passed `offerstar check` are uploaded.
    const resume = r.folder && r.check_ok ? join(r.folder, 'resume.pdf') : null;
    const name = createHash('sha256').update(`${r.source}:${r.source_id}`).digest('hex').slice(0, 24);
    const job: SharedJob = {
      source: r.source,
      source_id: r.source_id,
      company: r.company,
      title: r.title,
      location: r.location,
      // Posting URLs come from outside, so only web links are passed on.
      url: /^https?:\/\//i.test(r.url ?? '') ? r.url : null,
      description: r.description ? r.description.slice(0, MAX_DESCRIPTION) : null,
      status: r.status,
      first_seen_at: r.first_seen_at,
      last_seen_at: r.last_seen_at,
    };
    const match: Match | null =
      r.score === null && r.stage === null && !resume
        ? null
        : {
            user_id: userId,
            source: r.source,
            source_id: r.source_id,
            score: r.score === null ? null : Math.round(r.score),
            gaps: JSON.parse(r.gaps ?? '[]') as string[],
            matched: (JSON.parse(r.parts ?? '{}') as { matched?: string[] }).matched ?? [],
            resume_path: resume ? `${userId}/${name}.pdf` : null,
            stage: r.stage,
          };
    // resumeFile is a local path and is never sent.
    return { resumeFile: resume, job, match };
  });
}

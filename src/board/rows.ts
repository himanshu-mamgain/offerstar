// Shapes the local jobs for the dashboard.
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

export const KEEP_DAYS = 30;

const QUERY = `
  SELECT j.source, j.source_id, j.company_name AS company, j.title, j.location, j.url,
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

export function boardRows(db: DatabaseSync, userId: string, now = Date.now()) {
  const since = new Date(now - KEEP_DAYS * 86_400_000).toISOString();
  const stored = db.prepare(QUERY).all(since) as unknown as Stored[];
  return stored.map(({ folder, check_ok, parts, ...r }) => {
    // Only resumes that passed `offerstar check` are uploaded.
    const resume = folder && check_ok ? join(folder, 'resume.pdf') : null;
    const name = createHash('sha256').update(`${r.source}:${r.source_id}`).digest('hex').slice(0, 24);
    return {
      // resumeFile is a local path and is never sent.
      resumeFile: resume,
      row: {
        ...r,
        user_id: userId,
        // Posting URLs come from outside, so only web links are passed on.
        url: /^https?:\/\//i.test(r.url ?? '') ? r.url : null,
        score: r.score === null ? null : Math.round(r.score),
        gaps: JSON.parse(r.gaps ?? '[]') as string[],
        matched: (JSON.parse(parts ?? '{}') as { matched?: string[] }).matched ?? [],
        resume_path: resume ? `${userId}/${name}.pdf` : null,
      },
    };
  });
}

// Jobs found elsewhere (for example by a scheduled Claude web search) arrive
// as JSON files in an inbox folder. Each one goes through the same posting
// guard and dedupe as a scan, so text in a posting is only ever data.
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { storeJobs, type StoreResult } from './store.ts';

const web = z.string().url().refine((u) => /^https?:\/\//i.test(u), 'a web link');

export const InboxJobSchema = z.object({
  title: z.string().trim().min(1).max(200),
  company: z.string().trim().min(1).max(200),
  location: z.string().trim().max(200).optional(),
  url: web.optional(),
  description: z.string().max(40_000).optional(),
  postedAt: z.string().datetime({ offset: true }).optional(),
});
export const InboxFileSchema = z.object({ jobs: z.array(InboxJobSchema).max(200) });
export type InboxJob = z.infer<typeof InboxJobSchema>;

// Stable per posting: the link when there is one, else company and title.
export function inboxId(job: InboxJob): string {
  return createHash('sha256').update(job.url ?? `${job.company}\n${job.title}`.toLowerCase()).digest('hex').slice(0, 16);
}

export function storeInbox(db: DatabaseSync, jobs: InboxJob[], now = new Date().toISOString()): StoreResult {
  return storeJobs(
    db,
    { companyId: null, companyName: 'Web search', source: 'web' },
    jobs.map((j) => ({
      sourceId: inboxId(j),
      title: j.title,
      company: j.company,
      location: j.location,
      url: j.url,
      postedAt: j.postedAt ?? now,
      text: j.description ?? `${j.title} at ${j.company}`,
    })),
    { now },
  );
}

/** Reads every .json file in a folder (or one file). Returns the files read and what was stored; a bad file is reported, not fatal. */
export async function importInbox(db: DatabaseSync, path: string): Promise<{ files: string[]; errors: string[]; result: StoreResult }> {
  const files = path.endsWith('.json') ? [path] : (await readdir(path).catch(() => [])).filter((f) => f.endsWith('.json')).sort().map((f) => join(path, f));
  const total: StoreResult = { added: 0, updated: 0, duplicates: 0, closed: 0, flagged: 0 };
  const read: string[] = [];
  const errors: string[] = [];
  for (const file of files) {
    try {
      const parsed = InboxFileSchema.parse(JSON.parse(await readFile(file, 'utf8')));
      const r = storeInbox(db, parsed.jobs);
      for (const k of Object.keys(total) as (keyof StoreResult)[]) total[k] += r[k];
      read.push(file);
    } catch (err) {
      errors.push(`${file}: ${(err as Error).message.slice(0, 300)}`);
    }
  }
  return { files: read, errors, result: total };
}

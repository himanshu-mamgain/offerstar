// Uploads jobs and tailored resumes to the dashboard as the signed-in user.
import { readFile } from 'node:fs/promises';
import { openDb } from '../db.ts';
import type { Paths } from '../paths.ts';
import { loadSession } from './auth.ts';
import { boardRows } from './rows.ts';

const BUCKET = 'offerstar-resumes';
const PAGE = 1000;

export async function syncBoard(paths: Paths): Promise<{ jobs: number; resumes: number }> {
  const session = await loadSession(paths);
  const db = openDb(paths.db);
  const found = boardRows(db, session.userId);
  db.close();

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

  let resumes = 0;
  const rows = [];
  for (const { resumeFile, row } of found) {
    const pdf = resumeFile ? await readFile(resumeFile).catch(() => undefined) : undefined;
    if (pdf) {
      await call(`/storage/v1/object/${BUCKET}/${row.resume_path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/pdf', 'x-upsert': 'true' },
        body: new Uint8Array(pdf),
      });
      resumes++;
    }
    rows.push(pdf ? row : { ...row, resume_path: null });
  }

  // An empty stage or resume is left out rather than sent as null, so a second
  // laptop (or the scheduled runner, which has no tailored resumes) never wipes
  // what another one uploaded. The API wants the same keys in every row of a
  // request, so rows go in groups by which of the two they carry.
  const groups = new Map<string, Record<string, unknown>[]>();
  for (const row of rows) {
    const { stage, resume_path, ...rest } = row as typeof row & { stage: string | null; resume_path: string | null };
    const out: Record<string, unknown> = { ...rest, ...(stage === null ? {} : { stage }), ...(resume_path === null ? {} : { resume_path }) };
    const key = `${stage !== null}${resume_path !== null}`;
    groups.set(key, [...(groups.get(key) ?? []), out]);
  }
  for (const group of groups.values()) for (let i = 0; i < group.length; i += 500) {
    const upsert = json(group.slice(i, i + 500));
    await call('/rest/v1/offerstar_jobs?on_conflict=user_id,source,source_id', {
      ...upsert,
      headers: { ...upsert.headers, prefer: 'resolution=merge-duplicates,return=minimal' },
    });
  }

  // Remove resumes whose job was cleaned up or redrafted.
  const used = new Set<string>();
  for (let offset = 0; ; offset += PAGE) {
    const res = await call(
      `/rest/v1/offerstar_jobs?select=resume_path&user_id=eq.${session.userId}&resume_path=not.is.null&order=source.asc,source_id.asc&limit=${PAGE}&offset=${offset}`,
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

  return { jobs: rows.length, resumes };
}

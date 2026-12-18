#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Readable } from 'node:stream';
import { Command } from 'commander';
import { z } from 'zod';
import pkg from '../package.json' with { type: 'json' };
import { CALLBACK_URL, login as boardLogin, logout as boardLogout } from './board/auth.ts';
import { syncBoard } from './board/sync.ts';
import { approveApplication, NeedsApproval, prepareApply, renderApplication, type ApprovalView } from './apply/application.ts';
import { DraftSchema } from './apply/draft.ts';
import { applicationStatus, insights, rateJob, recordOutcome, STAGES, type Stage } from './track/tracker.ts';
import { closedApplications, markNoReplies } from './track/track.ts';
import { addonDir, bridgeRunner, isInstalled, setupNaukri, writeEnv } from './naukri/addon.ts';
import { approveVariants, naukriApply, naukriSearch, recordSignal, refreshProfile, setVariants, syncHistory, variantInsights, VariantsSchema, type SignalKind, type Variants } from './naukri/naukri.ts';
import { linkedinAdd, linkedinSearch } from './linkedin/linkedin.ts';
import { addonDir as instahyreDir, isInstalled as instahyreInstalled, loginInteractive, openSession, PLAYWRIGHT_VERSION, SessionError, setupInstahyre, type Transport } from './instahyre/addon.ts';
import { API as INSTAHYRE_API, instahyreApply, instahyreSearch, listItems, shapeOf } from './instahyre/instahyre.ts';
import { installSchedule, removeSchedule } from './schedule.ts';
import { newKey, packToFile, unpackFile } from './runner.ts';
import { importInbox } from './jobs/inbox.ts';
import { approveProposals, describe, MIN_GROUP, numbersMarkdown, prepList, progress, propose, readLearned, saveProposals, startAngleTest, writeLearnings, type Proposal } from './learn/learn.ts';
import { loadConfig, updateConfig } from './config.ts';
import { openDb } from './db.ts';
import { formatDoctor, runDoctor } from './doctor.ts';
import { initHome } from './home.ts';
import { importGithub } from './importers/github.ts';
import { importNpm } from './importers/npm.ts';
import { importAppStore, importCocoapods, importCredly, importDocker, importMaven, importPypi } from './importers/registries.ts';
import { findBoard, listCompanies, saveCompany } from './jobs/companies.ts';
import { planShortlist, type JobRow } from './jobs/score.ts';
import { SOURCES } from './jobs/sources.ts';
import { storeJobs } from './jobs/store.ts';
import { resolvePaths } from './paths.ts';
import { EvidenceBlockSchema, loadProfile, removeBlock, writeBlock, type EvidenceBlockInput } from './profile.ts';
import { parse as parseYaml } from 'yaml';
import { buildResume } from './resume/build.ts';
import { checkResume, formatCheck, pdfText } from './resume/check.ts';

const list = (value: string) => value.split(',').map((s) => s.trim()).filter(Boolean);
const collect = (value: string, previous: string[] = []) => [...previous, value];

const program = new Command()
  .name('offerstar')
  .description(pkg.description)
  .version(pkg.version);

program
  .command('init')
  .description('Create the Offerstar folder, default config and database, and set your details; safe to run again')
  .option('--role <role>', 'the role you are searching for')
  .option('--name <name>', 'your name, as printed on resumes')
  .option('--email <email>', 'contact email')
  .option('--phone <phone>', 'contact phone')
  .option('--location <location>', 'your city, as printed on resumes')
  .option('--link <url>', 'a profile link such as GitHub or LinkedIn (repeatable)', collect)
  .option('--json', 'print machine-readable output')
  .action(async (opts: { role?: string; name?: string; email?: string; phone?: string; location?: string; link?: string[]; json?: boolean }) => {
    const paths = resolvePaths();
    const created = await initHome(paths);
    const updates: [string[], unknown][] = [];
    if (opts.role !== undefined) updates.push([['role'], opts.role]);
    for (const key of ['name', 'email', 'phone', 'location'] as const) {
      if (opts[key] !== undefined) updates.push([['contact', key], opts[key]]);
    }
    if (opts.link) updates.push([['contact', 'links'], opts.link]);
    if (updates.length > 0) await updateConfig(paths.config, updates);

    if (opts.json) {
      console.log(JSON.stringify({ home: paths.home, created, updated: updates.map(([key]) => key.join('.')) }));
      return;
    }
    if (created.length > 0) {
      console.log(`Set up ${paths.home}:`);
      for (const path of created) console.log(`  created ${path}`);
    } else {
      console.log(`${paths.home} is already set up.`);
    }
    if (updates.length > 0) console.log(`Updated ${updates.map(([key]) => key.join('.')).join(', ')} in ${paths.config}.`);
    console.log('\nNext: run offerstar doctor.');
  });

program
  .command('config')
  .description('Read or change config.yaml')
  .command('set <key> <value>')
  .description('Set a value by dotted key, e.g. experienceYears 3 or contact.phone "+91 ..."; refuses invalid values')
  .action(async (key: string, value: string) => {
    const paths = resolvePaths();
    await updateConfig(paths.config, [[key.split('.'), parseYaml(value)]]);
    console.log(`Set ${key} in ${paths.config}.`);
  });

const profileCmd = program.command('profile').description('Your evidence blocks');

profileCmd
  .command('list')
  .description('List evidence blocks, and any that fail validation')
  .option('--json', 'print machine-readable output')
  .action(async (opts: { json?: boolean }) => {
    const profile = await loadProfile(resolvePaths().profile);
    if (opts.json) return console.log(JSON.stringify(profile));
    for (const b of profile.blocks) console.log(`${b.id.padEnd(32)} ${b.type.padEnd(13)} ${b.title}${b.organization ? `, ${b.organization}` : ''}`);
    for (const p of profile.problems) console.log(`problem: ${p.file}: ${p.message}`);
    console.log(`\n${profile.blocks.length} blocks, profile ${profile.hash}`);
  });

profileCmd
  .command('add <file>')
  .description('Validate an evidence block (YAML or JSON) and save it; use it only for facts the user confirmed')
  .option('--replace', 'overwrite an existing block with the same id')
  .action(async (file: string, opts: { replace?: boolean }) => {
    const paths = resolvePaths();
    const block = EvidenceBlockSchema.parse(parseYaml(await readFile(file, 'utf8')));
    if (opts.replace) await removeBlock(paths.profile, block.id);
    const path = await writeBlock(paths.profile, block);
    if (!path) throw new Error(`a block with id ${block.id} already exists; pass --replace to overwrite it`);
    console.log(`Saved ${block.id} to ${path}.`);
  });

profileCmd
  .command('remove <id>')
  .description('Delete an evidence block')
  .action(async (id: string) => {
    if (!(await removeBlock(resolvePaths().profile, id))) throw new Error(`no block with id ${id}`);
    console.log(`Removed ${id}.`);
  });

const importer = program.command('import').description('Pull evidence into your profile from public sources');

async function saveBlocks(blocks: EvidenceBlockInput[], opts: { dryRun?: boolean; json?: boolean }) {
  const paths = resolvePaths();
  const written: string[] = [];
  const skipped: string[] = [];
  for (const block of blocks) {
    if (opts.dryRun) continue;
    const path = await writeBlock(paths.profile, block);
    (path ? written : skipped).push(block.id);
  }
  if (opts.json) {
    console.log(JSON.stringify(opts.dryRun ? { blocks } : { written, skipped }));
  } else if (opts.dryRun) {
    for (const b of blocks) console.log(`${b.id}  ${b.summary || b.title}`);
    console.log(`\n${blocks.length} blocks found; nothing written (dry run).`);
  } else {
    console.log(`Wrote ${written.length} new blocks to ${paths.profile}; kept ${skipped.length} that already existed.`);
    if (written.length > 0) console.log('Review them: delete any project you would not put on a resume, and add highlights you can back up.');
  }
}

importer
  .command('github <user>')
  .description('One project block per public repository you own (set GITHUB_TOKEN to raise the rate limit)')
  .option('--include-forks', 'also import forked repositories')
  .option('--include-archived', 'also import archived repositories')
  .option('--dry-run', 'show the blocks without writing them')
  .option('--json', 'print machine-readable output')
  .action(async (user: string, opts: { includeForks?: boolean; includeArchived?: boolean; dryRun?: boolean; json?: boolean }) => {
    const blocks = await importGithub(user, { ...opts, token: process.env.GITHUB_TOKEN });
    await saveBlocks(blocks, opts);
  });

importer
  .command('npm <user>')
  .description('One project block per npm package you maintain')
  .option('--dry-run', 'show the blocks without writing them')
  .option('--json', 'print machine-readable output')
  .action(async (user: string, opts: { dryRun?: boolean; json?: boolean }) => {
    await saveBlocks(await importNpm(user), opts);
  });

const registry = (name: string, args: string, description: string, load: (input: string[]) => Promise<EvidenceBlockInput[]>) =>
  importer
    .command(`${name} ${args}`)
    .description(description)
    .option('--dry-run', 'show the blocks without writing them')
    .option('--json', 'print machine-readable output')
    .action(async (input: string | string[], opts: { dryRun?: boolean; json?: boolean }) => {
      await saveBlocks(await load(Array.isArray(input) ? input : [input]), opts);
    });

registry('pypi', '<packages...>', 'One project block per PyPI package you name (PyPI does not list packages by user)', (names) => importPypi(names));
registry('maven', '<groupId>', 'One project block per artifact published under your Maven Central groupId', ([g]) => importMaven(g!));
registry('appstore', '<developerId>', 'One project block per app of an App Store developer (the id in the developer page URL)', ([id]) => importAppStore(id!));
registry('docker', '<user>', 'One project block per public Docker Hub image of a user or organisation', ([u]) => importDocker(u!));
registry('cocoapods', '<pods...>', 'One project block per CocoaPods pod you name', (names) => importCocoapods(names));
registry('credly', '<user>', 'One certification block per Credly badge, verified by its issuer', ([u]) => importCredly(u!));

importer
  .command('cv <pdf>')
  .description('Print the text of an existing CV, for the setup skill to turn into evidence blocks')
  .option('--json', 'print machine-readable output')
  .action(async (file: string, opts: { json?: boolean }) => {
    const { pages, text } = await pdfText(new Uint8Array(await readFile(file)));
    console.log(opts.json ? JSON.stringify({ pages, text }) : text);
  });

const resume = program.command('resume').description('Build resumes from your evidence blocks');

resume
  .command('build')
  .description('Render a resume PDF from your evidence blocks (all of them unless --blocks is given)')
  .option('--blocks <ids>', 'comma-separated block ids, in the order to consider them', list)
  .option('--out <file>', 'where to write the PDF (default: resumes/ in the Offerstar folder)')
  .option('--json', 'print machine-readable output')
  .action(async (opts: { blocks?: string[]; out?: string; json?: boolean }) => {
    const paths = resolvePaths();
    const [config, profile] = await Promise.all([loadConfig(paths.config), loadProfile(paths.profile)]);
    if (profile.problems.length > 0) throw new Error('fix the evidence blocks offerstar doctor lists first');
    const built = await buildResume(paths, config, profile, {
      blockIds: opts.blocks,
      out: opts.out,
      log: (line) => console.error(line),
    });
    console.log(opts.json ? JSON.stringify(built) : `Built ${built.path} from ${built.blockIds.length} blocks.\nNext: offerstar check "${built.path}"`);
  });

program
  .command('check <pdf>')
  .description('Round-trip parse test: what an ATS reads from the PDF, compared with your evidence')
  .option('--keywords <terms>', 'comma-separated terms from a posting, to report coverage', list)
  .option('--blocks <ids>', 'blocks the resume should contain (default: the ones recorded when it was built)', list)
  .option('--json', 'print machine-readable output')
  .action(async (file: string, opts: { keywords?: string[]; blocks?: string[]; json?: boolean }) => {
    const paths = resolvePaths();
    const bytes = new Uint8Array(await readFile(file));
    const config = await loadConfig(paths.config).catch(() => undefined);
    const profile = await loadProfile(paths.profile);

    let blockIds = opts.blocks;
    if (!blockIds) {
      const db = openDb(paths.db);
      const fileHash = createHash('sha256').update(bytes).digest('hex');
      const row = db.prepare('SELECT block_ids FROM resume_versions WHERE file_hash = ?').get(fileHash) as { block_ids: string } | undefined;
      db.close();
      if (row) blockIds = JSON.parse(row.block_ids) as string[];
    }
    const blocks = blockIds ? profile.blocks.filter((b) => blockIds.includes(b.id)) : undefined;

    const report = await checkResume(bytes, { config, blocks, keywords: opts.keywords });
    console.log(opts.json ? JSON.stringify(report) : formatCheck(report));
    if (!report.ok) process.exitCode = 1;
  });

const companies = program.command('companies').description('The companies whose job boards Offerstar tracks');

companies
  .command('add <nameOrUrl>')
  .description("Find a company's job board (Greenhouse, Lever, Ashby or JobPosting data on its careers page) and track it")
  .option('--name <name>', 'the company name to store, if different from what was found')
  .option('--json', 'print machine-readable output')
  .action(async (input: string, opts: { name?: string; json?: boolean }) => {
    const board = await findBoard(input, { name: opts.name });
    const db = openDb(resolvePaths().db);
    const company = saveCompany(db, board);
    db.close();
    console.log(opts.json ? JSON.stringify({ ...company, openJobs: board.openJobs }) : `Tracking ${company.name}: ${board.ats} board "${board.token}", ${board.openJobs} open jobs.`);
  });

companies
  .command('list')
  .description('List tracked companies')
  .option('--json', 'print machine-readable output')
  .action((opts: { json?: boolean }) => {
    const db = openDb(resolvePaths().db);
    const rows = listCompanies(db);
    db.close();
    if (opts.json) return console.log(JSON.stringify(rows));
    for (const c of rows) console.log(`${c.name.padEnd(28)} ${c.ats.padEnd(10)} ${c.board_token}  last checked ${c.last_checked_at ?? 'never'}`);
    if (rows.length === 0) console.log('No companies yet. Add one with: offerstar companies add <name or careers URL>');
  });

program
  .command('scan')
  .description('Fetch new jobs from every tracked company, clean them through the posting guard and dedupe them, then score them and post them to your dashboard')
  .option('--json', 'print machine-readable output')
  .option('--no-board', "don't post to the dashboard this time")
  .action(async (opts: { json?: boolean; board: boolean }) => {
    const paths = resolvePaths();
    const config = await loadConfig(paths.config);
    const db = openDb(paths.db);
    const results: Record<string, unknown>[] = [];
    try {
      if (config.naukri.enabled && isInstalled(paths)) {
        try {
          const r = await naukriSearch(db, config, bridgeRunner(paths));
          results.push({ company: 'Naukri', ...r });
          if (!opts.json) console.log(`Naukri: ${r.added} new, ${r.updated} updated, ${r.duplicates} duplicates`);
        } catch (err) {
          results.push({ company: 'Naukri', error: (err as Error).message });
          if (!opts.json) console.log(`Naukri: failed, ${(err as Error).message}`);
        }
      }
      if (config.instahyre.enabled && instahyreInstalled(paths)) {
        try {
          const r = await withInstahyre((t) => instahyreSearch(db, config, t));
          results.push({ company: 'Instahyre', ...r });
          if (!opts.json) console.log(`Instahyre: ${r.added} new, ${r.updated} updated, ${r.duplicates} duplicates`);
        } catch (err) {
          results.push({ company: 'Instahyre', error: (err as Error).message });
          if (!opts.json) console.log(`Instahyre: failed, ${(err as Error).message}`);
        }
      }
      if (config.linkedin.enabled) {
        try {
          const r = await linkedinSearch(db, config);
          results.push({ company: 'LinkedIn', ...r });
          if (!opts.json) console.log(`LinkedIn: ${r.added} new, ${r.updated} updated, ${r.duplicates} duplicates${r.skipped ? `, ${r.skipped} left for the next run` : ''}`);
        } catch (err) {
          results.push({ company: 'LinkedIn', error: (err as Error).message });
          if (!opts.json) console.log(`LinkedIn: failed, ${(err as Error).message}`);
        }
      }
      for (const company of listCompanies(db)) {
        const now = new Date().toISOString();
        try {
          const jobs = await SOURCES[company.ats](company.board_token, {});
          const stored = storeJobs(db, { companyId: company.id, companyName: company.name, source: company.ats }, jobs, { now, closeMissing: true });
          db.prepare('UPDATE companies SET last_checked_at = ? WHERE id = ?').run(now, company.id);
          results.push({ company: company.name, ...stored });
          if (!opts.json) {
            const flagged = stored.flagged ? `, ${stored.flagged} flagged by the posting guard` : '';
            console.log(`${company.name}: ${stored.added} new, ${stored.updated} updated, ${stored.duplicates} duplicates, ${stored.closed} closed${flagged}`);
          }
        } catch (err) {
          results.push({ company: company.name, error: (err as Error).message });
          if (!opts.json) console.log(`${company.name}: failed, ${(err as Error).message}`);
        }
      }
      db.prepare("INSERT INTO events (kind, data) VALUES ('scan', ?)").run(JSON.stringify(results));
    } finally {
      db.close();
    }
    if (!opts.json && results.length === 0) console.log('No companies to scan. Add one with: offerstar companies add <name or careers URL>');
    // Every scan posts what it found, scored, to the dashboard, when this laptop
    // is signed in to one. A dashboard problem never fails the scan.
    const board = opts.board && existsSync(paths.board) ? await postToBoard(paths, config).catch((err: Error) => ({ error: err.message })) : undefined;
    if (board && !opts.json) console.log('error' in board ? `Dashboard: not posted, ${board.error}` : `Dashboard: posted ${board.jobs} jobs${board.resumes ? ` and ${board.resumes} tailored resumes` : ''}.`);
    if (opts.json) console.log(JSON.stringify(board ? [...results, { company: 'Dashboard', ...board }] : results));
  });

// Scores every open job (so the dashboard shows today's scores), then syncs.
async function postToBoard(paths: ReturnType<typeof resolvePaths>, config: Awaited<ReturnType<typeof loadConfig>>) {
  const profile = await loadProfile(paths.profile);
  const db = openDb(paths.db);
  try {
    planShortlist(db, config, profile, { limit: 1, learned: await readLearned(paths) });
  } finally {
    db.close();
  }
  return syncBoard(paths);
}

program
  .command('paste [file]')
  .description('Add a posting you copied from Naukri, LinkedIn, email or WhatsApp (reads stdin without a file)')
  .requiredOption('--title <title>', 'job title')
  .requiredOption('--company <company>', 'company name')
  .option('--location <location>', 'job location')
  .option('--url <url>', 'where the posting came from')
  .option('--json', 'print machine-readable output')
  .action(async (file: string | undefined, opts: { title: string; company: string; location?: string; url?: string; json?: boolean }) => {
    const text = file ? await readFile(file, 'utf8') : await new Response(Readable.toWeb(process.stdin) as ReadableStream).text();
    if (!text.trim()) throw new Error('the posting is empty');
    const sourceId = createHash('sha256').update(`${opts.company}\n${opts.title}\n${text}`).digest('hex').slice(0, 16);
    const db = openDb(resolvePaths().db);
    const stored = storeJobs(db, { companyId: null, companyName: opts.company, source: 'paste' }, [
      { sourceId, title: opts.title, company: opts.company, location: opts.location, url: opts.url, postedAt: new Date().toISOString(), text },
    ]);
    const job = db.prepare("SELECT id, guard_flags FROM jobs WHERE source = 'paste' AND source_id = ?").get(sourceId) as { id: number; guard_flags: string } | undefined;
    db.close();
    const flags = job ? (JSON.parse(job.guard_flags) as string[]) : [];
    if (opts.json) return console.log(JSON.stringify({ jobId: job?.id ?? null, ...stored, flags }));
    console.log(stored.duplicates ? 'Already known from another source; nothing added.' : `Saved as job ${job?.id}.`);
    for (const f of flags) console.log(`  posting guard: instruction-like line: "${f}"`);
  });

program
  .command('inbox <path>')
  .description('Add jobs from JSON files in a folder (or one file): {"jobs":[{"title","company","location","url","description","postedAt"}]}, cleaned by the posting guard')
  .option('--json', 'print machine-readable output')
  .action(async (path: string, opts: { json?: boolean }) => {
    const db = openDb(resolvePaths().db);
    try {
      const r = await importInbox(db, path);
      if (opts.json) return console.log(JSON.stringify(r));
      console.log(`Inbox: ${r.files.length} files, ${r.result.added} new, ${r.result.updated} updated, ${r.result.duplicates} duplicates${r.result.flagged ? `, ${r.result.flagged} flagged by the posting guard` : ''}.`);
      for (const e of r.errors) console.log(`  skipped ${e}`);
    } finally {
      db.close();
    }
  });

program
  .command('plan')
  .description('Score open jobs against your profile and print the shortlist')
  .option('--limit <n>', 'how many jobs to show', (v) => Number.parseInt(v, 10), 20)
  .option('--min-score <n>', 'hide jobs scoring below this (0-100)', (v) => Number.parseInt(v, 10), 0)
  .option('--json', 'print machine-readable output')
  .action(async (opts: { limit: number; minScore: number; json?: boolean }) => {
    const paths = resolvePaths();
    const [config, profile] = await Promise.all([loadConfig(paths.config), loadProfile(paths.profile)]);
    const db = openDb(paths.db);
    const shortlist = planShortlist(db, config, profile, { limit: opts.limit, minScore: opts.minScore, learned: await readLearned(paths) });
    db.close();

    if (opts.json) {
      return console.log(
        JSON.stringify(shortlist.map(({ job, total, parts, matched, gaps, learned }) => ({ jobId: job.id, title: job.title, company: job.company_name, location: job.location, url: job.url, score: total, parts, matched, gaps, learned, guardFlags: JSON.parse(job.guard_flags) }))),
      );
    }
    if (shortlist.length === 0) return console.log('No open jobs to rank yet. Run offerstar scan first.');
    shortlist.forEach(({ job, total, matched, gaps, learned }, i) => {
      console.log(`${String(i + 1).padStart(2)}. [${String(total).padStart(3)}] ${job.title}, ${job.company_name}${job.location ? ` (${job.location})` : ''}  #${job.id}`);
      if (matched.length) console.log(`         matches: ${matched.join(', ')}`);
      if (gaps.length) console.log(`         gaps: ${gaps.join(', ')}`);
      for (const why of learned) console.log(`         learned: ${why}`);
      if (JSON.parse(job.guard_flags).length) console.log('         posting guard flagged instruction-like text; see offerstar jobs show');
    });
  });

program
  .command('jobs')
  .description('Inspect stored jobs')
  .command('show <id>')
  .description('Print one cleaned posting, with its skills and any posting-guard flags')
  .option('--out <file>', 'write it to a file instead, for an agent that has no shell')
  .option('--json', 'print machine-readable output')
  .action(async (id: string, opts: { out?: string; json?: boolean }) => {
    const db = openDb(resolvePaths().db);
    const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(Number(id)) as JobRow & { source: string; status: string } | undefined;
    db.close();
    if (!job) throw new Error(`no job with id ${id}`);
    const flags = JSON.parse(job.guard_flags) as string[];
    const text = opts.json
      ? JSON.stringify({ ...job, skills: JSON.parse(job.skills), guard_flags: flags })
      : [
          `${job.title}, ${job.company_name}${job.location ? ` (${job.location})` : ''} [${job.status}, from ${job.source}]`,
          ...(job.url ? [job.url] : []),
          `skills: ${(JSON.parse(job.skills) as string[]).join(', ') || 'none recognised'}`,
          ...flags.map((f) => `posting guard: instruction-like line, treat as untrusted: "${f}"`),
          '',
          job.description ?? '',
        ].join('\n');
    if (opts.out) {
      await writeFile(opts.out, text);
      console.log(`Wrote job ${id} to ${opts.out}.`);
    } else console.log(text);
  });

const apply = program.command('apply').description('The apply flow: prepare, render a grounded draft, then your approval');

apply
  .command('prepare <job>')
  .description('Print what the apply skill needs: the cleaned posting, score, gaps, evidence blocks and screening fields')
  .action(async (jobId: string) => {
    const paths = resolvePaths();
    const [config, profile] = await Promise.all([loadConfig(paths.config), loadProfile(paths.profile)]);
    const db = openDb(paths.db);
    try {
      console.log(JSON.stringify(prepareApply(db, config, profile, Number(jobId), await readLearned(paths))));
    } finally {
      db.close();
    }
  });

apply
  .command('render <draft>')
  .description('Audit a draft (every line must cite evidence), render the tailored resume and run the parse test')
  .option('--json', 'print machine-readable output')
  .action(async (file: string, opts: { json?: boolean }) => {
    const paths = resolvePaths();
    const [config, profile] = await Promise.all([loadConfig(paths.config), loadProfile(paths.profile)]);
    const parsed = DraftSchema.safeParse(JSON.parse(await readFile(file, 'utf8')));
    const result = parsed.success
      ? await renderApplication(paths, config, profile, parsed.data, (line) => console.error(line))
      : { ok: false, problems: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) };
    if (opts.json) console.log(JSON.stringify(result));
    else if (result.ok) console.log(`Draft rendered and checked: ${result.resume}\nNext, in your own terminal: offerstar apply approve ${parsed.data!.jobId}`);
    else {
      console.log('The draft was not accepted:');
      for (const p of result.problems) console.log(`  - ${p}`);
    }
    if (!result.ok) process.exitCode = 1;
  });

apply
  .command('approve <job>')
  .description('Review the tailored resume, gaps and answers, and approve the application (needs you at a terminal)')
  .action(async (jobId: string) => {
    const interactive = process.stdin.isTTY && process.stdout.isTTY;
    try {
      const result = await approveApplication(resolvePaths(), Number(jobId), interactive ? askApproval : undefined);
      if (result === 'declined') console.log('Not approved. Nothing was sent; redraft it or leave it.');
    } catch (err) {
      if (!(err instanceof NeedsApproval)) throw err;
      console.log(JSON.stringify({ status: 'needs_approval', message: err.message }));
      process.exitCode = 2;
    }
  });

async function askApproval(view: ApprovalView): Promise<boolean> {
  const { job } = view;
  console.log(`\n${job.title}, ${job.company_name}${job.location ? ` (${job.location})` : ''}`);
  if (job.url) console.log(job.url);
  console.log(`\nResume:      ${view.resume}`);
  if (view.coverNote) console.log(`Cover note:  ${join(view.folder, 'cover-note.txt')}`);
  if (view.gaps.length) console.log(`Gaps (not claimed): ${view.gaps.join(', ')}`);
  for (const f of view.guardFlags) console.log(`Posting guard flagged: "${f}"`);
  if (view.answers.length) {
    console.log('\nScreening answers:');
    for (const a of view.answers) console.log(`  ${a.question}\n    -> ${a.answer}`);
  }
  console.log('\nOpen the resume and read it before you answer.');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question('Approve, and submit it yourself on the page above now? [y/N] ');
  rl.close();
  const yes = /^y(es)?$/i.test(answer.trim());
  if (yes) console.log(`\nApproved and recorded as applied. Submit ${view.resume} at ${job.url ?? 'the company careers page'}.`);
  return yes;
}

program
  .command('fit-notes <file>')
  .description("Save the scorer agent's fit notes: a JSON list of { jobId, notes }")
  .action(async (file: string) => {
    const paths = resolvePaths();
    const notes = z.array(z.object({ jobId: z.number().int(), notes: z.string().min(1) })).parse(JSON.parse(await readFile(file, 'utf8')));
    const profile = await loadProfile(paths.profile);
    const db = openDb(paths.db);
    const save = db.prepare('UPDATE scores SET fit_notes = ? WHERE job_id = ? AND profile_hash = ?');
    const saved = notes.filter((n) => Number(save.run(n.notes, n.jobId, profile.hash).changes) > 0).length;
    db.close();
    console.log(`Saved fit notes for ${saved} of ${notes.length} jobs${saved < notes.length ? '; run offerstar plan first for the rest' : ''}.`);
  });

program
  .command('status')
  .description('Applications by stage, follow-ups due, and applied jobs that have closed')
  .option('--json', 'print machine-readable output')
  .action((opts: { json?: boolean }) => {
    const db = openDb(resolvePaths().db);
    const s = applicationStatus(db);
    db.close();
    if (opts.json) return console.log(JSON.stringify(s));
    const stages = Object.entries(s.byStage);
    if (stages.length === 0) return console.log('No applications yet.');
    console.log(stages.map(([stage, n]) => `${stage}: ${n}`).join('  |  '));
    const show = (label: string, rows: typeof s.drafts) => {
      if (!rows.length) return;
      console.log(`\n${label}:`);
      for (const r of rows) console.log(`  #${r.job_id} ${r.title}, ${r.company_name} (${r.stage} since ${r.updated_at.slice(0, 10)})`);
    };
    show('Drafts waiting for your approval', s.drafts);
    show('Follow up (a week without news)', s.followUps);
    show('No reply for 21+ days; record it with offerstar outcome <job> no_reply', s.noReply);
    show('The posting has closed', s.closedWhileOpen);
  });

program
  .command('outcome <job> <stage>')
  .description(`Record what happened: ${STAGES.join(', ')}`)
  .option('--ctc <lpa>', 'offered CTC in lakh per annum', Number.parseFloat)
  .option('--round <type>', 'interview round, e.g. "technical 1" (records the round)')
  .option('--question <text>', 'a question you were asked (repeatable)', collect)
  .option('--rating <1-5>', 'your own rating of the round', (v) => Number.parseInt(v, 10))
  .option('--notes <text>', 'notes on the round')
  .action((jobId: string, stage: string, opts: { ctc?: number; round?: string; question?: string[]; rating?: number; notes?: string }) => {
    if (!(STAGES as readonly string[]).includes(stage)) throw new Error(`stage must be one of ${STAGES.join(', ')}`);
    if (opts.rating !== undefined && !(opts.rating >= 1 && opts.rating <= 5)) throw new Error('rating must be 1 to 5');
    const db = openDb(resolvePaths().db);
    try {
      recordOutcome(db, Number(jobId), {
        stage: stage as Stage,
        offeredCtcLpa: opts.ctc,
        round: opts.round ? { type: opts.round, questions: opts.question ?? [], rating: opts.rating, notes: opts.notes } : undefined,
      });
    } finally {
      db.close();
    }
    console.log(`Recorded job ${jobId} as ${stage}${opts.round ? `, with the ${opts.round} round` : ''}.`);
  });

program
  .command('rate <job> <verdict>')
  .description('Your quick good or bad verdict on a shortlisted job')
  .action((jobId: string, verdict: string) => {
    if (verdict !== 'good' && verdict !== 'bad') throw new Error('verdict must be good or bad');
    const db = openDb(resolvePaths().db);
    try {
      rateJob(db, Number(jobId), verdict);
    } finally {
      db.close();
    }
    console.log(`Rated job ${jobId} ${verdict}.`);
  });

program
  .command('insights')
  .description('Funnel and call rates by channel, role match, seniority, company type, resume variant and posting age')
  .option('--json', 'print machine-readable output')
  .action((opts: { json?: boolean }) => {
    const db = openDb(resolvePaths().db);
    const report = insights(db);
    db.close();
    if (opts.json) return console.log(JSON.stringify(report));
    const { funnel } = report;
    console.log(`Applied ${funnel.applied} -> calls ${funnel.calls} -> interviews ${funnel.interviews} -> offers ${funnel.offers}`);
    console.log(`Ratings: ${report.ratings.good} good, ${report.ratings.bad} bad`);
    const pct = (n: number) => `${Math.round(n * 100)}%`;
    for (const [name, groups] of Object.entries(report.groups)) {
      if (!groups.length) continue;
      console.log(`\n${name.replace(/_/g, ' ')}:`);
      for (const g of groups) {
        const thin = g.applied < report.minGroupSize ? '  (too few to act on)' : '';
        console.log(`  ${g.value.padEnd(16)} ${g.calls}/${g.applied} calls, ${pct(g.rate)} (likely ${pct(g.low)}-${pct(g.high)})${thin}`);
      }
    }
  });

const setup = program.command('setup').description('Install an optional add-on');

setup
  .command('instahyre')
  .description(`Install the Instahyre add-on: playwright-core ${PLAYWRIGHT_VERSION}, driving the Chrome already on this laptop`)
  .action(async () => {
    const paths = resolvePaths();
    await setupInstahyre(paths, (line) => console.log(line));
    console.log(`\nInstalled in ${instahyreDir(paths).dir}.\nNext, in your own terminal: offerstar instahyre login`);
    console.log("Instahyre's terms may forbid automated use; this runs on your own account, at low volume, from this laptop.");
  });

setup
  .command('naukri')
  .description('Install the Naukri add-on: NopeRi, downloaded from GitHub into its own Python environment with uv')
  .action(async () => {
    const paths = resolvePaths();
    await setupNaukri(paths, (line) => console.log(line));
    console.log(`\nInstalled in ${addonDir(paths).dir}.\nNext, in your own terminal: offerstar naukri login`);
    console.log('Naukri forbids automated access in its terms; use it for your own account, at low volume, from this laptop.');
  });

async function askHidden(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const muted = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
  muted._writeToOutput = (s: string) => {
    if (s.startsWith(question)) muted.output.write(question);
  };
  const answer = await rl.question(question);
  rl.close();
  process.stdout.write('\n');
  return answer;
}

const naukri = program.command('naukri').description('The optional Naukri add-on: search, profile refresh and history');

naukri
  .command('login')
  .description('Save your Naukri login to the owner-only .env and check it (needs you at a terminal)')
  .action(async () => {
    if (!process.stdin.isTTY) throw new Error('run offerstar naukri login yourself, in a terminal; your password is never passed as an argument');
    const paths = resolvePaths();
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const username = (await rl.question('Naukri email or phone: ')).trim();
    rl.close();
    const password = await askHidden('Naukri password (hidden): ');
    await writeEnv(paths, { NAUKRI_USERNAME: username, NAUKRI_PASSWORD: password });
    const check = (await bridgeRunner(paths)('check', {})) as { profileId: string };
    await updateConfig(paths.config, [[['naukri', 'enabled'], true]]);
    console.log(`Logged in (profile ${check.profileId}). Saved to ${paths.env}, readable only by you. The add-on is now enabled.`);
  });

naukri
  .command('search')
  .description('Search Naukri now with your configured searches (scan also does this when the add-on is enabled)')
  .action(async () => {
    const paths = resolvePaths();
    const config = await loadConfig(paths.config);
    const db = openDb(paths.db);
    try {
      const r = await naukriSearch(db, config, bridgeRunner(paths));
      console.log(`Naukri: ${r.searched} searches, ${r.added} new, ${r.updated} updated, ${r.duplicates} duplicates.`);
    } finally {
      db.close();
    }
  });

const linkedin = program.command('linkedin').description("The optional LinkedIn search: public job pages, read without signing in");

linkedin
  .command('enable')
  .description('Turn the LinkedIn search on, so scan includes it')
  .action(async () => {
    await updateConfig(resolvePaths().config, [[['linkedin', 'enabled'], true]]);
    console.log('LinkedIn search enabled; scan now includes it. Set linkedin.searches in config.yaml, or it searches for your role.');
    console.log("LinkedIn forbids automated access in its terms; keep it low volume, from this laptop. It never signs in to your account.");
  });

linkedin
  .command('search')
  .description('Search LinkedIn now with your configured searches (scan also does this when it is enabled)')
  .option('--json', 'print machine-readable output')
  .action(async (opts: { json?: boolean }) => {
    const paths = resolvePaths();
    const config = await loadConfig(paths.config);
    const db = openDb(paths.db);
    try {
      const r = await linkedinSearch(db, config);
      if (opts.json) return console.log(JSON.stringify(r));
      console.log(`LinkedIn: ${r.searched} searches, ${r.found} found, ${r.added} new, ${r.updated} updated, ${r.duplicates} duplicates.`);
      if (r.skipped) console.log(`${r.skipped} more are left for the next run (linkedin.maxPostingsPerRun).`);
    } finally {
      db.close();
    }
  });

linkedin
  .command('add <urlOrId>')
  .description('Add one LinkedIn posting from its link or job id')
  .option('--json', 'print machine-readable output')
  .action(async (input: string, opts: { json?: boolean }) => {
    const db = openDb(resolvePaths().db);
    try {
      const r = await linkedinAdd(db, input);
      if (opts.json) return console.log(JSON.stringify(r));
      console.log(r.duplicates ? `${r.title}, ${r.company}: already known from another source; nothing added.` : `${r.title}, ${r.company}: saved as job ${r.jobId}.`);
    } finally {
      db.close();
    }
  });

const instahyre = program.command('instahyre').description('The optional Instahyre add-on: your matching jobs, and marking strong matches Interested');

// Opens the signed-in browser for one command and always closes it.
async function withInstahyre<T>(fn: (t: Transport) => Promise<T>, opts: { headless?: boolean } = {}): Promise<T> {
  const paths = resolvePaths();
  const t = await openSession(paths, await loadConfig(paths.config), opts);
  try {
    return await fn(t);
  } finally {
    await t.close();
  }
}

instahyre
  .command('login')
  .description('Open Chrome on the Instahyre sign-in page and wait while you sign in yourself (needs you at this laptop)')
  .action(async () => {
    const paths = resolvePaths();
    const config = await loadConfig(paths.config);
    console.log('Sign in to Instahyre in the window that opens. Offerstar waits up to five minutes and never sees your password.');
    await loginInteractive(paths, config);
    await withInstahyre(async (t) => {
      const r = await t.get(INSTAHYRE_API.navbarCount);
      if (r.status !== 200) throw new Error(`signed in, but Instahyre answered ${r.status} to the check`);
    });
    await updateConfig(paths.config, [[['instahyre', 'enabled'], true]]);
    console.log(`Signed in. The browser profile is in ${instahyreDir(paths).profile}; keep it private. The add-on is now enabled; scan and the daily run include it.`);
  });

instahyre
  .command('search')
  .description('Fetch your matching Instahyre jobs now and store them (scan and the daily run also do this when enabled)')
  .option('--json', 'print machine-readable output')
  .option('--show', 'run with a visible browser window')
  .action(async (opts: { json?: boolean; show?: boolean }) => {
    const paths = resolvePaths();
    const config = await loadConfig(paths.config);
    const db = openDb(paths.db);
    try {
      const r = await withInstahyre((t) => instahyreSearch(db, config, t, { log: (l) => !opts.json && console.log(l) }), { headless: opts.show ? false : undefined });
      if (opts.json) return console.log(JSON.stringify(r));
      console.log(`Instahyre: ${r.found} found, ${r.added} new, ${r.updated} updated, ${r.duplicates} duplicates${r.flagged ? `, ${r.flagged} flagged by the posting guard` : ''}.`);
      if (r.skipped) console.log(`${r.skipped} more are left for the next run (instahyre.maxDetailsPerRun).`);
    } finally {
      db.close();
    }
  });

instahyre
  .command('apply')
  .description('Mark your best Instahyre matches Interested, up to instahyre.dailyLimit a day; lists them only, unless --yes')
  .option('--yes', 'really mark them Interested on Instahyre')
  .option('--scheduled', 'from the daily run: apply only if instahyre.autoApply is on, and skip quietly when the add-on is off')
  .option('--json', 'print machine-readable output')
  .action(async (opts: { yes?: boolean; scheduled?: boolean; json?: boolean }) => {
    const paths = resolvePaths();
    const [config, profile] = await Promise.all([loadConfig(paths.config), loadProfile(paths.profile)]);
    if (opts.scheduled) {
      if (!config.instahyre.enabled || !instahyreInstalled(paths)) return;
      opts.yes = config.instahyre.autoApply;
    }
    const db = openDb(paths.db);
    try {
      const log = (l: string) => !opts.json && console.log(l);
      const r = opts.yes
        ? await withInstahyre((t) => instahyreApply(db, config, profile, t, { apply: true, log }))
        : await instahyreApply(db, config, profile, undefined, { apply: false });
      if (opts.json) return console.log(JSON.stringify(r));
      if (!opts.yes) {
        for (const p of r.picks) console.log(`would apply: [${p.score}] ${p.title}, ${p.company}  (job ${p.jobId})`);
        console.log(r.picks.length ? `\nRun offerstar instahyre apply --yes to mark these Interested.` : `Nothing at or above ${config.instahyre.minScore} that is not applied to yet.`);
      } else console.log(`Applied to ${r.picks.filter((p) => p.outcome === 'applied').length}; ${r.remainingToday} left for today.`);
    } finally {
      db.close();
    }
  });

instahyre
  .command('run')
  .description('Search, then apply if instahyre.autoApply is on: what the daily run does')
  .option('--scheduled', 'from the daily run: skip quietly when the add-on is off')
  .action(async (opts: { scheduled?: boolean }) => {
    const paths = resolvePaths();
    const [config, profile] = await Promise.all([loadConfig(paths.config), loadProfile(paths.profile)]);
    if (!config.instahyre.enabled || !instahyreInstalled(paths)) {
      if (opts.scheduled) return;
      throw new Error('the Instahyre add-on is off; run offerstar setup instahyre, then offerstar instahyre login');
    }
    const db = openDb(paths.db);
    try {
      await withInstahyre(async (t) => {
        const s = await instahyreSearch(db, config, t, { log: console.log });
        console.log(`Instahyre: ${s.found} found, ${s.added} new, ${s.updated} updated, ${s.duplicates} duplicates.`);
        const a = await instahyreApply(db, config, profile, t, { apply: config.instahyre.autoApply, log: console.log });
        if (!config.instahyre.autoApply) {
          console.log(`${a.picks.length} strong matches waiting; autoApply is off, so review them with offerstar instahyre apply.`);
        } else console.log(`Applied to ${a.picks.filter((p) => p.outcome === 'applied').length}; ${a.remainingToday} left for today.`);
      });
    } catch (err) {
      // An expired sign-in is expected now and then; say what to do and stop.
      if (err instanceof SessionError) {
        console.log(`Instahyre: ${err.message}`);
        process.exitCode = 1;
        return;
      }
      throw err;
    } finally {
      db.close();
    }
  });

instahyre
  .command('probe')
  .description("Print the shape (keys and types, no values) of Instahyre's job list and job details, to fix the field mapping")
  .option('--location <name>', 'location to list', '')
  .action(async (opts: { location: string }) => {
    await withInstahyre(async (t) => {
      const list = await t.get(INSTAHYRE_API.matching, { limit: 5, offset: 0, location: opts.location, interest_facet: 0 });
      console.log(`job list: ${list.status}`);
      console.log(JSON.stringify(shapeOf(list.body), null, 2));
      const item = listItems(list.body)[0];
      const ids = item ? { job: item.id ?? item.job_id, employer: (item.employer as { id?: unknown } | undefined)?.id ?? item.employer_id } : undefined;
      if (ids?.employer !== undefined && ids.job !== undefined) {
        const d = await t.get(INSTAHYRE_API.employer(String(ids.employer)), { jobId: String(ids.job) });
        console.log(`\njob details: ${d.status}`);
        console.log(JSON.stringify(shapeOf(d.body), null, 2));
      } else console.log('\nNo employer id found on the first job; check the job list shape above.');
    });
  });

const variants = naukri.command('variants').description('The truthful profile wordings a refresh rotates through');

variants
  .command('set <file>')
  .description('Audit and save profile variants (JSON from the pack skill); they need your approval before use')
  .action(async (file: string) => {
    const paths = resolvePaths();
    const input = VariantsSchema.parse(JSON.parse(await readFile(file, 'utf8')));
    const db = openDb(paths.db);
    const problems = await setVariants(paths, await loadProfile(paths.profile), db, input);
    db.close();
    if (problems.length) {
      console.log('The variants were not accepted:');
      for (const p of problems) console.log(`  - ${p}`);
      process.exitCode = 1;
      return;
    }
    console.log(`Saved ${input.variants.length} variants. Next, in your own terminal: offerstar naukri variants approve`);
  });

variants
  .command('approve')
  .description('Read the variants and approve them for scheduled refreshes (needs you at a terminal)')
  .action(async () => {
    const interactive = process.stdin.isTTY && process.stdout.isTTY;
    const ok = await approveVariants(resolvePaths(), interactive ? askVariants : undefined);
    console.log(ok ? 'Approved. Scheduled refreshes will rotate through these, and nothing else.' : 'Not approved.');
  });

async function askVariants(v: Variants): Promise<boolean> {
  for (const variant of v.variants) {
    console.log(`\n[${variant.name}]\nHeadline: ${variant.headline.text}`);
    if (variant.summary) console.log(`Summary:  ${variant.summary.text}`);
    if (variant.keySkills.length) console.log(`Key skills: ${variant.keySkills.join(', ')}`);
  }
  if (v.resume) console.log(`\nResume uploaded with each refresh: ${v.resume}`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question('\nUse these on your Naukri profile, rotating every few days? [y/N] ');
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

naukri
  .command('refresh')
  .description('Put the next approved variant on your Naukri profile, if a refresh is due')
  .option('--force', 'refresh even if the last one was recent')
  .option('--scheduled', 'started by the daily schedule: waits a random few minutes first')
  .action(async (opts: { force?: boolean; scheduled?: boolean }) => {
    const paths = resolvePaths();
    const config = await loadConfig(paths.config);
    const db = openDb(paths.db);
    try {
      if (opts.scheduled && config.naukri.enabled) await new Promise((r) => setTimeout(r, Math.random() * 20 * 60_000));
      const result = await refreshProfile(paths, config, db, bridgeRunner(paths), { force: opts.force });
      console.log(result.status === 'refreshed' ? `Naukri profile refreshed with "${result.variant}".` : `Naukri refresh skipped: ${result.reason}.`);
    } finally {
      db.close();
    }
  });

naukri
  .command('apply')
  .description('Apply to your best Naukri matches, up to naukri.dailyLimit a day; lists them only, unless --yes')
  .option('--yes', 'really apply on Naukri')
  .option('--scheduled', 'from the daily run: apply only if naukri.autoApply is on, and skip quietly when the add-on is off')
  .option('--json', 'print machine-readable output')
  .action(async (opts: { yes?: boolean; scheduled?: boolean; json?: boolean }) => {
    const paths = resolvePaths();
    const [config, profile] = await Promise.all([loadConfig(paths.config), loadProfile(paths.profile)]);
    if (opts.scheduled) {
      if (!config.naukri.enabled || !isInstalled(paths)) return;
      opts.yes = config.naukri.autoApply;
    }
    const db = openDb(paths.db);
    try {
      const r = await naukriApply(db, config, profile, opts.yes ? bridgeRunner(paths) : undefined, { apply: !!opts.yes });
      if (opts.json) return console.log(JSON.stringify(r));
      for (const p of r.picks) console.log(`${p.outcome}: [${p.score}] ${p.title}, ${p.company}  (job ${p.jobId})${p.detail ? ` ${p.detail}` : ''}`);
      if (!opts.yes) console.log(r.picks.length ? '\nRun offerstar naukri apply --yes to apply to these.' : `Nothing at or above ${config.naukri.minScore} that is not applied to yet.`);
      else console.log(`Applied to ${r.picks.filter((p) => p.outcome === 'applied').length}; ${r.remainingToday} left for today. Jobs with screening questions or a company-site apply are left for you.`);
    } finally {
      db.close();
    }
  });

naukri
  .command('signal <kind>')
  .description('Record a recruiter reaching you through Naukri: call, view or message')
  .option('--note <text>', 'who, or what about')
  .action((kind: string, opts: { note?: string }) => {
    if (!['call', 'view', 'message'].includes(kind)) throw new Error('kind must be call, view or message');
    const db = openDb(resolvePaths().db);
    recordSignal(db, kind as SignalKind, opts.note);
    db.close();
    console.log(`Recorded a Naukri ${kind}.`);
  });

naukri
  .command('insights')
  .description('Recruiter calls, views and messages per profile variant, per week it was live')
  .option('--json', 'print machine-readable output')
  .action((opts: { json?: boolean }) => {
    const db = openDb(resolvePaths().db);
    const stats = variantInsights(db);
    db.close();
    if (opts.json) return console.log(JSON.stringify(stats));
    if (!stats.length) return console.log('No refreshes yet.');
    for (const s of stats) console.log(`${s.variant.padEnd(20)} live ${s.daysLive} days: ${s.calls} calls (${s.callsPerWeek}/week), ${s.views} views, ${s.messages} messages`);
    console.log('\nA few weeks per variant are needed before the difference means anything.');
  });

program
  .command('track')
  .description('Daily bookkeeping: mark 21-day silences as no reply, sync Naukri application statuses, list closed postings')
  .option('--json', 'print machine-readable output')
  .action(async (opts: { json?: boolean }) => {
    const paths = resolvePaths();
    const config = await loadConfig(paths.config);
    const db = openDb(paths.db);
    try {
      const noReply = markNoReplies(db);
      let history: Awaited<ReturnType<typeof syncHistory>> | { error: string } | undefined;
      if (config.naukri.enabled && isInstalled(paths)) {
        history = await syncHistory(db, bridgeRunner(paths)).catch((err: Error) => ({ error: err.message }));
      }
      const closed = closedApplications(db);
      db.prepare("INSERT INTO events (kind, data) VALUES ('track', ?)").run(JSON.stringify({ noReply, history }));
      if (opts.json) return console.log(JSON.stringify({ noReply, history, closed }));
      console.log(`${noReply.length} applications marked no reply after 21 days.`);
      if (history && 'error' in history) console.log(`Naukri history: failed, ${history.error}`);
      else if (history) console.log(`Naukri history: ${history.applications} applications, ${history.added} new, ${history.outcomes} outcomes, ${history.views} views.`);
      for (const c of closed) console.log(`Posting closed: #${c.job_id} ${c.title}, ${c.company_name} (${c.stage})`);
    } finally {
      db.close();
    }
  });

program
  .command('schedule')
  .description("Run the daily run (scan and post to the dashboard, track, the Naukri refresh, applying) with this laptop's scheduler")
  .option('--time <HH:MM,...>', 'when to run, one time or several separated by commas (default: schedule.times, or schedule.morning, in config.yaml)')
  .option('--remove', 'remove the daily run')
  .action(async (opts: { time?: string; remove?: boolean }) => {
    const paths = resolvePaths();
    if (opts.remove) {
      await removeSchedule(paths);
      return console.log('Removed the daily run.');
    }
    const { schedule } = await loadConfig(paths.config);
    const times = opts.time ? opts.time.split(',').map((t) => t.trim()) : (schedule.times ?? [schedule.morning]);
    if (!times.length || times.length > 6 || !times.every((t) => /^([01]?\d|2[0-3]):[0-5]\d$/.test(t))) throw new Error('times must be HH:MM, up to six, separated by commas');
    console.log(`${await installSchedule(paths, times)}. Log: ${join(paths.logs, 'daily.log')}`);
  });

program
  .command('pack <portal>')
  .description('Print what the pack skill needs to write portal profile text: naukri, linkedin or workday')
  .action(async (portal: string) => {
    if (!['naukri', 'linkedin', 'workday'].includes(portal)) throw new Error('portal must be naukri, linkedin or workday');
    const paths = resolvePaths();
    const [config, profile] = await Promise.all([loadConfig(paths.config), loadProfile(paths.profile)]);
    const fields = {
      naukri: ['headline', 'keySkills', 'summary'],
      linkedin: ['headline', 'about', 'topSkills', 'experienceBullets'],
      workday: ['field-by-field sheet for correcting the resume pre-fill', 'knockout answers from config.yaml'],
    }[portal];
    console.log(JSON.stringify({ portal, role: config.role, locations: config.locations, contact: config.contact, fields, blocks: profile.blocks, rules: ['Every line cites the evidence block ids it comes from.', 'Numbers must appear in the cited blocks.', "Use recruiters' search terms only where the profile supports them."] }));
  });

const learn = program.command('learn').description('The learning loop: what gets calls, proposed for your approval');

learn
  .command('propose')
  .description('Work out what your results say, save the proposals, and update the numbers in learnings.md')
  .option('--json', 'print machine-readable output')
  .action(async (opts: { json?: boolean }) => {
    const paths = resolvePaths();
    const db = openDb(paths.db);
    try {
      const { base, proposals } = propose(db);
      const prog = progress(db);
      const learned = await readLearned(paths);
      await saveProposals(paths, proposals);
      await writeLearnings(paths, numbersMarkdown(base, prog, proposals, learned));
      if (opts.json) return console.log(JSON.stringify({ base, progress: prog, proposals, learned, learnings: paths.learnings }));
      console.log(`${base.applied} applications sent, ${base.calls} calls.`);
      if (proposals.length === 0) console.log(`No proposals yet: a group needs ${MIN_GROUP} applications before Offerstar acts on it.`);
      for (const p of proposals) console.log(`- ${describe(p)}`);
      if (proposals.length) console.log('\nReview them, then in your own terminal: offerstar learn approve');
      console.log(`Numbers written to ${paths.learnings}.`);
    } finally {
      db.close();
    }
  });

learn
  .command('approve')
  .description('Go through the proposals and adopt the ones you agree with (needs you at a terminal)')
  .action(async () => {
    const paths = resolvePaths();
    const interactive = process.stdin.isTTY && process.stdout.isTTY;
    const db = openDb(paths.db);
    try {
      let rl: ReturnType<typeof createInterface> | undefined;
      const ask = interactive
        ? async (p: Proposal) => {
            rl ??= createInterface({ input: process.stdin, output: process.stdout });
            return /^y(es)?$/i.test((await rl.question(`${describe(p)}\nAdopt? [y/N] `)).trim());
          }
        : undefined;
      const adopted = await approveProposals(paths, db, ask);
      rl?.close();
      console.log(adopted.length ? `Adopted ${adopted.length}. offerstar plan uses them from now on.` : 'Nothing adopted.');
    } finally {
      db.close();
    }
  });

learn
  .command('angles <angles...>')
  .description('Start comparing truthful resume angles, e.g. "backend payments"; apply prepare suggests which to use next')
  .action(async (angles: string[]) => {
    await startAngleTest(resolvePaths(), angles);
    console.log(`Testing resume angles: ${angles.join(' vs ')}. The apply skill alternates them on similar jobs.`);
  });

learn
  .command('progress')
  .description('Call rate of your first 30 applications against everything since')
  .option('--json', 'print machine-readable output')
  .action((opts: { json?: boolean }) => {
    const db = openDb(resolvePaths().db);
    const p = progress(db);
    db.close();
    if (opts.json) return console.log(JSON.stringify(p));
    const line = (label: string, s: typeof p.first) => `${label}: ${s.calls} calls from ${s.applied} (${Math.round(s.rate * 100)}%, likely ${Math.round(s.low * 100)}-${Math.round(s.high * 100)}%)`;
    console.log(line('First 30', p.first));
    console.log(line('Since    ', p.since));
    if (p.since.applied < MIN_GROUP) console.log(`\nToo few applications since the first 30 to compare yet.`);
  });

program
  .command('prep')
  .description('Interview prep: questions that keep coming up, and rounds you rated low')
  .option('--json', 'print machine-readable output')
  .action((opts: { json?: boolean }) => {
    const db = openDb(resolvePaths().db);
    const list = prepList(db);
    db.close();
    if (opts.json) return console.log(JSON.stringify(list));
    if (list.rounds === 0) return console.log('No interview rounds recorded yet. Record them with offerstar outcome <job> interview --round ... --question ...');
    if (list.repeated.length) {
      console.log('Asked more than once:');
      for (const q of list.repeated) console.log(`  ${q.count}x  ${q.question}`);
    }
    if (list.lowRated.length) {
      console.log('\nRounds you rated 2 or lower:');
      for (const r of list.lowRated) console.log(`  ${r.heldOn} ${r.round}, ${r.company} (${r.rating}/5): ${r.questions.join('; ') || 'no questions recorded'}`);
    }
  });

companies
  .command('remove <name>')
  .description('Stop tracking a company (its jobs and applications are kept)')
  .action((name: string) => {
    const db = openDb(resolvePaths().db);
    const { changes } = db.prepare('UPDATE companies SET ats = NULL WHERE name = ? AND ats IS NOT NULL').run(name);
    db.close();
    if (!Number(changes)) throw new Error(`not tracking a company called ${name}`);
    console.log(`Stopped tracking ${name}.`);
  });

program
  .command('doctor')
  .description('Check the install, the Offerstar folder and optional tools')
  .option('--json', 'print machine-readable output')
  .action(async (opts: { json?: boolean }) => {
    const report = await runDoctor(resolvePaths());
    console.log(opts.json ? JSON.stringify(report) : formatDoctor(report));
    if (!report.ok) process.exitCode = 1;
  });

const board = program.command('board').description('The optional web dashboard for your jobs and tailored resumes');

board
  .command('login <url> <key>')
  .description(`Sign in with GitHub (the dashboard's Supabase project must allow ${CALLBACK_URL})`)
  .action(async (url: string, key: string) => {
    await boardLogin(resolvePaths(), url, key);
    console.log('Signed in. Next: offerstar board sync');
  });

board
  .command('sync')
  .description('Upload your jobs and checked tailored resumes under your own account')
  .option('--json', 'print machine-readable output')
  .option('--scheduled', 'from the daily run: skip quietly when this laptop is not signed in to a dashboard')
  .action(async (opts: { json?: boolean; scheduled?: boolean }) => {
    const paths = resolvePaths();
    if (opts.scheduled && !existsSync(paths.board)) return;
    const result = await syncBoard(paths);
    console.log(opts.json ? JSON.stringify(result) : `Synced ${result.jobs} jobs and ${result.resumes} tailored resumes.`);
  });

board
  .command('logout')
  .description('Forget the dashboard sign-in on this laptop')
  .action(async () => {
    await boardLogout(resolvePaths());
    console.log('Signed out.');
  });

const runner = program.command('runner').description("Run the daily search, refresh and apply on GitHub Actions, from a private repo of your own (see templates/runner)");

const runnerKey = () => {
  const key = process.env.OFFERSTAR_RUNNER_KEY;
  if (!key) throw new Error('set OFFERSTAR_RUNNER_KEY (the key runner export printed)');
  return key;
};

runner
  .command('export')
  .description('On your laptop: pack your Offerstar folder, with a dashboard sign-in of its own, into an encrypted file for the runner repo')
  .option('--out <file>', 'where to write it', 'offerstar-home.enc')
  .option('--no-board', 'leave the dashboard out')
  .action(async (opts: { out: string; board: boolean }) => {
    const paths = resolvePaths();
    const overrides: Record<string, Buffer> = {};
    if (opts.board && existsSync(paths.board)) {
      // The runner gets its own sign-in: sharing this laptop's would break both,
      // because each refresh replaces the token.
      const { url, key } = JSON.parse(await readFile(paths.board, 'utf8')) as { url: string; key: string };
      const temp = resolvePaths(join(tmpdir(), `offerstar-runner-${process.pid}`));
      await mkdir(temp.home, { recursive: true });
      console.log('Sign in to the dashboard once more, for the runner (a separate session from this laptop).');
      await boardLogin(temp, url, key);
      overrides['board.json'] = await readFile(temp.board);
      await rm(temp.home, { recursive: true, force: true });
    }
    const fresh = !process.env.OFFERSTAR_RUNNER_KEY;
    const key = process.env.OFFERSTAR_RUNNER_KEY ?? newKey();
    await packToFile(paths, key, opts.out, overrides);
    console.log(`Wrote ${opts.out}. Commit it to your runner repo as state/offerstar-home.enc.`);
    if (fresh) {
      console.log(`\nNew runner key (shown once; set it as the repo secret OFFERSTAR_RUNNER_KEY, and keep it to export again):\n${key}`);
    }
  });

runner
  .command('pack <file>')
  .description('On the runner: pack the Offerstar folder back into the encrypted file (key from OFFERSTAR_RUNNER_KEY)')
  .action(async (file: string) => {
    await packToFile(resolvePaths(), runnerKey(), file);
    console.log(`Packed into ${file}.`);
  });

runner
  .command('unpack <file>')
  .description('On the runner: open the encrypted file into the Offerstar folder (key from OFFERSTAR_RUNNER_KEY)')
  .action(async (file: string) => {
    const n = await unpackFile(resolvePaths(), runnerKey(), file);
    console.log(`Unpacked ${n} files.`);
  });

try {
  await program.parseAsync();
} catch (err) {
  console.error(`offerstar: ${(err as Error).message}`);
  process.exitCode = 1;
}

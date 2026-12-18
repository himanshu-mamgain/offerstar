import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Config } from '../config.ts';
import type { Paths } from '../paths.ts';

// Playwright drives the browser. It is not bundled with Offerstar: setup
// installs this exact version of playwright-core into the add-on folder,
// and it uses the Chrome already on this laptop instead of downloading one.
export const PLAYWRIGHT_VERSION = '1.65.2';
export const SITE = 'https://www.instahyre.com';
const HOME_PAGE = `${SITE}/candidate/opportunities/?matching=true`;

export function addonDir(paths: Paths) {
  const dir = join(paths.addons, 'instahyre');
  return {
    dir,
    // The browser profile holds your Instahyre sign-in. It never leaves this laptop.
    profile: join(dir, 'browser-profile'),
    session: join(dir, 'session.json'),
    playwright: join(dir, 'node_modules', 'playwright-core', 'index.mjs'),
  };
}

export function isInstalled(paths: Paths): boolean {
  return existsSync(addonDir(paths).playwright);
}

export async function setupInstahyre(paths: Paths, log: (line: string) => void = () => {}): Promise<void> {
  const a = addonDir(paths);
  await mkdir(a.dir, { recursive: true });
  await writeFile(join(a.dir, 'package.json'), `${JSON.stringify({ name: 'offerstar-instahyre-addon', private: true }, null, 2)}\n`);
  log(`Installing playwright-core ${PLAYWRIGHT_VERSION} with npm...`);
  const npm = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--no-audit', '--no-fund', '--save-exact', `playwright-core@${PLAYWRIGHT_VERSION}`], {
    cwd: a.dir,
    encoding: 'utf8',
    windowsHide: true,
    shell: process.platform === 'win32',
  });
  if (npm.error) throw npm.error;
  if (npm.status !== 0 || !isInstalled(paths)) throw new Error(`npm install failed: ${(npm.stderr || npm.stdout).trim().slice(-500)}`);
}

export interface Reply {
  status: number;
  body: unknown;
  text: string;
}

// What the client needs from a signed-in browser: Instahyre's JSON requests.
export interface Transport {
  get(path: string, query?: Record<string, string | number>): Promise<Reply>;
  post(path: string, body: unknown): Promise<Reply>;
  close(): Promise<void>;
}

export class SessionError extends Error {}

interface Session {
  userAgent?: string;
  savedAt?: string;
}

async function readSession(paths: Paths): Promise<Session> {
  try {
    return JSON.parse(await readFile(addonDir(paths).session, 'utf8')) as Session;
  } catch {
    return {};
  }
}

type Chromium = {
  launchPersistentContext(dir: string, opts: Record<string, unknown>): Promise<BrowserContext>;
};
interface Page {
  goto(url: string, opts?: Record<string, unknown>): Promise<unknown>;
  url(): string;
  evaluate<R, A>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  waitForURL(pred: (url: URL) => boolean, opts?: Record<string, unknown>): Promise<void>;
}
interface BrowserContext {
  pages(): Page[];
  newPage(): Promise<Page>;
  close(): Promise<void>;
}

async function loadChromium(paths: Paths): Promise<Chromium> {
  if (!isInstalled(paths)) throw new Error('the Instahyre add-on is not installed; run offerstar setup instahyre');
  const mod = (await import(pathToFileURL(addonDir(paths).playwright).href)) as { chromium: Chromium };
  return mod.chromium;
}

export interface OpenOptions {
  headless?: boolean;
  // Replaced in tests with a local browser and site.
  chromium?: Chromium;
  site?: string;
  executablePath?: string;
}

// Opens the saved browser profile on Instahyre and returns a transport whose
// requests run inside the page, exactly as the site's own code sends them:
// same cookies, same CSRF header, same browser.
export async function openSession(paths: Paths, config: Config, opts: OpenOptions = {}): Promise<Transport> {
  const chromium = opts.chromium ?? (await loadChromium(paths));
  const site = opts.site ?? SITE;
  const headless = opts.headless ?? config.instahyre.headless;
  const session = await readSession(paths);
  const launch: Record<string, unknown> = { headless, viewport: { width: 1280, height: 800 } };
  if (opts.executablePath) launch.executablePath = opts.executablePath;
  else if (config.instahyre.browser !== 'chromium') launch.channel = config.instahyre.browser;
  // Headless Chrome announces itself in its user agent; reuse the one the
  // signed-in window had so the site sees the same browser.
  if (headless && session.userAgent) launch.userAgent = session.userAgent;
  await mkdir(addonDir(paths).profile, { recursive: true });
  const ctx = await chromium.launchPersistentContext(addonDir(paths).profile, launch);
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await page.goto(opts.site ? `${site}/` : HOME_PAGE, { waitUntil: 'domcontentloaded' });

  const send = async (method: 'GET' | 'POST', path: string, query?: Record<string, string | number>, body?: unknown): Promise<Reply> => {
    const url = new URL(path, site);
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, String(v));
    const r = await page.evaluate(
      async ({ url, method, body }) => {
        // Runs in the page, where document exists.
        const doc = (globalThis as unknown as { document: { cookie: string } }).document;
        const csrf = doc.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/)?.[1];
        const headers: Record<string, string> = { accept: 'application/json, text/plain, */*' };
        if (csrf) headers['x-csrftoken'] = decodeURIComponent(csrf);
        if (body !== undefined) headers['content-type'] = 'application/json';
        const res = await fetch(url, { method, headers, credentials: 'include', body: body === undefined ? undefined : JSON.stringify(body) });
        return { status: res.status, text: await res.text() };
      },
      { url: url.href, method, body },
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(r.text);
    } catch {
      parsed = undefined;
    }
    if (r.status === 401 || (r.status === 403 && parsed !== undefined)) throw new SessionError('your Instahyre sign-in has expired; run offerstar instahyre login');
    if (r.status === 403 && /just a moment|cf-chl|cloudflare/i.test(r.text)) {
      throw new SessionError('Cloudflare is checking this browser; run offerstar instahyre login, or set instahyre.headless to false');
    }
    return { status: r.status, body: parsed, text: r.text };
  };

  return {
    get: (path, query) => send('GET', path, query),
    post: (path, body) => send('POST', path, undefined, body),
    close: () => ctx.close(),
  };
}

// Opens a visible window on the Instahyre sign-in page and waits until you
// have signed in yourself. Offerstar never sees or stores your password.
export async function loginInteractive(paths: Paths, config: Config, opts: OpenOptions & { timeoutMs?: number } = {}): Promise<{ userAgent: string }> {
  const chromium = opts.chromium ?? (await loadChromium(paths));
  const launch: Record<string, unknown> = { headless: false, viewport: { width: 1280, height: 800 } };
  if (opts.executablePath) launch.executablePath = opts.executablePath;
  else if (config.instahyre.browser !== 'chromium') launch.channel = config.instahyre.browser;
  await mkdir(addonDir(paths).profile, { recursive: true });
  const ctx = await chromium.launchPersistentContext(addonDir(paths).profile, launch);
  try {
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.goto(`${opts.site ?? SITE}/login/`, { waitUntil: 'domcontentloaded' });
    await page.waitForURL((u) => u.pathname.startsWith('/candidate/'), { timeout: opts.timeoutMs ?? 5 * 60_000 });
    const userAgent = await page.evaluate(() => navigator.userAgent, undefined);
    await writeFile(addonDir(paths).session, `${JSON.stringify({ userAgent, savedAt: new Date().toISOString() } satisfies Session, null, 2)}\n`);
    return { userAgent };
  } finally {
    await ctx.close();
  }
}

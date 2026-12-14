// The dashboard sign-in: GitHub through Supabase, with PKCE and a one-time
// local callback. Only the publishable key and the user's own tokens are used.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { Paths } from '../paths.ts';
import { restrictToOwner } from '../secure.ts';

export const CALLBACK_PORT = 53682;
export const CALLBACK_URL = `http://127.0.0.1:${CALLBACK_PORT}/callback`;

export interface BoardSession {
  url: string;
  key: string;
  userId: string;
  accessToken: string;
  refreshToken: string;
  // Unix seconds.
  expiresAt: number;
}

interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  user: { id: string };
}

export function checkTarget(url: string, key: string): string {
  const parsed = new URL(url);
  const local = ['127.0.0.1', 'localhost'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !local) throw new Error('the Supabase URL must start with https://');
  if (key.startsWith('sb_secret_')) throw new Error('that is a secret key; use the publishable key');
  return parsed.origin;
}

async function token(url: string, key: string, grant: string, body: Record<string, string>): Promise<BoardSession> {
  const res = await fetch(`${url}/auth/v1/token?grant_type=${grant}`, {
    method: 'POST',
    headers: { apikey: key, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`sign-in failed (${res.status}): ${await res.text()}`);
  const t = (await res.json()) as TokenResponse;
  return { url, key, userId: t.user.id, accessToken: t.access_token, refreshToken: t.refresh_token, expiresAt: Math.floor(Date.now() / 1000) + t.expires_in };
}

async function save(paths: Paths, session: BoardSession): Promise<void> {
  // Create the file and restrict it before the tokens go in.
  await writeFile(paths.board, '', { flag: 'a', mode: 0o600 });
  await restrictToOwner(paths.board);
  await writeFile(paths.board, JSON.stringify(session, null, 2));
}

function openBrowser(url: string): void {
  const [command, args] =
    process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  // The URL is also printed, so a missing opener is not an error.
  spawn(command as string, args as string[], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

function waitForCode(timeoutMs: number, ready: () => void): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const at = new URL(req.url ?? '/', CALLBACK_URL);
      const code = at.searchParams.get('code');
      const error = at.searchParams.get('error_description') ?? at.searchParams.get('error');
      if (at.pathname !== '/callback' || (!code && !error)) return void res.writeHead(404).end();
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
      res.end(code ? 'Signed in. You can close this tab.' : 'Sign-in failed. Check the terminal.');
      clearTimeout(timer);
      server.close();
      if (code) resolve(code);
      else reject(new Error(`sign-in failed: ${error}`));
    });
    const timer = setTimeout(() => {
      server.close();
      reject(new Error('sign-in timed out; run offerstar board login again'));
    }, timeoutMs);
    server.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    server.listen(CALLBACK_PORT, '127.0.0.1', ready);
  });
}

export async function login(
  paths: Paths,
  url: string,
  key: string,
  { log = console.log, open = openBrowser, timeoutMs = 5 * 60_000 } = {},
): Promise<BoardSession> {
  const origin = checkTarget(url, key);
  const verifier = randomBytes(48).toString('base64url');
  const authorize = new URL(`${origin}/auth/v1/authorize`);
  authorize.search = new URLSearchParams({
    provider: 'github',
    redirect_to: CALLBACK_URL,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 's256',
  }).toString();

  const code = await waitForCode(timeoutMs, () => {
    log(`Sign in with GitHub in your browser:\n${authorize.href}`);
    open(authorize.href);
  });
  const session = await token(origin, key, 'pkce', { auth_code: code, code_verifier: verifier });
  await save(paths, session);
  return session;
}

// The saved session, refreshed when it is about to expire.
export async function loadSession(paths: Paths): Promise<BoardSession> {
  const text = await readFile(paths.board, 'utf8').catch(() => '');
  if (!text) throw new Error('not signed in to a dashboard; run: offerstar board login <supabase-url> <publishable-key>');
  const session = JSON.parse(text) as BoardSession;
  if (session.expiresAt - 60 > Date.now() / 1000) return session;
  // Supabase rotates refresh tokens, so the new one is saved right away.
  const fresh = await token(session.url, session.key, 'refresh_token', { refresh_token: session.refreshToken });
  await save(paths, fresh);
  return fresh;
}

export async function logout(paths: Paths): Promise<void> {
  await rm(paths.board, { force: true });
}

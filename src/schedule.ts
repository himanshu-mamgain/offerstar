import { spawnSync } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Paths } from './paths.ts';
import { selfCommand } from './runtime.ts';

const TASK = 'Offerstar daily';
const LABEL = 'com.offerstar.daily';
const CRON_MARK = '# offerstar-daily';

// The daily run, at each scheduled time: scan (which scores the jobs and posts
// them to the dashboard when this laptop is signed in), track, the Naukri
// refresh (it decides for itself whether it is due), applying where it is
// turned on, and a last sync so the dashboard shows what was applied to.
// Output goes to logs/daily.log.
export function dailyScript(paths: Paths, platform = process.platform, self = selfCommand()): { file: string; text: string } {
  const log = join(paths.logs, 'daily.log');
  const steps = ['scan', 'track', 'naukri refresh --scheduled', 'naukri apply --scheduled', 'instahyre apply --scheduled', 'board sync --scheduled'];
  if (platform === 'win32') {
    const cmd = self.map((p) => `"${p}"`).join(' ');
    return {
      file: join(paths.bin, 'daily.cmd'),
      text: ['@echo off', `set "OFFERSTAR_HOME=${paths.home}"`, `echo === %DATE% %TIME% >> "${log}"`, ...steps.map((s) => `${cmd} ${s} >> "${log}" 2>&1`), ''].join('\r\n'),
    };
  }
  const cmd = self.map((p) => `'${p}'`).join(' ');
  return {
    file: join(paths.bin, 'daily.sh'),
    text: ['#!/bin/sh', `export OFFERSTAR_HOME='${paths.home}'`, `echo "=== $(date)" >> '${log}'`, ...steps.map((s) => `${cmd} ${s} >> '${log}' 2>&1`), ''].join('\n'),
  };
}

function run(command: string, args: string[], input?: string) {
  const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true, input });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} failed: ${(result.stderr || result.stdout).trim()}`);
  return result.stdout;
}

const clock = (time: string) => {
  const [hour = '8', minute = '30'] = time.split(':');
  return { hour: Number(hour), minute: Number(minute), hhmm: `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}` };
};
const MAX_TASKS = 6;

export async function installSchedule(paths: Paths, times: string | string[]): Promise<string> {
  const list = (Array.isArray(times) ? times : [times]).map(clock);
  const when = list.map((t) => t.hhmm).join(', ');
  const script = dailyScript(paths);
  await mkdir(paths.bin, { recursive: true });
  await mkdir(paths.logs, { recursive: true });
  await writeFile(script.file, script.text, { mode: 0o700 });

  if (process.platform === 'win32') {
    // One task per time: schtasks can't give a task several daily triggers.
    for (let i = 0; i <= MAX_TASKS; i++) spawnSync('schtasks', ['/Delete', '/F', '/TN', i ? `${TASK} ${i}` : TASK], { windowsHide: true });
    list.forEach((t, i) => run('schtasks', ['/Create', '/F', '/SC', 'DAILY', '/TN', `${TASK} ${i + 1}`, '/TR', `"${script.file}"`, '/ST', t.hhmm]));
    return `Task Scheduler runs "${TASK}" every day at ${when}`;
  }
  if (process.platform === 'darwin') {
    const plist = join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
    await mkdir(join(homedir(), 'Library', 'LaunchAgents'), { recursive: true });
    const intervals = list.map((t) => `<dict><key>Hour</key><integer>${t.hour}</integer><key>Minute</key><integer>${t.minute}</integer></dict>`).join('');
    await writeFile(
      plist,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>/bin/sh</string><string>${script.file}</string></array>
  <key>StartCalendarInterval</key><array>${intervals}</array>
</dict></plist>
`,
    );
    spawnSync('launchctl', ['unload', plist]);
    run('launchctl', ['load', plist]);
    return `launchd job ${LABEL} runs every day at ${when}`;
  }
  const existing = spawnSync('crontab', ['-l'], { encoding: 'utf8' }).stdout ?? '';
  const kept = existing.split('\n').filter((l) => l.trim() && !l.includes(CRON_MARK));
  run('crontab', ['-'], [...kept, ...list.map((t) => `${t.minute} ${t.hour} * * * /bin/sh '${script.file}' ${CRON_MARK}`), ''].join('\n'));
  return `cron runs it every day at ${when}`;
}

export async function removeSchedule(paths: Paths): Promise<void> {
  if (process.platform === 'win32') {
    for (let i = 0; i <= MAX_TASKS; i++) spawnSync('schtasks', ['/Delete', '/F', '/TN', i ? `${TASK} ${i}` : TASK], { windowsHide: true });
  } else if (process.platform === 'darwin') {
    const plist = join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
    spawnSync('launchctl', ['unload', plist]);
    await rm(plist, { force: true });
  } else {
    const existing = spawnSync('crontab', ['-l'], { encoding: 'utf8' }).stdout ?? '';
    run('crontab', ['-'], `${existing.split('\n').filter((l) => l.trim() && !l.includes(CRON_MARK)).join('\n')}\n`);
  }
  await rm(dailyScript(paths).file, { force: true });
}

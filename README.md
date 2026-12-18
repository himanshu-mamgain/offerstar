<p align="center">
  <img src="assets/readme/hero.svg" alt="Offerstar. A guiding star carries a resume through scan, plan and apply to an offer letter. Steer every application toward the offer." width="100%">
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-FFD66B?style=flat&labelColor=121A3F" alt="MIT license" height="20"></a>
  &nbsp;
  <a href="https://claude.com/claude-code"><img src="https://img.shields.io/badge/skills_for-Claude_Code-FFD66B?style=flat&labelColor=121A3F" alt="Skills for Claude Code" height="20"></a>
  &nbsp;
  <img src="https://img.shields.io/badge/status-in_development-8790C9?style=flat&labelColor=121A3F" alt="Status: in development" height="20">
</p>

<p align="center">
  An agentic job search CLI with Claude Code skills.<br>
  One evidence-backed profile, a tailored ATS-ready resume for every role,<br>
  and nothing is sent without your approval.
</p>

> [!NOTE]
> Offerstar is an independent open-source project, not affiliated with or endorsed by Anthropic. Claude Code is named only to describe the toolchain it uses.

## How it works

<p align="center">
  <img src="assets/readme/route.svg" alt="Six steps in order: setup builds your profile, scan finds new jobs, plan ranks the best fits, apply tailors and checks a resume for your approval, track records every reply, and retro learns what gets calls." width="100%">
</p>

> Early beta (v0.1): every step works, from the evidence profile to the weekly retro. Expect rough edges, and please report them.

## Install

One binary, no Node needed:

```sh
# macOS (Apple silicon) and Linux
curl -fsSL https://raw.githubusercontent.com/himanshu-mamgain/offerstar/main/install.sh | sh
```

```powershell
# Windows
irm https://raw.githubusercontent.com/himanshu-mamgain/offerstar/main/install.ps1 | iex
```

Both scripts verify the download against the release's `checksums.txt`. Once the npm package is published, Node 22.18+ users can run `npm i -g offerstar` instead.

## Use it with Claude Code

```
/plugin install offerstar --marketplace himanshu-mamgain/offerstar
/offerstar:setup                 # role, contact details and your evidence profile
/offerstar:plan                  # scan your companies and rank the jobs
/offerstar:apply <jobId>         # a tailored, evidence-grounded draft for your approval
/offerstar:sync                  # rank, tailor your top 5 and send them to your dashboard
/offerstar:pack naukri           # portal profile text: naukri, linkedin or workday
/offerstar:retro                 # weekly: what gets calls, proposed changes, interview prep
```

### The learning loop

Offerstar learns from your own results which jobs, channels, posting ages and resume angles get you calls. It only proposes: `offerstar learn propose` works out the numbers and writes them to `~/.offerstar/learnings.md`, and you adopt each change yourself with `offerstar learn approve`. A group needs 10 applications before it is acted on, every rate comes with a likely range, and nothing ever changes the facts in your profile. Adopted lessons show up in `offerstar plan` as "learned:" lines with their evidence.

Claude drafts; the CLI refuses any bullet, number, skill or screening answer the evidence blocks don't support; you approve each application yourself in your own terminal with `offerstar apply approve <jobId>`, then submit it.

## Dashboard (optional)

[offerstar-board](https://github.com/himanshu-mamgain/offerstar-board) shows your jobs and tailored resumes on a web page. Sign in once from your own terminal, then sync:

```
offerstar board login <supabase-url> <publishable-key>
offerstar board sync
```

The login is saved in `board.json` in your Offerstar folder. Each user can read and write only their own rows. No secret key is used.

Once signed in, every `offerstar scan` scores its jobs and posts them to the dashboard by itself (`--no-board` skips that), so the daily run from `offerstar schedule` fills the board at each scheduled time. `board sync` is still there for uploading tailored resumes right after you make them.

## Development

Needs Node 22.18 or newer, which runs the TypeScript sources directly. `npm link` puts this checkout's `offerstar` on your PATH.

To release: set `version` in package.json, then push a matching tag (`git tag v0.1.0 && git push origin v0.1.0`). The release workflow tests on every OS, builds the four binaries with Node 26, and publishes them with `checksums.txt`, a Homebrew formula and a Scoop manifest.

```sh
npm install
npm run offerstar -- init --role "Backend engineer" --name "Your Name" --email you@example.com --phone "+91 ..."
npm run offerstar -- import github <user>   # one project block per public repo you own
npm run offerstar -- import npm <user>      # one project block per npm package you maintain
npm run offerstar -- import pypi|maven|appstore|cocoapods|docker|credly ...   # other roles and certifications
npm run offerstar -- resume build           # renders a PDF from your evidence blocks
npm run offerstar -- check <pdf>            # round-trip parse test, as an ATS would read it
npm run offerstar -- companies add <name or careers URL>   # finds its Greenhouse, Lever or Ashby board
npm run offerstar -- scan                   # fetches, cleans and dedupes jobs, then scores and posts them to your dashboard
npm run offerstar -- linkedin search         # optional LinkedIn search; see below
npm run offerstar -- paste --title "..." --company "..." < posting.txt   # a posting copied from anywhere
npm run offerstar -- plan                   # scores open jobs against your profile; prints the shortlist
npm run offerstar -- jobs show <id>         # one cleaned posting with its skills and guard flags
npm run offerstar -- apply render <draft.json>   # audit a draft against the evidence, render and check it
npm run offerstar -- apply approve <id>     # you review and approve; only works at a terminal
npm run offerstar -- status                 # applications by stage, follow-ups due
npm run offerstar -- outcome <id> interview --round "technical 1" --question "..." --rating 4
npm run offerstar -- rate <id> good|bad
npm run offerstar -- insights               # call rates by channel, role match, resume variant, with ranges
npm run offerstar -- track                  # marks 21-day silences as no reply, syncs Naukri statuses
npm run offerstar -- schedule               # at schedule.times (11:00, 15:00, 17:45): scan and post, track, Naukri refresh, applying
npm run offerstar -- schedule --time 11:00,15:00,17:45   # or pick the times here
npm run offerstar -- learn propose          # what your results say; updates learnings.md
npm run offerstar -- learn approve          # adopt the proposals you agree with (at a terminal)
npm run offerstar -- learn angles backend payments   # compare two truthful resume angles
npm run offerstar -- learn progress         # call rate of the first 30 applications vs since
npm run offerstar -- prep                   # repeated interview questions and low-rated rounds
npm run offerstar -- companies remove <name>   # stop tracking a company
```

### Naukri add-on (optional)

Naukri's terms forbid automated access, so this is opt-in, for your own account, at low volume, from your own laptop. It uses [NopeRi](https://github.com/Traverser25/NopeRi), which has no licence: Offerstar never ships its code, and `setup naukri` downloads a pinned commit from GitHub into its own Python environment with [uv](https://docs.astral.sh/uv/).

```sh
npm run offerstar -- setup naukri
npm run offerstar -- naukri login              # in your own terminal; the password prompt is hidden
npm run offerstar -- naukri variants set <file>   # 2-3 truthful profile wordings from /offerstar:pack naukri
npm run offerstar -- naukri variants approve   # you approve them once; any edit needs approval again
npm run offerstar -- naukri refresh            # rotates to the next approved variant, at most every 3 days
npm run offerstar -- naukri apply              # lists the strong matches it would apply to
npm run offerstar -- naukri apply --yes        # applies to them, up to naukri.dailyLimit a day
npm run offerstar -- naukri signal call        # a recruiter called through Naukri
npm run offerstar -- naukri insights           # recruiter calls and views per variant, per week live
npm run offerstar -- doctor                 # checks the install and the Offerstar folder
npm run typecheck
npm test
```

Applying on its own happens only with `naukri.autoApply: true` in `config.yaml`; then the daily run applies to Naukri jobs that score `naukri.minScore` (default 75) or more, have no deal-breaker or posting-guard flag and ask for no more than `naukri.maxExperienceMin` years (default 5), best first, up to `naukri.dailyLimit` (default 15) a day, with one sign-in and 30-90 seconds between them. Jobs that apply on the company's own site or ask screening questions are left for you. Two failures in a row stop the run.

### Running it on GitHub Actions (optional)

To run Naukri search, the profile refresh and auto-apply three times a day without your laptop, make a **private** repository from [`templates/runner`](templates/runner) and follow its README. `offerstar runner export` packs your Offerstar folder into one encrypted file for it, with a dashboard sign-in of its own; the key goes into the repository's secrets. Instahyre needs your signed-in Chrome, so it stays on your laptop.

### Instahyre add-on (optional)

Instahyre has no public API, and its terms may forbid automated use, so this is opt-in, for your own account, at low volume, from your own laptop. `setup instahyre` installs a pinned `playwright-core` into the add-on folder; it drives the Chrome already on your laptop (or Edge, with `instahyre.browser: msedge`). You sign in yourself in a normal window, and Offerstar keeps only that browser profile, never your password. Every request then runs inside the Instahyre page, exactly as the site sends it: same cookies, same CSRF header, same browser, so Cloudflare sees the browser you signed in with.

```sh
npm run offerstar -- setup instahyre
npm run offerstar -- instahyre login           # sign in in the window that opens; enables the add-on
npm run offerstar -- instahyre search          # your matching jobs, by location; scan also does this
npm run offerstar -- instahyre apply           # lists the strong matches it would mark Interested
npm run offerstar -- instahyre apply --yes     # marks them Interested, up to instahyre.dailyLimit a day
npm run offerstar -- instahyre probe           # prints the response shapes (keys and types only)
```

Applying on its own happens only with `instahyre.autoApply: true` in `config.yaml`; then the daily run marks Interested every Instahyre job that scores `instahyre.minScore` (default 75) or more, has no deal-breaker or posting-guard flag, and asks for no more than `instahyre.maxExperienceMin` years (default 5), best first, up to `instahyre.dailyLimit` (default 15) a day with 30-90 seconds between them. Each one is recorded as an application with channel `instahyre`, so `status`, `insights` and the learning loop count it. Two refusals in a row stop the run, and an expired sign-in stops it with a note in `logs/daily.log`: run `instahyre login` again.

Instahyre does not document its responses, so the field mapping in `src/instahyre/instahyre.ts` reads each field from a list of likely names. If a search says it could not read the list, run `instahyre probe` and adjust the names there.

### LinkedIn search (optional)

LinkedIn's terms forbid automated access, so this is opt-in and low volume. Offerstar reads LinkedIn's public job pages itself, the ones shown to visitors who are not signed in: no LinkedIn login, no cookies and no third-party scraping service. It sends a few requests a run with pauses between them and says who it is, so LinkedIn may refuse it; `paste` always works as a fallback.

```sh
npm run offerstar -- linkedin enable           # turn it on; scan then includes it
npm run offerstar -- linkedin search           # run your searches now
npm run offerstar -- linkedin add <link or id> # one posting from its LinkedIn link
```

Searches default to your role in your first city. To set your own, add up to five to `config.yaml`:

```yaml
linkedin:
  enabled: true
  resultsPerSearch: 10
  searches:
    - keyword: Node.js backend engineer
      location: Gurugram
      postedWithinDays: 7
    - keyword: Full stack developer NestJS
      location: India
      remote: true
```

Evidence blocks are YAML files in `~/.offerstar/profile/`; importers never overwrite a block you have edited. The first resume build downloads Typst into `~/.offerstar/bin` and verifies its checksum, unless `typst` is already on your PATH.

Set `OFFERSTAR_HOME` to use a folder other than `~/.offerstar`, for example while testing.

All personal data stays in that folder on your machine. The repo holds only the tool and tests that use a fictional profile.

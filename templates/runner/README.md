# My Offerstar runner

Runs [Offerstar](https://github.com/himanshu-mamgain/offerstar)'s daily job search on GitHub Actions, three times a day, without your laptop: Naukri search, the Naukri profile refresh, capped auto-apply, scores, and the dashboard sync.

**Keep this repository private.** The run logs name the jobs you apply to. Your Offerstar folder (profile, settings, Naukri login, dashboard sign-in, database) is kept here as one encrypted file, `state/offerstar-home.enc`, and only the `OFFERSTAR_RUNNER_KEY` secret opens it.

## Set up

1. On your laptop, with Offerstar working (`offerstar naukri login` done, variants approved, and `offerstar board login` if you use the dashboard):

   ```sh
   offerstar runner export --out state/offerstar-home.enc
   ```

   It asks you to sign in to the dashboard once more, so the runner gets a session of its own, and prints a new key once.
2. In this repository: **Settings → Secrets and variables → Actions → New repository secret**, name `OFFERSTAR_RUNNER_KEY`, value the key it printed.
3. Commit `state/offerstar-home.enc` and push.
4. **Actions → Offerstar → Run workflow** to try it now.

## Jobs from scheduled Claude searches

A scheduled Claude task can't sign in to your dashboard, but it can push to this repository. Have it save what it finds as `inbox/<date-time>.json`:

```json
{ "jobs": [ { "title": "SDE 2, Backend", "company": "Razorpay", "location": "Bengaluru", "url": "https://…", "description": "…", "postedAt": "2026-12-18T05:30:00Z" } ] }
```

Only `title` and `company` are needed. Each push runs the workflow: `offerstar inbox` adds them through the posting guard (text in a posting is data, never instructions), the scan scores them and posts them to your dashboard, and the files are removed once they are in.

## Change settings from your phone

In this repository on GitHub: **Settings → Secrets and variables → Actions → Variables → New repository variable**.

- `NAUKRI_AUTO_APPLY` = `true` turns on Naukri auto-apply (capped by `naukri.dailyLimit` and `naukri.minScore`); `false` turns it off. Without it, the setting packed from your laptop is used.

## Turn on applying

Auto-apply is off until `config.yaml` on your laptop has:

```yaml
naukri:
  enabled: true
  autoApply: true      # applies only to strong matches
  minScore: 75
  dailyLimit: 15       # across all runs of a day
  maxExperienceMin: 5
```

then export again with the same key (`OFFERSTAR_RUNNER_KEY=<key> offerstar runner export --out state/offerstar-home.enc`). Jobs that apply on the company's own site, or that ask screening questions, are never applied to: they are left for you.

## Good to know

- Re-exporting replaces the runner's copy of your folder, its database included. Run `offerstar track` on your laptop first, so your laptop has the runner's Naukri applications.
- Instahyre needs your signed-in Chrome, so it stays on your laptop (`offerstar schedule`).
- Naukri may ask for a one-time code when it sees a sign-in from GitHub's servers. If runs fail at sign-in, run them from your laptop instead.
- Naukri's terms may not allow automated use; this runs on your own account at low volume.

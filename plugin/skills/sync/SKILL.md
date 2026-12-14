---
name: sync
description: Rank the user's jobs, tailor resumes for the best matches and upload both to their Offerstar dashboard. Use when the user asks to sync, refresh the dashboard or board, or prepare resumes for their top matches.
---

# Offerstar sync

Everything here uses the user's own profile and their own dashboard sign-in. You never approve or submit an application, and you add no skill or fact that is not in the profile.

## 1. Find and rank

```
offerstar scan
offerstar plan --json --limit 15
offerstar status --json
```

## 2. Tailor the top 5

Go down the shortlist until 5 jobs have a new resume. Skip a job that already has a draft or application, has a deal-breaker, or requires a skill the profile lacks; say which ones you skipped and why.

For each remaining job, follow steps 1 to 6 of the `apply` skill. Stop at the rendered, checked resume. Do not ask for approval here.

## 3. Upload

```
offerstar board sync
```

If it says the user is not signed in, ask them to run `offerstar board login <supabase-url> <publishable-key>` in their own terminal; the dashboard shows the exact command. If it says they are not a member, the dashboard owner has to add them.

## 4. Report

Say how many jobs and resumes were uploaded, list the tailored jobs with their gaps and any posting-guard flags, and remind the user to read each resume before applying.

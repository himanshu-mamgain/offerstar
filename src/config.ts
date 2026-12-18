import { readFile, writeFile } from 'node:fs/promises';
import { parse, parseDocument } from 'yaml';
import { z } from 'zod';

export const ConfigSchema = z.object({
  version: z.literal(1),
  role: z.string().default(''),
  locations: z.array(z.string()).default([]),
  // Printed at the top of every resume.
  contact: z
    .object({
      name: z.string().default(''),
      email: z.union([z.email(), z.literal('')]).default(''),
      phone: z.string().default(''),
      location: z.string().default(''),
      links: z.array(z.url()).default([]),
    })
    .default({ name: '', email: '', phone: '', location: '', links: [] }),
  // Used for screening answers; never NopeRi's sample values.
  experienceYears: z.number().nonnegative().optional(),
  noticePeriodDays: z.number().int().nonnegative().optional(),
  currentCtcLpa: z.number().nonnegative().optional(),
  expectedCtcLpa: z.number().nonnegative().optional(),
  dealBreakers: z.array(z.string()).default([]),
  resume: z.object({ paper: z.enum(['a4', 'us-letter']).default('a4') }).default({ paper: 'a4' }),
  // The optional Naukri add-on. Low volume by design: a few searches a day
  // and a profile refresh every few days, from this laptop only.
  naukri: z
    .object({
      enabled: z.boolean().default(false),
      searches: z
        .array(z.object({ keyword: z.string().min(1), location: z.string().default(''), experience: z.number().int().nonnegative().default(2), jobAge: z.number().int().positive().default(7) }))
        .max(5, 'keep it to five searches or fewer')
        .default([]),
      pagesPerSearch: z.number().int().min(1).max(2).default(1),
      refreshEveryDays: z.number().int().min(2).default(3),
      // Applying on its own: off unless you turn it on. Only strong matches
      // that apply on Naukri itself with no screening questions, a few a day.
      autoApply: z.boolean().default(false),
      minScore: z.number().int().min(50).max(100).default(75),
      dailyLimit: z.number().int().min(1).max(30).default(15),
      // Jobs whose minimum experience is above this are never applied to.
      maxExperienceMin: z.number().nonnegative().default(5),
    })
    .default({ enabled: false, searches: [], pagesPerSearch: 1, refreshEveryDays: 3, autoApply: false, minScore: 75, dailyLimit: 15, maxExperienceMin: 5 }),
  // The optional LinkedIn search. It reads LinkedIn's public job pages
  // without signing in. Low volume by design, from this laptop only.
  linkedin: z
    .object({
      enabled: z.boolean().default(false),
      searches: z
        .array(z.object({ keyword: z.string().min(1), location: z.string().default(''), postedWithinDays: z.number().int().min(1).max(30).default(7), remote: z.boolean().default(false) }))
        .max(5, 'keep it to five searches or fewer')
        .default([]),
      resultsPerSearch: z.number().int().min(1).max(25).default(10),
      maxPostingsPerRun: z.number().int().min(1).max(40).default(20),
    })
    .default({ enabled: false, searches: [], resultsPerSearch: 10, maxPostingsPerRun: 20 }),
  // The optional Instahyre add-on. It drives your own Chrome, signed in by
  // you, and calls the same requests the Instahyre site makes. Searching is
  // low volume; marking jobs "Interested" happens only with autoApply on,
  // and then only for strong matches, a few a day.
  instahyre: z
    .object({
      enabled: z.boolean().default(false),
      // Instahyre's own location names; empty means the top-level locations.
      locations: z.array(z.string().min(1)).max(5, 'keep it to five locations or fewer').default([]),
      pagesPerLocation: z.number().int().min(1).max(3).default(2),
      maxDetailsPerRun: z.number().int().min(1).max(60).default(30),
      autoApply: z.boolean().default(false),
      minScore: z.number().int().min(50).max(100).default(75),
      dailyLimit: z.number().int().min(1).max(30).default(15),
      // Jobs whose minimum experience is above this are never applied to.
      maxExperienceMin: z.number().nonnegative().default(5),
      browser: z.enum(['chrome', 'msedge', 'chromium']).default('chrome'),
      headless: z.boolean().default(true),
    })
    .default({ enabled: false, locations: [], pagesPerLocation: 2, maxDetailsPerRun: 30, autoApply: false, minScore: 75, dailyLimit: 15, maxExperienceMin: 5, browser: 'chrome', headless: true }),
  schedule: z
    .object({
      morning: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'expected HH:MM').default('08:30'),
      // Several runs a day; when set, these replace morning.
      times: z.array(z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'expected HH:MM')).min(1).max(6).optional(),
    })
    .default({ morning: '08:30' }),
});

export type Config = z.infer<typeof ConfigSchema>;

export const DEFAULT_CONFIG_YAML = `# Offerstar settings. Personal values stay on this machine.
version: 1

# The role you are searching for, e.g. "Full-stack Node.js developer".
role: ""
locations: []

# Printed at the top of every resume.
contact:
  name: ""
  email: ""
  phone: ""
  location: ""
  links: []

# Used to answer screening questions. Leave a field out rather than guess.
# experienceYears: 3
# noticePeriodDays: 30
# currentCtcLpa: 12
# expectedCtcLpa: 18

# Jobs matching any of these are dropped, e.g. "night shift", "bond".
dealBreakers: []

resume:
  paper: a4

# When the daily run happens (offerstar schedule). Each run scans, applies
# where you turned that on, and posts the jobs to your dashboard.
schedule:
  times: ["11:00", "15:00", "17:45"]
`;

export async function loadConfig(path: string): Promise<Config> {
  const text = await readFile(path, 'utf8');
  return ConfigSchema.parse(parse(text) ?? {});
}

// Sets values by key path, keeping the file's comments and layout, and
// refuses a change that would make the config invalid.
export async function updateConfig(path: string, updates: [key: string[], value: unknown][]): Promise<Config> {
  const doc = parseDocument(await readFile(path, 'utf8'));
  for (const [key, value] of updates) doc.setIn(key, value);
  const config = ConfigSchema.parse(doc.toJS() ?? {});
  await writeFile(path, doc.toString());
  return config;
}

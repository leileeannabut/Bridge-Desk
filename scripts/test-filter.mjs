// Checks which postings reach the board (filter.js), and that jobs taken under older rules leave the site.
//   node --no-warnings scripts/test-filter.mjs
import { DatabaseSync } from 'node:sqlite';
import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
import { boardScope } from '../filter.js';

let failed = 0;
const ok = (cond, what) => { console.log((cond ? '  ok    ' : '  FAIL  ') + what); if (!cond) failed++; };
const WWR = { remoteBoard: true, looseLabel: true }, BOARD = { remoteBoard: true };
const ANY = 'Anywhere in the World';
const job = (title, location, description) => ({ title, location, description });

for (const [want, source, j] of [
  ['philippines', BOARD, job('Payroll Specialist', 'Philippines', 'End-to-end payroll for US and UK entities.')],
  ['philippines', BOARD, job('Executive Assistant', 'Philippines + 20 more countries', 'No visa sponsorship is available. Based in the US? Also fine.')],
  ['philippines', WWR, job('Community Specialist', ANY + ', 🇵🇪 Peru, 🇵🇭 Philippines', 'Remote, Latin America & The Philippines')],
  ['philippines', WWR, job('Virtual Assistant', ANY, 'Headquarters: Texas\nWe hire candidates in the Philippines.')],
  ['apac', BOARD, job('Executive Assistant to the CEO', 'APAC', 'You can work from an APAC timezone.')],
  ['apac', WWR, job('Accounting Cleanup Specialist', 'Asia Only', 'Headquarters: Philippines\nExperience with an outsourced accounting firm.')],
  ['worldwide', BOARD, job('Conceptual Copywriter', 'Anywhere', 'Over 700 team members across time zones.')],
  ['worldwide', WWR, job('Customer Support Specialist', ANY + ', California', 'Headquarters: San Francisco, CA\nThis role is open to candidates worldwide.')],
  ['stated_in_description', undefined, job('Virtual Assistant', 'Remote', 'Work from anywhere. We hire offshore talent.')],
]) ok(boardScope(j, source) === want, `kept: ${j.title} (${j.location.slice(0, 40)})`);

for (const [why, source, j] of [
  ['remote, but only in the US (head office line)', WWR, job('Paralegal', ANY, 'Headquarters: Remote US\nWork from anywhere.')],
  ['US-Remote among offices', WWR, job('Recruiter', ANY, 'Headquarters: SF, NYC, CHI, US-Remote\nWork from anywhere')],
  ['EMEA only', WWR, job('Senior Talent Acquisition Manager', ANY, 'Headquarters: Dubai; Remote Roles - EMEA\nWork from anywhere')],
  ['the title says US', WWR, job('Customer Support Representative (US-REMOTE)', ANY, 'Work from anywhere')],
  ['the title says Hawaii', BOARD, job('Medical Assistant - Hawaii', 'Worldwide', 'Remote.')],
  ['the title says Australia', BOARD, job('Recruitment Coordinator, Contractor (AUS)', 'Worldwide', 'Remote.')],
  ['"currently based in the United States"', BOARD, job('Graphic Designer', 'Worldwide', 'We only consider candidates who are currently based in the United States.')],
  ['based in Bulgaria', BOARD, job('Copywriter', 'Worldwide', 'We are looking for a copywriter based in Bulgaria.')],
  ['"within the country of employment"', BOARD, job('Customer Support Specialist', 'Worldwide', 'Work from almost anywhere within the country of employment.')],
  ['a US benefits package', BOARD, job('Bookkeeper', 'Worldwide', 'Medical, dental and 401k plan.')],
  ['anywhere in the US', BOARD, job('Virtual Assistant', 'Worldwide', 'Work from anywhere in the U.S.')],
  ['flags of another country', WWR, job('Graphic Designer', ANY + ', 🇺🇸 United States of America', 'Work from anywhere')],
  ['a loose "Anywhere" the text does not confirm', WWR, job('Remote Data Entry Clerk', ANY + ', Georgia', 'Headquarters: Atlanta, Georgia\nEnter data.')],
  ['hybrid, even in Manila', BOARD, job('Executive Assistant', 'Manila, Philippines', 'Hybrid: 3 days a week in the office.')],
  ['an office job in Manila', undefined, job('Executive Assistant', 'Manila, Philippines', 'Join our on-site team.')],
  ['another country', BOARD, job('Virtual Assistant', 'Canada', 'Fully remote.')],
  ['an in-house expert, not outsourced work', BOARD, job('Internal Controls Specialist', 'Worldwide', 'Own SOX controls.')],
  ['rating AI answers', BOARD, job('Payroll Compliance Specialist - AI Evaluator', 'Philippines', 'Freelance.')],
  ['engineering', BOARD, job('Senior Backend Developer', 'Philippines', 'Remote.')],
]) ok(boardScope(j, source) === null, `left out: ${why}`);

// The site: a job last taken under the old rules closes with the next run; an employer's own post stays.
registerHooks({ load: (url, ctx, next) => url.endsWith('.sql')
  ? { format: 'module', shortCircuit: true, source: 'export default ' + JSON.stringify(readFileSync(new URL(url), 'utf8')) } : next(url, ctx) });
const { storeJobs } = await import('../setup.js');
const sql = new DatabaseSync(':memory:');
sql.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
const make = (q) => { let a = []; const o = { bind: (...v) => { a = v; return o; }, first: async () => sql.prepare(q).get(...a) || null,
  all: async () => ({ results: sql.prepare(q).all(...a) }), run: async () => ({ meta: { changes: Number(sql.prepare(q).run(...a).changes) } }) }; return o; };
const env = { DB: { prepare: make, batch: async (l) => { const r = []; for (const s of l) r.push(await s.run()); return r; } } };
const row = (id, source, seen) => ({ job_id: id, source_key: source, source_label: source, source_rank: 1, title: id, company: id, category: 'Other', role_group: 'Other', hub: 'business',
  apply_url: 'https://example.com/' + id, apply_mode: 'external', dedupe_key: id, first_seen_at: seen, last_seen_at: seen });
await storeJobs({ jobs: [row('old', 'weworkremotely', '2026-12-22T01:00:00.000Z'), row('own', 'employers', '2026-12-20T01:00:00.000Z'), row('new', 'jobicy', '2026-12-22T07:23:00.000Z')] }, env);
await storeJobs({ finish: { run_at: '2026-12-22T07:23:00.000Z', rules_since: '2026-12-22T02:30:00.000Z', runs: [] } }, env);
const open = sql.prepare("select job_id from bd_jobs where status='open' order by job_id").all().map((r) => r.job_id).join();
ok(open === 'new,own', 'the site drops jobs taken under older rules and keeps employers\' own posts (' + open + ')');
await storeJobs({ finish: { run_at: '2026-12-22T08:00:00.000Z', runs: [] } }, env);
ok(sql.prepare("select count(*) n from bd_jobs where status='open'").get().n === 2, 'a run without a rules date closes nothing extra');

console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);

#!/usr/bin/env node
/**
 * run.js — job scraper
 * ---------------------------------------------------------------------------
 * Pulls open roles from company career pages and writes site/jobs.json beside
 * site/index.html, plus jobs.sql, which the workflow loads into D1. The site
 * reads D1 first and falls back to jobs.json.
 *
 *   node run.js                          # every company with a known method
 *   node run.js --hub=legal              # one hub
 *   node run.js --only=entrata           # one company
 *   node run.js --dry                    # scrape, print, write nothing
 *   node run.js --out=site/jobs.json     # default
 *
 * THE RULE, INHERITED FROM THE ORIGINAL SCRAPER: a source that fails is logged
 * as an error. It never contributes invented or stale rows. If a source fails
 * mid-run, its previously-seen jobs are carried over from the existing feed
 * rather than silently disappearing — a scrape failure is not evidence that a
 * company stopped hiring.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { COMPANIES } from './config.js';
import { groupOf } from './roles.js';

/* ---- options -------------------------------------------------------------- */
const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const [k, v] = a.replace(/^--/, '').split('=');
  return [k, v ?? true];
}));

const OUT = args.out || 'site/jobs.json';
const RUN_AT = new Date().toISOString();   // one timestamp for the whole run
const TIMEOUT_MS = 20000;
const CONCURRENCY = 4;          // polite: four career sites at a time, not 123
const DELAY_MS = 350;           // between batches
// See detect-ats.js for why: a self-identifying bot UA gets auto-blocked by
// most WAFs before the request even reaches the company's server.
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

/* ---- helpers -------------------------------------------------------------- */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function get(url, opts = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  return fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json, text/html', ...opts.headers },
    redirect: 'follow',
    signal: ctl.signal,
  }).finally(() => clearTimeout(timer));
}

/** Strip HTML to readable text — descriptions arrive as markup from every ATS. */
/**
 * HTML to readable text.
 *
 * Greenhouse and some Workday tenants return content that is HTML-ESCAPED —
 * `&lt;p&gt;` rather than `<p>`. Stripping tags before decoding entities would
 * leave those escaped tags behind as visible text, which is exactly what
 * happened. So: decode first, strip second, and repeat while the string keeps
 * changing to catch double-escaping.
 */
function decodeEntities(s) {
  return String(s)
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;|&#34;/gi, '"')
    .replace(/&#39;|&apos;|&rsquo;|&#8217;/gi, "'")
    .replace(/&ldquo;|&rdquo;|&#8220;|&#8221;/gi, '"')
    .replace(/&ndash;|&#8211;/gi, '–')
    .replace(/&mdash;|&#8212;/gi, '—')
    .replace(/&hellip;|&#8230;/gi, '…')
    // Single angle-quote marks — seen as a decorative "view more" chevron
    // appended to career-page link text (e.g. Filevine's "Executive
    // Assistant › "), not just as actual punctuation. Left undecoded, the
    // literal string "&rsaquo;" flows through as part of the job title and
    // then gets re-escaped for HTML display, showing up on the board as the
    // raw entity name instead of either the arrow or nothing.
    .replace(/&rsaquo;|&#8250;|&#x203a;/gi, '›')
    .replace(/&lsaquo;|&#8249;|&#x2039;/gi, '‹')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&amp;/gi, '&');          // last, or it re-creates other entities
}

function stripTags(s) {
  return String(s)
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '');
}

function toText(html) {
  if (!html) return '';
  let s = String(html);

  // Alternate decode/strip until it settles. Two passes handles the normal
  // double-escaped case; the cap stops a pathological input looping.
  for (let i = 0; i < 4; i++) {
    const before = s;
    s = stripTags(decodeEntities(s));
    if (s === before) break;
  }

  return s
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/** First couple of sentences, for the card. */
function summarise(text, max = 180) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '));
  return (stop > 80 ? cut.slice(0, stop + 1) : cut.trimEnd() + '…');
}

/**
 * Compensation, when a posting states it. Deliberately conservative: a wrong
 * salary is worse than none, so anything ambiguous returns nulls.
 */
function parseComp(text) {
  if (!text) return { min: null, max: null };
  const t = String(text);

  // Capture the WHOLE digit run, then decide the scale. An earlier version let
  // \d{2,3} match greedily, so "$70,000" came through as 700 with no suffix and
  // was scaled to $700,000 — a tenfold error on a salary is worse than showing
  // nothing at all.
  const m = t.match(/\$\s*(\d[\d,]*(?:\.\d+)?)\s*([kK])?\s*(?:-|–|—|to|through)\s*\$?\s*(\d[\d,]*(?:\.\d+)?)\s*([kK])?/);
  if (!m) return { min: null, max: null };

  const scale = (digits, suffix) => {
    const n = parseFloat(String(digits).replace(/,/g, ''));
    if (!Number.isFinite(n)) return null;
    if (suffix) return Math.round(n * 1000);          // "$145k"
    if (n < 1000) return Math.round(n * 1000);        // "$145" meaning 145k
    return Math.round(n);                             // "$145,000"
  };

  const min = scale(m[1], m[2]);
  const max = scale(m[3], m[4]);

  // Sanity: real annual salaries, the right way round. Hourly rates and
  // typos are rejected rather than guessed at.
  if (min == null || max == null) return { min: null, max: null };
  if (min < 20000 || max > 1000000 || min > max) return { min: null, max: null };
  return { min, max };
}

/**
 * Which assistant/VA-niche category a posting belongs to. These are the
 * buckets the board filters by (dynamically, from whatever shows up in
 * jobs.json) and the buckets the matching engine's free-text category fit
 * scores against, so a title should land in exactly one specific bucket
 * rather than a vague catch-all. Order matters: more specific niches are
 * checked before the general "Virtual Assistant" fallback so e.g. a
 * "Social Media Virtual Assistant" title lands in Social Media Manager,
 * not the generic bucket.
 */
function categorise(title = '') {
  const t = title.toLowerCase();
  if (/\b(legal assistant|paralegal|legal secretary|legal (virtual |intake |admin(istrative)? )?(assistant|specialist|coordinator)|intake (specialist|coordinator)|contracts? (assistant|coordinator|admin))\b/.test(t)) return 'Legal Assistant';
  if (/\b(executive (virtual )?assistant|\bea\b|chief of staff|assistant to the (ceo|founder|president|cfo|coo|cto))\b/.test(t)) return 'Executive Assistant';
  if (/\b(personal (virtual )?assistant|\bpa\b|household|family assistant|lifestyle (assistant|manager))\b/.test(t)) return 'Personal Assistant';
  if (/\b(administrative assistant|admin assistant|admin(istrative)? (associate|coordinator|support)|office (assistant|coordinator|manager))\b/.test(t)) return 'Administrative Assistant';
  if (/\b(recruiter|recruit(ing|ment)|talent acquisition|talent sourc\w*|sourcer)\b/.test(t)) return 'Recruitment';
  // "AI trainer" work is data labelling, not a training role.
  if (/\b(trainer|training (assistant|coordinator|specialist|associate|facilitator|manager)|learning (and|&) development|instructional designer|onboarding (specialist|coordinator))\b/.test(t)
    && !/\b(ai|llm|model|data)\b/.test(t)) return 'Training';
  if (/\b(sales (support|assistant|coordinator|admin\w*|operations (assistant|coordinator|specialist|associate))|crm (assistant|specialist|coordinator))\b/.test(t)) return 'Sales Support';
  if (/\b(social media (manager|assistant|coordinator|specialist|strategist))\b/.test(t)) return 'Social Media Manager';
  if (/\b(graphic designer|graphic artist|visual designer)\b/.test(t)) return 'Graphic Designer';
  if (/\b(content writer|content creator|copywriter|blog writer)\b/.test(t)) return 'Content Writer';
  if (/\b(customer (support|service) (assistant|associate|specialist|representative|agent|coordinator)|customer success (assistant|associate|specialist)|(client|member) (services?|support|success|care) (coordinator|specialist|associate|representative))\b/.test(t)) return 'Customer Support';
  if (/\b(data entry (clerk|specialist|assistant|associate|operator))\b/.test(t)) return 'Data Entry Specialist';
  if (/\b(bookkeeper|bookkeeping|accounting (assistant|clerk)|accounts (payable|receivable))\b/.test(t)) return 'Bookkeeping Assistant';
  if (/\b(seo (specialist|assistant|associate))\b/.test(t)) return 'SEO Specialist';
  if (/\b(email marketing (assistant|specialist|coordinator))\b/.test(t)) return 'Email Marketing Specialist';
  if (/\b((e-?commerce|amazon) (assistant|specialist|coordinator|virtual assistant))\b/.test(t)) return 'E-commerce Assistant';
  if (/\bcommunity manager\b/.test(t)) return 'Community Manager';
  if (/\bvideo editor\b/.test(t)) return 'Video Editor';
  if (/\btranscriptionist\b/.test(t)) return 'Transcriptionist';
  if (/\b(appointment setter|scheduling assistant|scheduler)\b/.test(t)) return 'Appointment Setter';
  if (/\bproject coordinator\b/.test(t)) return 'Project Coordinator';
  if (/\bpodcast (manager|editor|producer)\b/.test(t)) return 'Podcast Manager';
  if (/\blead generation (specialist|assistant)\b/.test(t)) return 'Lead Generation Specialist';
  if (/\b(virtual ([a-z&\/-]+ ){0,3}(assistant|coordinator)|(?<!,\s)va|operations? (assistant|coordinator))\b/.test(t)) return 'Virtual Assistant';
  return 'Other';
}

/** Best-effort seniority, used only as a chip in the drawer. */
function levelOf(title = '') {
  const t = title.toLowerCase();
  if (/\b(senior|sr\.?|lead|principal)\b/.test(t)) return 'Senior';
  if (/\b(junior|jr\.?|entry|associate)\b/.test(t)) return 'Entry';
  return 'Mid';
}

const segmentOf = (company) => company.segment || (company.hub === 'legal' ? 'Legal Tech' : 'Startup');

/**
 * Is this posting actually an assistant-type role? Startups post far more
 * engineering and sales roles than admin-support ones, so every job pulled
 * from a company's full feed gets checked here before it reaches the board.
 * A posting that doesn't match is dropped, not miscategorised as "Other" —
 * "Other" is reserved for genuine near-misses a human should still see.
 */
/**
 * Every remote VA niche this board accepts, not just the core four. Kept as
 * one list so isAssistantRole and categorise can't quietly drift apart —
 * if a niche belongs on the board, it needs a matching bucket in categorise()
 * too, or it scrapes in and immediately falls into "Other".
 */
const NICHE_TITLES = /\b(virtual assistant|\bva\b|executive assistant|\bea\b|personal assistant|\bpa\b|legal assistant|paralegal|legal secretary|administrative assistant|admin assistant|admin(?:istrative)? (?:associate|coordinator|support)|office (?:manager|coordinator|assistant)|operations? (?:assistant|coordinator)|chief of staff|assistant to the|social media (?:manager|assistant|coordinator|specialist|strategist)|graphic designer|graphic artist|visual designer|content writer|content creator|copywriter|blog writer|customer (?:support|service) (?:assistant|associate|specialist|representative|agent|coordinator)|customer success (?:assistant|associate)|data entry (?:clerk|specialist|assistant|associate|operator)|bookkeeper|bookkeeping (?:assistant|associate|clerk)|seo (?:specialist|assistant|associate)|email marketing (?:assistant|specialist|coordinator)|(?:e-?commerce|amazon) (?:assistant|specialist|coordinator|virtual assistant)|community manager|video editor|transcriptionist|appointment setter|scheduling assistant|scheduler|project coordinator|podcast (?:manager|editor|producer)|lead generation (?:specialist|assistant)|inbox manager|calendar manager|onboarding (?:specialist|coordinator)|member(?:ship)? (?:support|services|coordinator)|client (?:success|services|support) (?:coordinator|specialist|associate)|\bassistant\b|\bcoordinator\b|\bspecialist\b|support (?:associate|agent|representative))\b/;

/**
 * A short, deliberately conservative exclude list — only titles that are
 * almost never a VA-type role even though they might brush against a niche
 * term above (e.g. "Product Manager, Support Tools" contains no niche term
 * on its own, but a compound title could still smuggle one of these roles
 * through). Widening NICHE_TITLES with a broad "assistant/coordinator/
 * specialist/support" fallback means this list is now the main thing
 * keeping clearly unrelated engineering/sales/analytics roles off the board,
 * so keep it short but don't remove it.
 */
function isAssistantRole(title = '') {
  const t = title.toLowerCase();
  // Anything categorise() recognises belongs here, so the two cannot drift.
  if (!NICHE_TITLES.test(t) && categorise(title) === 'Other') return false;
  const exclude = /\b(account executive|software engineer|(?:senior |staff |principal )?(?:backend|frontend|full[- ]?stack) developer|product designer|ux designer|ui designer|data scientist|business analyst|financial analyst|product manager)\b/;
  if (exclude.test(t)) return false;
  return true;
}

/* ==========================================================================
   REMOTE + OFFSHORE FILTER
   --------------------------------------------------------------------------
   Only work-from-home roles that are open to offshore hires reach the board.
   This is strict: a posting has to SHOW it is open (worldwide, APAC/Asia, the
   Philippines, or explicit wording in the description). Anything ambiguous or
   locked to another country/region is dropped.
   ========================================================================== */

// Phrases that mean "this seat is in a building," not "remote."
const ONSITE_ONLY = /\b(on[- ]?site|in[- ]?office|in[- ]?person only|must (be|reside) (in|within) (the )?(office|hq|headquarters))\b/i;

// "Hybrid" means some number of in-office days are required — impossible for
// someone based in another country entirely, so this is checked separately
// and unconditionally, unlike ONSITE_ONLY below. A posting that also says
// "remote" (very common phrasing: "hybrid-remote", "flexible hybrid") is
// still hybrid — the in-office requirement doesn't go away just because the
// posting also uses the word "remote" elsewhere.
const HYBRID = /\b(hybrid|partially remote|flex(?:ible)?[- ]hybrid|\d+\s*days?\s*(?:a|per)\s*week\s*(?:in|at)\s*(?:the\s*)?office|in[- ]office\s*\d+\s*days?)\b/i;

// Phrases that restrict hiring to one specific country or region, which rules
// out an international hire even when the posting also says "remote." Covers
// the residency-lock phrasing most common in English-language postings —
// not exhaustive for every country, so this only removes what it is
// confident about (see the function doc below).
const RESIDENCY_LOCKED = /\b(u\.?s\.? citizens? only|must be (a )?u\.?s\.? citizen|must reside in the (united states|u\.?s\.?)|u\.?s\.?[- ]based candidates only|no (visa sponsorship|international candidates)|not open to candidates outside the (u\.?s\.?|united states)|EU residents? only|UK residents? only|singapore(an)? citizens? only|malaysian citizens? only|australian citizens? only|must (be|reside) in singapore|must (be|reside) in malaysia|must (be|reside) in australia|must (have|possess) (u\.?s\.?|united states) work authorization|requires? (u\.?s\.?|united states) work authorization|authoriz(?:ed|ation) to work in the (u\.?s\.?|united states) (?:is required|without (?:sponsorship|visa))|must have a green card|w-?2 only|no c2c|no corp-to-corp|physically located (?:in|within) [a-z]+ time ?zone|must be physically (?:located|present|based) in)\b/i;

// Location values that are open to offshore hires.
const WORLDWIDE_LOC = /\b(anywhere|worldwide|global)\b/i;
const PH_LOC = /\b(philippines|manila)\b/i;
const ASIA_LOC = /\b(asia|apac)\b/i;

// A location that names no place at all, so the description has to prove it.
const UNSPECIFIED_LOC = /^\s*((fully|100%)\s+)?(remote|remoto|work from home|wfh|distributed|see posting)\s*$/i;

// Explicit offshore wording. "Work from anywhere in the US" must not count.
const OFFSHORE_TEXT = /\b(work(ing)? from anywhere|anywhere in the world|(hiring|candidates|applicants) (from )?(anywhere|worldwide|globally|around the world)|remote[- ,(]+(worldwide|anywhere|global)|offshore (candidates|applicants|hiring|talent)|(based in|talent (in|from)) (the )?philippines|filipino (candidates|applicants|talent))\b(?!\s+(in|within)\s+(?!the world))/i;

const REMOTE_TEXT = /\b(fully remote|remote (role|position|job)|work[- ]from[- ]home)\b/i;

/**
 * Why is this role open to an offshore work-from-home hire?
 * Returns 'worldwide' | 'philippines' | 'apac' | 'stated_in_description',
 * or null when it should not be on the board.
 *
 * remoteBoard: the source only lists remote jobs (the aggregators), so a
 * region such as "Asia Only" does not need separate proof that it is remote.
 */
function offshoreScope(location, description, remoteBoard = false) {
  const loc = String(location || '').trim();
  const desc = String(description || '');
  const text = loc + ' ' + desc;

  if (HYBRID.test(text) || RESIDENCY_LOCKED.test(text)) return null;
  if (WORLDWIDE_LOC.test(loc)) return 'worldwide';

  const region = PH_LOC.test(loc) ? 'philippines' : ASIA_LOC.test(loc) ? 'apac' : null;
  if (region) {
    const remote = remoteBoard || /\b(remote|work from home|wfh)\b/i.test(loc) ||
      (REMOTE_TEXT.test(desc) && !ONSITE_ONLY.test(text));
    return remote ? region : null;
  }

  if (UNSPECIFIED_LOC.test(loc) && OFFSHORE_TEXT.test(desc)) return 'stated_in_description';

  // Any other named city, country or region is treated as locked to it.
  return null;
}

/* ==========================================================================
   ASSISTANT LEADS
   ========================================================================== */

// The four kinds of lead saved to job_leads. Order matters: the specific kinds
// are checked before the general one. Every role reaching this point is already
// remote, so a title does not need the word "virtual" for EA, PA or legal.
const LEAD_TYPES = [
  ['Legal Assistant', /\b(legal (virtual )?assistant|paralegal|legal secretary)\b/i],
  ['Virtual Executive Assistant', /\bexecutive (virtual )?assistant\b/i],
  ['Virtual Personal Assistant', /\bpersonal (virtual )?assistant\b/i],
  // The lookbehind stops "Richmond, VA" (Virginia) counting.
  ['Virtual Assistant', /\b(virtual (?:[a-z-]+ ){0,2}assistant|(?<!,\s)va)\b/i],
];
const leadCategory = (title) => LEAD_TYPES.find(([, re]) => re.test(title))?.[0] || null;

/** Some adapters (dom, workday) return no description, so the offshore filter
 *  cannot pass them. For lead titles only, read the posting page itself. */
async function fillDescription(job) {
  if (job.description || !leadCategory(job.title)) return job;
  try {
    const res = await get(job.url);
    if (!res.ok) return job;
    return { ...job, description: toText(await res.text()).slice(0, 8000) };
  } catch {
    return job;
  }
}

const sqlValue = (v) =>
  v == null || v === '' ? 'null'
    : typeof v === 'number' ? String(v)
      : "'" + String(v).replace(/\0/g, '').replace(/'/g, "''") + "'";

function leadsSql(jobs) {
  const cols = ['job_id', 'title', 'company', 'category', 'location', 'offshore_scope', 'comp_min', 'comp_max',
    'summary', 'description', 'apply_url', 'source', 'posted_at', 'last_seen_at'];
  const update = cols.slice(1).map((c) => `${c}=excluded.${c}`).join(', ');
  return jobs.map((j) => {
    const values = [j.id, j.title, j.company, leadCategory(j.title), j.location, j.offshore_scope, j.comp_min, j.comp_max,
      j.summary, String(j.description || '').slice(0, 4000), j.apply_url, j.source, j.posted_at, j.scraped_at];
    return `insert into job_leads (${cols.join(', ')}) values (${values.map(sqlValue).join(', ')}) ` +
      `on conflict(job_id) do update set ${update};`;
  }).join('\n') + '\n';
}

/**
 * The jobs table, as SQL the workflow loads into D1.
 *
 * Closing rules: a company job closes when its company was read successfully
 * and the job was not there. Board feeds only show recent posts, so a board job
 * closes at its expiry date, or after 14 days without being seen.
 */
function jobsSql(jobs) {
  const cols = ['job_id', 'source_key', 'source_label', 'source_rank', 'company_id', 'title', 'company', 'category',
    'role_group', 'hub', 'segment', 'level', 'location', 'offshore_scope', 'employment_type', 'comp_min', 'comp_max',
    'pay_text', 'summary', 'description', 'apply_url', 'apply_mode', 'dedupe_key', 'posted_at', 'expires_at',
    'first_seen_at', 'last_seen_at'];
  const update = cols.filter((c) => c !== 'job_id' && c !== 'first_seen_at')
    .map((c) => `${c}=excluded.${c}`).join(', ') + ", status='open', closed_at=null";
  const now = sqlValue(RUN_AT);
  const lines = jobs.filter((j) => /^https?:\/\//i.test(j.apply_url || '')).map((j) => {
    const values = [j.id, j.source_key, j.source_label, rankOf(j), j.company_id, j.title, j.company, j.category,
      j.role_group, j.hub, j.segment, j.level, j.location, j.offshore_scope, j.employment_type, j.comp_min, j.comp_max,
      j.pay_text, j.summary, String(j.description || '').slice(0, 8000), j.apply_url, j.apply_mode, dedupeKey(j),
      j.posted_at, j.expires_at, RUN_AT, RUN_AT];
    return `insert into jobs (${cols.join(', ')}) values (${values.map(sqlValue).join(', ')}) ` +
      `on conflict(job_id) do update set ${update};`;
  });

  const close = `update jobs set status='closed', closed_at=${now} where status='open'`;
  const readOk = okResults.map((r) => sqlValue(r.company.id));
  for (let i = 0; i < readOk.length; i += 50) {
    lines.push(`${close} and source_key='companies' and last_seen_at < ${now} and company_id in (${readOk.slice(i, i + 50).join(', ')});`);
  }
  lines.push(`${close} and expires_at < ${now};`);
  lines.push(`${close} and source_key <> 'employers' and last_seen_at < ${sqlValue(new Date(Date.parse(RUN_AT) - 14 * 864e5).toISOString())};`);
  // The same job already stored from a lower-ranked source.
  lines.push(`${close} and source_key <> 'employers' and exists (select 1 from jobs d where d.dedupe_key = jobs.dedupe_key and d.status='open' ` +
    `and (d.source_rank < jobs.source_rank or (d.source_rank = jobs.source_rank and d.last_seen_at > jobs.last_seen_at)));`);

  const runs = aggregatorResults.map((r) => ({
    key: r.key, label: r.label, found: r.found || 0, kept: r.jobs.length,
    status: !r.ok ? 'failed' : r.warning ? 'partial' : 'ok', error: r.ok ? r.warning : r.reason,
  }));
  if (results.length) {
    runs.push({
      key: 'companies', label: 'Company career pages',
      found: okResults.reduce((n, r) => n + (r.found || 0), 0),
      kept: okResults.reduce((n, r) => n + r.jobs.length, 0),
      status: !okResults.length ? 'failed' : failed.length ? 'partial' : 'ok',
      error: failed.length ? `${failed.length} could not be read: ${failed.map((r) => r.company.name).join(', ')}`.slice(0, 500) : null,
    });
  }
  for (const r of runs) {
    const v = [r.key, r.label, RUN_AT, r.status, r.error, r.kept].map(sqlValue).join(', ');
    lines.push(`insert into job_sources (source_key, label, last_run_at, last_status, last_error, last_kept) values (${v}) ` +
      `on conflict(source_key) do update set last_run_at=excluded.last_run_at, last_status=excluded.last_status, ` +
      `last_error=excluded.last_error, last_kept=excluded.last_kept;`);
    lines.push(`insert into scrape_runs (source_key, run_at, status, found, kept, error) values (` +
      [r.key, RUN_AT, r.status, r.found, r.kept, r.error].map(sqlValue).join(', ') + ');');
  }
  return lines.join('\n') + '\n';
}

/* ==========================================================================
   ADAPTERS
   Each returns an array of raw jobs, or throws. Throwing is how a source
   reports failure — the caller decides what to do about it.
   ========================================================================== */

async function greenhouse(company) {
  const slug = company.atsSlug;
  if (!slug) throw new Error('no atsSlug for greenhouse');
  const res = await get(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true`);
  if (!res.ok) throw new Error('greenhouse HTTP ' + res.status);
  const body = await res.json();
  if (!Array.isArray(body.jobs)) throw new Error('greenhouse returned no jobs array');

  return body.jobs.map((j) => {
    const text = toText(j.content);
    return {
      sourceId: String(j.id),
      title: j.title,
      location: j.location?.name || 'Remote',
      url: j.absolute_url,
      description: text,
      postedAt: j.updated_at || j.first_published || null,
      ...parseComp(text),
    };
  });
}

async function lever(company) {
  const slug = company.atsSlug;
  if (!slug) throw new Error('no atsSlug for lever');
  const res = await get(`https://api.lever.co/v0/postings/${slug}?mode=json`);
  if (!res.ok) throw new Error('lever HTTP ' + res.status);
  const body = await res.json();
  if (!Array.isArray(body)) throw new Error('lever returned no array');

  return body.map((j) => {
    const text = toText([j.descriptionPlain || j.description, ...(j.lists || []).map((l) => l.content)].join('\n'));
    return {
      sourceId: String(j.id),
      title: j.text,
      location: j.categories?.location || 'Remote',
      url: j.hostedUrl || j.applyUrl,
      description: text,
      postedAt: j.createdAt ? new Date(j.createdAt).toISOString() : null,
      ...parseComp(text + ' ' + (j.salaryRange ? JSON.stringify(j.salaryRange) : '')),
    };
  });
}

async function workday(company) {
  // Workday's CXS endpoint needs a tenant and a site path, both of which vary
  // per client and both of which live in the careers URL:
  //     {tenant}.wdN.myworkdayjobs.com/{site}
  const host = company.atsSlug || '';
  const m = (company.careersUrl || '').match(/myworkdayjobs\.com\/(?:[a-z]{2}-[A-Z]{2}\/)?([^/?#]+)/);
  const site = company.atsSite || (m && m[1]);
  if (!host || !site) throw new Error('workday needs atsSlug (the host) and a site path');

  const tenant = host.split('.')[0];
  const url = `https://${host}/wday/cxs/${tenant}/${site}/jobs`;

  // This endpoint is a POST with a JSON body, not a GET. A GET returns 405 and
  // looks like the company simply has no openings, which is worse than an error.
  // It also pages 20 at a time, so a large operator needs several calls.
  const all = [];
  const PAGE = 20;
  for (let offset = 0; offset < 400; offset += PAGE) {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ appliedFacets: {}, limit: PAGE, offset, searchText: '' }),
    });
    if (!res.ok) throw new Error('workday HTTP ' + res.status);

    const body = await res.json();
    const posts = body.jobPostings || [];
    all.push(...posts);

    const total = body.total ?? all.length;
    if (posts.length < PAGE || all.length >= total) break;
    await sleep(200);              // be polite between pages
  }

  if (!all.length) throw new Error('workday returned no jobPostings');

  return all.map((j) => ({
    sourceId: String(j.bulletFields?.[0] || j.externalPath),
    title: j.title,
    location: j.locationsText || 'Remote',
    // externalPath already starts with a slash, and the public job URL lives
    // under the site path rather than the bare host
    url: `https://${host}/${site}${j.externalPath}`,
    description: '',               // full text needs a second call per job
    postedAt: /^\d{4}-\d{2}-\d{2}/.test(j.startDate || '') ? j.startDate : null,
    ...parseComp(j.title),
  }));
}

/**
 * Generic DOM scrape. Only viable where the careers page server-renders its
 * job links; a JavaScript-rendered board returns nothing here, which is why
 * detect-ats.js refuses to assign this method unless it sees real links.
 */
/**
 * Navigation and call-to-action links live under /careers/ too, and the DOM
 * adapter cannot tell them from postings by URL alone. "See all opportunities"
 * got through an earlier exact-match filter and appeared on the board as a
 * role, which is worse than missing a real one — it makes the whole feed look
 * untrustworthy. When in doubt, drop it.
 */
function isNotAJob(title) {
  const t = title.trim().toLowerCase().replace(/[.!→>»]+$/, '').trim();

  // Whole-phrase CTAs and nav labels.
  if (/^(apply|apply now|view|view all|view more|view jobs?|see all|see more|see jobs?|learn more|read more|explore|explore all|search|search jobs?|browse|browse jobs?|all jobs?|all openings?|current openings?|join us|join our team|work (with|for) us|careers?|jobs?|opportunities|life at .*|our (culture|team|values|benefits)|benefits|culture|diversity.*|back|next|previous|home|contact( us)?|sign in|log ?in|register|subscribe|newsletter|privacy.*|terms.*|cookie.*)$/i.test(t)) return true;

  // "Open Opportunities", "Open Roles", "Current Openings", "Available Positions"
  // — a generic index label, not a specific posting.
  if (/^(open|current|available|latest|all|our|more)\s+(opportunit\w*|roles?|positions?|jobs?|openings?|vacanc\w*)$/i.test(t)) return true;

  // Phrases that begin like a CTA — "See all opportunities", "View our openings".
  if (/^(see|view|browse|explore|search|find|discover|check out|learn)\b.{0,40}\b(job|jobs|role|roles|opening|openings|opportunit\w*|position|positions|career|careers|team)\b/i.test(t)) return true;

  // Location or department index pages rather than a specific posting.
  if (/^(all|browse by|filter by|jobs in|careers in|openings in)\b/i.test(t)) return true;

  // A bare number, a date, or a single short word is not a job title.
  if (/^[\d\s\-–—/,.]+$/.test(t)) return true;
  if (!/\s/.test(t) && t.length < 8) return true;

  return false;
}

async function dom(company) {
  const res = await get(company.careersUrl);
  if (!res.ok) throw new Error('dom HTTP ' + res.status);
  const html = await res.text();

  const seen = new Map();

  // Two ways a link can be a job:
  //
  //   1. the path names one — /job/, /jobs/, /careers/, /job-details/, /p/ …
  //   2. the host is a known ATS, whatever the path looks like
  //
  // The second matters because careers pages increasingly link straight out to
  // a hosted board: Esusu's Webflow page links to jobs.deel.com/<uuid>/
  // job-details/<uuid>/overview, which no path pattern would guess.
  const ATS_HOSTS = /(?:jobs\.deel\.com|boards\.greenhouse\.io|jobs\.lever\.co|jobs\.ashbyhq\.com|apply\.workable\.com|\.breezy\.hr|myworkdayjobs\.com|jobs\.smartrecruiters\.com|recruiting\.paylocity\.com|jobs\.jobvite\.com|icims\.com)/i;
  const re = /<a[^>]+href="([^"#]+)"[^>]*>([\s\S]{0,300}?)<\/a>/gi;
  let m;
  while ((m = re.exec(html))) {
    const href = m[1];
    const looksLikeJobPath = /\/(?:job|jobs|careers|opening|position)s?[\/-]|\/job-details\//i.test(href);
    if (!looksLikeJobPath && !ATS_HOSTS.test(href)) continue;

    const title = toText(m[2]).split('\n')[0].replace(/\s*[›‹]\s*$/, '').trim();
    if (!title || title.length < 3 || title.length > 140) continue;
    if (isNotAJob(title)) continue;
    const url = href.startsWith('http') ? href : new URL(href, res.url).href;
    if (!seen.has(url)) seen.set(url, { sourceId: url, title, location: 'See posting', url, description: '', postedAt: null, min: null, max: null });
  }

  const jobs = [...seen.values()];
  if (!jobs.length) throw new Error('dom found no job links — page is probably JS-rendered');
  return jobs;
}


/**
 * Careers sites that publish an XML sitemap and embed JobPosting JSON-LD on
 * each page — how Paradox.ai-hosted sites (Invitation Homes) expose their
 * roles. Plain HTTP, no headless browser, so it runs fine on a CI runner.
 */
async function jsonld(company) {
  const sitemapUrl = company.sitemap;
  if (!sitemapUrl) throw new Error('jsonld needs a "sitemap" URL in config');
  const isJob = company.jobUrlPattern ? new RegExp(company.jobUrlPattern) : /\/job\//;
  const MAX = 300;                      // cap the per-page fetches

  const locs = (xml) => [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1]);
  const text = async (url) => {
    const r = await get(url);
    if (!r.ok) throw new Error(url + ' → ' + r.status);
    return r.text();
  };

  // The top-level sitemap is often an index pointing at child sitemaps.
  const top = locs(await text(sitemapUrl));
  let urls = top.filter((u) => isJob.test(u));
  if (!urls.length) {
    for (const child of top.filter((u) => /sitemap/i.test(u) && u.endsWith('.xml'))) {
      try { urls.push(...locs(await text(child)).filter((u) => isJob.test(u))); }
      catch { /* skip an unreadable child sitemap */ }
    }
  }
  urls = [...new Set(urls)].slice(0, MAX);
  if (!urls.length) throw new Error('sitemap listed no job pages');

  const jobs = [];
  for (const url of urls) {
    try {
      const html = await text(url);
      const blocks = [...html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
      for (const raw of blocks) {
        let parsed;
        try { parsed = JSON.parse(raw); } catch { continue; }
        for (const it of Array.isArray(parsed) ? parsed : [parsed]) {
          if (!it || it['@type'] !== 'JobPosting' || !it.title) continue;
          let loc = it.jobLocation;
          if (Array.isArray(loc)) loc = loc[0];
          const addr = (loc && loc.address) || {};
          const description = toText(it.description || '');
          jobs.push({
            sourceId: it.identifier?.value || it.url || url,
            title: it.title,
            location: [addr.addressLocality, addr.addressRegion].filter(Boolean).join(', ') || 'See posting',
            url: it.url || url,
            description,
            postedAt: it.datePosted || null,
            ...parseComp(description + ' ' + (it.baseSalary ? JSON.stringify(it.baseSalary) : '')),
          });
        }
      }
    } catch { /* skip an unreadable page rather than invent a row */ }
    await sleep(120);                   // be polite: this is many page fetches
  }
  if (!jobs.length) throw new Error('no JobPosting JSON-LD found');
  return jobs;
}

/** Breezy HR publishes a plain JSON board. Used by smaller startups. */
async function breezy(company) {
  const slug = company.atsSlug;
  if (!slug) throw new Error('no atsSlug for breezy');
  const res = await get(`https://${slug}.breezy.hr/json`);
  if (!res.ok) throw new Error('breezy HTTP ' + res.status);
  const body = await res.json();
  if (!Array.isArray(body)) throw new Error('breezy returned no array');

  return body.map((j) => {
    const description = toText(j.description || '');
    return {
      sourceId: String(j.id || j.url),
      title: j.name,
      location: j.location?.name || 'Remote',
      url: j.url,
      description,
      postedAt: j.published_date || null,
      ...parseComp(description),
    };
  });
}


/**
 * Reffie's careers page is Framer-hosted with no public ATS, but it is
 * server-rendered: the listing links to /jobs/<slug> pages, each carrying an
 * og:title of the form "Reffie | Role - Location".
 *
 * Site-specific and fragile by nature — Framer markup can change. It skips
 * anything it cannot parse rather than guessing, so a redesign costs you the
 * company's listings, never a page of invented ones.
 */
async function reffie(company) {
  const listUrl = company.listUrl || company.careersUrl;
  if (!listUrl) throw new Error('reffie needs a listUrl');
  const origin = new URL(listUrl).origin;

  const res = await get(listUrl);
  if (!res.ok) throw new Error('reffie HTTP ' + res.status);
  const html = await res.text();

  const slugs = [...new Set([...html.matchAll(/jobs\/([a-z0-9][a-z0-9-]+)/gi)].map((m) => m[1].toLowerCase()))]
    .filter((s) => s !== 'jobs');
  if (!slugs.length) throw new Error('no job links found on the listing page');

  const jobs = [];
  for (const slug of slugs) {
    const url = `${origin}/jobs/${slug}`;
    try {
      const page = await get(url);
      if (!page.ok) continue;
      const body = await page.text();
      const og = (body.match(/<meta[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']/i) || [])[1];
      if (!og) continue;

      const cleaned = toText(og).replace(/^\s*Reffie\s*[|｜]\s*/i, '').trim();
      let title = cleaned, location = 'Remote';
      const dash = cleaned.lastIndexOf(' - ');
      if (dash > -1) {
        title = cleaned.slice(0, dash).trim();
        location = cleaned.slice(dash + 3).trim();
      }
      if (title && !isNotAJob(title)) {
        jobs.push({ sourceId: slug, title, location, url, description: '', postedAt: null, min: null, max: null });
      }
    } catch { /* skip an unreadable page */ }
    await sleep(150);
  }

  if (!jobs.length) throw new Error('no readable postings');
  return jobs;
}


/**
 * Ashby publishes a public JSON board — no key, no scraping. Common among
 * newer venture-backed companies, so this is likely to resolve several of the
 * vendors currently failing as "JS-rendered".
 */
async function ashby(company) {
  const slug = company.atsSlug;
  if (!slug) throw new Error('no atsSlug for ashby');

  const res = await get(`https://api.ashbyhq.com/posting-api/job-board/${slug}?includeCompensation=true`);
  if (!res.ok) throw new Error('ashby HTTP ' + res.status);
  const body = await res.json();
  const list = body?.jobs;
  if (!Array.isArray(list)) throw new Error('ashby returned no jobs array');

  return list.filter((j) => j.isListed !== false).map((j) => {
    const description = toText(j.descriptionHtml || j.descriptionPlain || '');
    // Ashby gives structured compensation when the employer fills it in —
    // better than parsing it back out of the description.
    let min = null, max = null;
    const salary = (j.compensation?.compensationTierSummary || '') + ' ' + description;
    ({ min, max } = parseComp(salary));

    return {
      sourceId: String(j.id),
      title: j.title,
      location: j.location || j.address?.postalAddress?.addressLocality || 'Remote',
      url: j.jobUrl || j.applyUrl,
      description,
      postedAt: j.publishedAt || null,
      min, max,
    };
  });
}


/**
 * Workable's public board API. The slug is the path on apply.workable.com —
 * often not the company name: Belong's is "belong-6", because earlier accounts
 * took the plain name first.
 *
 * The endpoint is a POST that returns pages of 100. It also returns roles in
 * every country, so the US filter downstream does real work here.
 */
async function workable(company) {
  const slug = company.atsSlug;
  if (!slug) throw new Error('no atsSlug for workable');

  const out = [];
  let token = null;

  for (let page = 0; page < 12; page++) {
    const res = await fetch(
      `https://apply.workable.com/api/v1/widget/accounts/${encodeURIComponent(slug)}?details=true` +
      (token ? `&token=${encodeURIComponent(token)}` : ''),
      { headers: { 'User-Agent': UA, Accept: 'application/json' } });

    if (!res.ok) throw new Error('workable HTTP ' + res.status);
    const body = await res.json();
    const jobs = body?.jobs;
    if (!Array.isArray(jobs)) throw new Error('workable returned no jobs array');

    for (const j of jobs) {
      const description = toText(j.description || '');
      const city = j.city || j.location?.city || '';
      const region = j.state || j.region || j.location?.region || '';
      const country = j.country || j.location?.country || '';
      out.push({
        sourceId: String(j.shortcode || j.id),
        title: j.title,
        // Country is kept in the string so the US filter can see it —
        // Belong posts heavily in Buenos Aires.
        location: [city, region, country].filter(Boolean).join(', ') || 'Remote',
        url: j.url || j.application_url || `https://apply.workable.com/${slug}/j/${j.shortcode}/`,
        description,
        postedAt: j.published_on || j.created_at || null,
        ...parseComp(description),
      });
    }

    token = body?.nextPage || null;
    if (!token || jobs.length === 0) break;
    await sleep(200);
  }

  return out;
}

const ADAPTERS = { greenhouse, lever, workday, jsonld, breezy, ashby, workable, dom };

/* ==========================================================================
   RUN
   ========================================================================== */

function normalise(raw, company) {
  const description = raw.description || '';
  return {
    id: `${company.method}:${company.id}:${raw.sourceId}`,
    hub: company.hub,
    title: String(raw.title).trim(),
    company: company.name,
    company_id: company.id,
    priority: company.priority === true,
    category: categorise(raw.title),
    role_group: groupOf(categorise(raw.title)),
    segment: segmentOf(company),
    level: levelOf(raw.title),
    location: String(raw.location || 'Remote').trim(),
    work_arrangement: 'remote',
    offshore_eligible: true,
    offshore_scope: raw.offshoreScope,
    employment_type: /intern/i.test(raw.title) ? 'contract' : 'full-time',
    comp_min: raw.min,
    comp_max: raw.max,
    summary: summarise(description) || `${raw.title} at ${company.name}.`,
    description,
    apply_url: raw.url,
    apply_mode: 'bridgedesk',
    source: company.method,
    source_key: 'companies',
    source_label: company.name,
    pay_text: raw.payText || null,
    posted_at: raw.postedAt,
    expires_at: raw.expiresAt || null,
    scraped_at: RUN_AT,
    status: 'open',
  };
}

async function scrapeOne(company) {
  const adapter = ADAPTERS[company.method];
  if (!adapter) return { company, ok: false, skipped: true, reason: 'no scrape method set', jobs: [] };
  try {
    const raw = await adapter(company);
    // A few companies keep the ATS feed live but disable the public pages it
    // links to (Belong's jobs.lever.co URLs all 404). Where linkOverride is
    // set, point every job at their working careers site instead of a dead URL.
    const raw2 = company.linkOverride
      ? raw.map((j) => ({ ...j, url: company.linkOverride }))
      : raw;
    const usable = raw2.filter((j) => j && j.title && j.sourceId);
    // Only assistant-type roles belong on this board — a company's full feed
    // is mostly engineering, sales, etc.
    const assistantRoles = usable.filter((j) => isAssistantRole(j.title));
    const detailed = [];
    for (const j of assistantRoles) detailed.push(await fillDescription(j));
    const offshore = detailed
      .map((j) => ({ ...j, offshoreScope: offshoreScope(j.location, j.description) }))
      .filter((j) => j.offshoreScope);
    const dropped = usable.length - offshore.length;
    return { company, ok: true, jobs: offshore.map((j) => normalise(j, company)), dropped, found: usable.length };
  } catch (err) {
    return { company, ok: false, reason: err.message, jobs: [] };
  }
}

/** Jobs from the last successful run, so a failing source does not vanish. */
async function loadPrevious(path) {
  if (!existsSync(path)) return [];
  try {
    const data = JSON.parse(await readFile(path, 'utf8'));
    const jobs = Array.isArray(data) ? data : data.jobs;
    return Array.isArray(jobs) ? jobs : [];
  } catch {
    return [];
  }
}

/* ==========================================================================
   AGGREGATOR SOURCES
   --------------------------------------------------------------------------
   These are public feeds whose publishers explicitly document and invite
   third-party reuse — not a scrape against a site's wishes the way LinkedIn
   or Indeed would be. Each one's own terms ask for the same thing in
   exchange: link back to the original posting and credit the source by
   name. Both happen automatically here — every job's `apply_url` points at
   the original listing on the aggregator, and `source` names it; nothing
   from these feeds is ever presented as if it came from the employer's own
   careers page.

   Unlike a config.js company, one aggregator source spans many different
   employers, so there is no single company.name to normalise() against —
   each job below carries its own employer name straight from the feed.
   ========================================================================== */

/** A handful of RSS <tag>content</tag> pulls — same pattern as sitemap XML
 *  parsing elsewhere in this file, no external XML library needed. */
function xmlTag(block, tag) {
  const m = block.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return m ? m[1].trim() : '';
}

function parseWWRFeed(xml) {
  const jobs = [];
  const items = xml.split('<item>').slice(1);
  for (const raw of items) {
    const rawTitle = toText(xmlTag(raw, 'title'));
    const link = xmlTag(raw, 'link').trim();
    const guid = xmlTag(raw, 'guid').trim() || link;
    if (!rawTitle || !link) continue;

    // WWR titles are always "Company: Role" — the only place the employer
    // name appears anywhere in this feed.
    const sep = rawTitle.indexOf(':');
    if (sep === -1) continue;
    const company = rawTitle.slice(0, sep).trim();
    const title = rawTitle.slice(sep + 1).trim();
    if (!company || !title) continue;

    const region = toText(xmlTag(raw, 'region'));
    const state = toText(xmlTag(raw, 'state'));
    // <country> sometimes carries flag emoji ahead of the name (e.g.
    // "🇺🇸 United States") — decorative, not useful as location text.
    const country = toText(xmlTag(raw, 'country')).replace(/\p{Extended_Pictographic}/gu, '').trim();
    const location = [region, state, country].filter(Boolean).join(', ') || 'Remote';

    const description = toText(xmlTag(raw, 'description'));
    const pubDate = xmlTag(raw, 'pubDate');

    jobs.push({
      sourceId: (guid.split('/').pop() || guid).replace(/[^a-z0-9-]/gi, '').slice(0, 80),
      title, company, location, description,
      url: link,
      postedAt: pubDate ? new Date(pubDate).toISOString() : null,
      ...parseComp(description),
    });
  }
  return jobs;
}

async function scrapeWeWorkRemotely() {
  // "All Other" is where WWR's own category list puts admin/ops/support
  // roles (no dedicated "admin support" category exists on WWR); Management
  // & Finance and Customer Support both surface EA/ops-adjacent postings too.
  // The assistant-role filter re-checks every title regardless — these are
  // just where it's worth looking, not a substitute for that check.
  const FEEDS = [
    'https://weworkremotely.com/remote-jobs.rss',
    'https://weworkremotely.com/categories/all-other-remote-jobs.rss',
    'https://weworkremotely.com/categories/remote-management-and-finance-jobs.rss',
    'https://weworkremotely.com/categories/remote-customer-support-jobs.rss',
  ];
  const byId = new Map();
  const errors = [];
  for (const url of FEEDS) {
    try {
      const res = await get(url, { headers: { Accept: 'application/rss+xml, text/xml, */*' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      for (const j of parseWWRFeed(await res.text())) byId.set(j.sourceId, j);
    } catch (err) { errors.push(url.split('/').pop() + ': ' + err.message); }
  }
  return finishFeed([...byId.values()], errors);
}

/** Some requests failing is partial success. All of them failing is a failure. */
function finishFeed(jobs, errors) {
  if (!jobs.length && errors.length) throw new Error(errors.join('; ').slice(0, 300));
  return Object.assign(jobs, { warning: errors.join('; ').slice(0, 300) || null });
}

/**
 * Pay as the board states it. Annual USD also fills comp_min/comp_max; any
 * other currency or period is kept as text rather than converted, because
 * "$5 an hour" must never show up as a $5,000 salary.
 */
function payOf(min, max, period, currency) {
  const num = (v) => (typeof v === 'number' && v > 0 ? v : null);
  const lo = num(min) ?? num(max), hi = num(max) ?? num(min);
  if (lo == null) return { min: null, max: null, payText: null };
  const unit = { hourly: 'hour', daily: 'day', weekly: 'week', fortnightly: 'two weeks', monthly: 'month', annual: 'year', yearly: 'year' }[
    String(period || 'annual').toLowerCase()] || String(period);
  const cur = currency || 'USD';
  const n = (v) => v.toLocaleString('en-US', { maximumFractionDigits: 2 });
  const annualUsd = unit === 'year' && cur === 'USD' && lo >= 1000;
  return {
    min: annualUsd ? Math.round(lo) : null,
    max: annualUsd ? Math.round(hi) : null,
    payText: `${cur} ${n(lo)}${hi !== lo ? '-' + n(hi) : ''} / ${unit}`,
  };
}

const unixIso = (v) => (Number(v) > 0 ? new Date(Number(v) * 1000).toISOString() : null);
const dateIso = (v) => { const d = v ? new Date(v) : null; return d && !isNaN(d) ? d.toISOString() : null; };

/**
 * Himalayas — free public API that allows display on your own job board.
 * Terms: https://himalayas.app/terms#api. Apply must use applicationLink
 * unchanged, Himalayas is credited, expired jobs come down, and the data is
 * not passed on as a feed. That is why these jobs go to D1 only and never into
 * site/jobs.json, which is a public file in a public repository.
 *
 * country=PH returns roles open to the Philippines, worldwide ones included.
 * HIMALAYAS_API_KEY is optional; a free key raises the request limit.
 */
const HIMALAYAS_SEARCHES = [
  'virtual assistant', 'executive assistant', 'personal assistant', 'administrative assistant',
  'data entry', 'legal assistant', 'paralegal', 'legal intake', 'customer support',
  'customer service representative', 'bookkeeper', 'social media', 'copywriter', 'content writer',
  'sales support', 'appointment setter', 'lead generation', 'recruiter', 'recruitment assistant',
  'training coordinator', 'project coordinator', 'operations assistant',
];
const HIMALAYAS_PAGES = 3;      // 20 jobs a page, newest first

async function scrapeHimalayas() {
  const byId = new Map();
  const errors = [];
  const headers = { 'User-Agent': 'BridgeDesk job board', Accept: 'application/json' };
  if (process.env.HIMALAYAS_API_KEY) headers.Authorization = `Bearer ${process.env.HIMALAYAS_API_KEY}`;

  search: for (const q of HIMALAYAS_SEARCHES) {
    for (let page = 1; page <= HIMALAYAS_PAGES; page++) {
      const url = 'https://himalayas.app/jobs/api/search?' +
        new URLSearchParams({ q, country: 'PH', ai_training: 'hide', sort: 'recent', page });
      try {
        const res = await get(url, { headers });
        // Over the limit: stop here and keep what we have, rather than push on.
        if (res.status === 429) { errors.push(`request limit reached at "${q}"`); break search; }
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const jobs = (await res.json()).jobs;
        if (!Array.isArray(jobs)) throw new Error('no jobs array');
        if (!jobs.length) break;
        for (const j of jobs) {
          if (!j.title || !j.companyName || !j.applicationLink || !j.guid) continue;
          const places = j.locationRestrictions || [];
          byId.set(j.guid, {
            sourceId: String(j.guid).replace(/^https?:\/\/himalayas\.app\/companies\//, ''),
            title: decodeEntities(j.title),
            company: decodeEntities(j.companyName),
            location: !places.length ? 'Worldwide' : places.length > 4 && places.includes('Philippines')
              ? `Philippines + ${places.length - 1} more countries` : places.join(', '),
            description: toText(j.description || j.excerpt || ''),
            url: j.applicationLink,
            employmentType: j.employmentType || null,
            postedAt: unixIso(j.pubDate),
            expiresAt: unixIso(j.expiryDate),
            ...payOf(j.minSalary, j.maxSalary, j.salaryPeriod, j.currency),
          });
        }
      } catch (err) { errors.push(`"${q}": ${err.message}`); break; }
      await sleep(1000);
    }
  }
  return finishFeed([...byId.values()], errors);
}

async function scrapeRemotive() {
  const CATEGORIES = ['customer-support', 'all-others'];
  const jobs = [];
  for (const category of CATEGORIES) {
    const res = await get(`https://remotive.com/api/remote-jobs?category=${category}&limit=100`);
    if (!res.ok) throw new Error('HTTP ' + res.status + ' (' + category + ')');
    const body = await res.json();
    for (const j of Array.isArray(body.jobs) ? body.jobs : []) {
      if (!j.title || !j.company_name || !j.url) continue;
      const description = toText(j.description || '');
      jobs.push({
        sourceId: String(j.id ?? j.url).replace(/[^a-z0-9-]/gi, '').slice(0, 80),
        title: j.title,
        company: j.company_name,
        location: j.candidate_required_location || 'Remote',
        description,
        url: j.url,
        postedAt: j.publication_date ? new Date(j.publication_date).toISOString() : null,
        ...parseComp(j.salary || description),
      });
    }
  }
  return jobs;
}

/** Jobicy — free API. Terms: credit Jobicy and keep Apply on Jobicy's page.
 *  geo=philippines also returns its "APAC" and "Anywhere" roles. */
async function scrapeJobicy() {
  const params = {
    count: 100, geo: 'philippines',
    industry: 'admin-support,supporting,copywriting,hr,seller,legal,accounting-finance,marketing,education,business',
  };
  const byId = new Map();
  const errors = [];
  let cursor = null;
  for (let page = 0; page < 5; page++) {
    try {
      const res = await get('https://jobicy.com/api/jobs?' + new URLSearchParams({ ...params, ...(cursor && { cursor }) }));
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const body = await res.json();
      if (!Array.isArray(body.jobs)) throw new Error('no jobs array');
      for (const j of body.jobs) {
        if (!j.jobTitle || !j.companyName || !j.url) continue;
        const type = Array.isArray(j.jobType) ? j.jobType[0] : j.jobType;
        byId.set(String(j.id ?? j.url), {
          sourceId: String(j.id ?? j.url).replace(/[^a-z0-9-]/gi, '').slice(0, 80),
          title: decodeEntities(j.jobTitle),
          company: decodeEntities(j.companyName),
          location: j.jobGeo || 'Remote',
          description: toText(j.jobDescription || j.jobExcerpt || ''),
          url: j.url,
          employmentType: type || null,
          postedAt: dateIso(j.pubDate),
          expiresAt: dateIso(j.expiryDate),
          ...payOf(j.salaryMin, j.salaryMax, j.salaryPeriod || 'yearly', j.salaryCurrency),
        });
      }
      cursor = body.nextCursor;
      if (!body.hasMore || !cursor) break;
    } catch (err) { errors.push(err.message); break; }
    await sleep(1000);
  }
  return finishFeed([...byId.values()], errors);
}

const AGGREGATORS = {
  himalayas: { label: 'Himalayas', fetch: scrapeHimalayas, d1Only: true },
  weworkremotely: { label: 'We Work Remotely', fetch: scrapeWeWorkRemotely },
  // Off: Remotive's terms forbid using its listings to collect sign-ups, and
  // the site now has trainee accounts. Remove `off` only with their agreement.
  remotive: { label: 'Remotive', fetch: scrapeRemotive, off: true },
  jobicy: { label: 'Jobicy', fetch: scrapeJobicy },
};

/** Same shape as normalise(), but keyed off the job's own company name
 *  rather than a config.js entry — one aggregator source spans many
 *  employers, so there is no single company to normalise against. */
function normaliseAggregatorJob(raw, sourceKey, sourceLabel) {
  const category = categorise(raw.title);
  return {
    id: `agg:${sourceKey}:${raw.sourceId}`,
    hub: category === 'Legal Assistant' ? 'legal' : 'business',
    title: String(raw.title).trim(),
    company: raw.company,
    company_id: `agg:${sourceKey}`,
    priority: false,
    category,
    role_group: groupOf(category),
    segment: sourceLabel,
    level: levelOf(raw.title),
    location: String(raw.location || 'Remote').trim(),
    work_arrangement: 'remote',
    offshore_eligible: true,
    offshore_scope: raw.offshoreScope,
    employment_type: raw.employmentType || (/intern/i.test(raw.title) ? 'contract' : 'full-time'),
    comp_min: raw.min ?? null,
    comp_max: raw.max ?? null,
    summary: summarise(raw.description) || `${raw.title} at ${raw.company}.`,
    description: raw.description || '',
    // The boards' terms require Apply to open their own page, never our form.
    apply_url: raw.url,
    apply_mode: 'external',
    source: sourceLabel,
    source_key: sourceKey,
    source_label: sourceLabel,
    pay_text: raw.payText || null,
    posted_at: raw.postedAt,
    expires_at: raw.expiresAt || null,
    scraped_at: RUN_AT,
    status: 'open',
  };
}

async function scrapeAggregator(key) {
  const agg = AGGREGATORS[key];
  try {
    const raw = await agg.fetch();
    const usable = raw.filter((j) => j && j.title && j.company && j.sourceId);
    const assistantRoles = usable.filter((j) => isAssistantRole(j.title));
    const offshore = assistantRoles
      .map((j) => ({ ...j, offshoreScope: offshoreScope(j.location, j.description, true) }))
      .filter((j) => j.offshoreScope);
    const dropped = usable.length - offshore.length;
    return {
      key, label: agg.label, ok: true, dropped, found: raw.length, warning: raw.warning || null,
      jobs: offshore.map((j) => normaliseAggregatorJob(j, key, agg.label)),
    };
  } catch (err) {
    return { key, label: agg.label, ok: false, reason: err.message, jobs: [] };
  }
}

const targets = COMPANIES
  .filter((c) => c.active !== false)
  .filter((c) => (args.hub ? c.hub === args.hub : true))
  .filter((c) => (args.only ? c.id === args.only : true));

const ready = targets.filter((c) => c.method);
const pending = targets.filter((c) => !c.method);

console.log(`Scraping ${ready.length} companies` +
  (pending.length ? `, skipping ${pending.length} with no method set` : '') + '\n');

const results = [];
for (let i = 0; i < ready.length; i += CONCURRENCY) {
  const batch = await Promise.all(ready.slice(i, i + CONCURRENCY).map(scrapeOne));
  for (const r of batch) {
    const label = r.company.name.padEnd(30).slice(0, 30);
    console.log(r.ok
      ? `  ok    ${label} ${r.jobs.length} role${r.jobs.length === 1 ? '' : 's'}` +
        (r.dropped ? `  (${r.dropped} not assistant-type/not remote offshore)` : '')
      : `  FAIL  ${label} ${r.reason}`);
  }
  results.push(...batch);
  if (i + CONCURRENCY < ready.length) await sleep(DELAY_MS);
}

const okResults = results.filter((r) => r.ok);
const failed = results.filter((r) => !r.ok && !r.skipped);
const failedIds0 = new Set(failed.map((r) => r.company.id));

// Aggregator sources (Himalayas, We Work Remotely, Jobicy) run once per scrape,
// independent of which company `--hub`/`--only` narrowed to — they aren't
// config.js companies, so those flags don't apply to them. Skipped entirely
// under `--only`, since that flag means "debug one specific company's ATS
// integration," not a general scrape.
let aggregatorResults = [];
if (!args.only) {
  const keys = Object.keys(AGGREGATORS).filter((k) => !AGGREGATORS[k].off);
  console.log(`\nAggregators: ${keys.length} sources`);
  for (const key of keys) {
    const r = await scrapeAggregator(key);
    aggregatorResults.push(r);
    const label = r.label.padEnd(30).slice(0, 30);
    console.log(r.ok
      ? `  ok    ${label} ${r.jobs.length} role${r.jobs.length === 1 ? '' : 's'}` +
        (r.dropped ? `  (${r.dropped} not assistant-type/not remote offshore)` : '')
      : `  FAIL  ${label} ${r.reason}`);
    if (r.warning) console.log(`        partial: ${r.warning}`);
    await sleep(DELAY_MS);
  }
  // `--hub=` narrows aggregator jobs same as it narrows companies — each job
  // already carries its own hub from categorise(), computed in
  // normaliseAggregatorJob().
  if (args.hub) {
    aggregatorResults = aggregatorResults.map((r) => ({ ...r, jobs: r.jobs.filter((j) => j.hub === args.hub) }));
  }
}
const aggregatorOk = aggregatorResults.filter((r) => r.ok);
const aggregatorFresh = aggregatorOk.flatMap((r) => r.jobs);

const fresh = [...okResults.flatMap((r) => r.jobs), ...aggregatorFresh];

// Carry over jobs from sources that failed this run. A scrape failure is not
// evidence that a company stopped hiring, and dropping them would make the
// board look like the market emptied out.
// Anything this run did not freshly produce is carried over from the previous
// feed. Two distinct cases, and missing the second one is what made
// `--hub=business` followed by `--hub=legal` show only Legal Support:
//
//   1. a company that FAILED this run — a scrape failure is not evidence that
//      a company stopped hiring
//   2. a company that was OUT OF SCOPE this run — `--hub=`, `--only=` and
//      `active:false` all narrow the target list, and those companies' roles
//      must survive untouched
//
// The same logic extends to aggregator sources: a source id
// (`agg:weworkremotely` etc.) only enters scrapedIds once that source
// succeeds this run, so a transient aggregator failure carries its previous
// jobs forward exactly like a failed company does, instead of the feed
// silently losing that whole source until the next successful run.
// In short: a scrape updates the companies it covered and leaves the rest alone.
const scrapedIds = new Set([
  ...okResults.map((r) => r.company.id),
  ...aggregatorOk.map((r) => `agg:${r.key}`),
]);
const previous = await loadPrevious(OUT);
// Carried rows go through the same filter, so roles saved under older, looser
// rules do not linger on the board.
const carried = previous
  .filter((j) => !scrapedIds.has(j.company_id))
  .filter((j) => !(String(j.company_id).startsWith('agg:') && AGGREGATORS[j.company_id.slice(4)]?.off))
  .map((j) => ({
    ...j,
    work_arrangement: 'remote',
    offshore_eligible: true,
    // Rows saved before these fields existed still need them.
    category: categorise(j.title),
    role_group: groupOf(categorise(j.title)),
    apply_mode: String(j.company_id).startsWith('agg:') ? 'external' : 'bridgedesk',
    source_label: j.source_label || (String(j.company_id).startsWith('agg:') ? j.source : j.company),
    offshore_scope: offshoreScope(j.location, j.description, String(j.company_id).startsWith('agg:')),
  }))
  .filter((j) => j.offshore_scope);

const outOfScope = carried.filter((j) => !failedIds0.has(j.company_id)).length;
const fromFailed = carried.length - outOfScope;

const all = [...fresh, ...carried];

console.log('\n' + '-'.repeat(60));
const droppedTotal = okResults.reduce((n, r) => n + (r.dropped || 0), 0);
console.log(`scraped   ${fresh.length} roles from ${okResults.length} sources`);
if (droppedTotal) console.log(`filtered  ${droppedTotal} roles (not assistant-type or not remote offshore)`);
if (fromFailed) console.log(`carried   ${fromFailed} roles from ${failed.length} failed source(s)`);
if (outOfScope) console.log(`kept      ${outOfScope} roles from companies not in this run`);
if (pending.length) console.log(`skipped   ${pending.length} companies with no method — run scripts/detect-ats.js`);
if (failed.length) {
  console.log(`\nfailed ${failed.length}:`);
  failed.forEach((r) => console.log(`  ${r.company.name.padEnd(30).slice(0, 30)} ${r.reason}`));
}

// A priority company failing empties the hub it anchors, so say so loudly
// rather than leaving it as one line among forty.
const priorityFailed = failed.filter((r) => r.company.priority);
if (priorityFailed.length) {
  console.log('\n' + '!'.repeat(60));
  console.log('PRIORITY COMPANIES FAILED — the board will look empty without these:');
  priorityFailed.forEach((r) => console.log(`  ${r.company.name}: ${r.reason}`));
  console.log('!'.repeat(60));
}

// Per-hub totals, so "no OpCo roles" is visible in the log rather than only
// on the live site.
for (const h of ['business', 'legal']) {
  const n = all.filter((j) => j.hub === h).length;
  const src = new Set(all.filter((j) => j.hub === h).map((j) => j.company)).size;
  console.log(`${h.padEnd(9)} ${String(n).padStart(4)} roles from ${src} companies`);
  if (n === 0) console.log(`          ^ nothing for the ${h} hub — check the failures above`);
}

// Refuse to publish an empty feed. Better to leave yesterday's file in place
// than to replace a working board with nothing.
if (!all.length) {
  console.error('\nNo jobs collected — refusing to write an empty feed.');
  process.exit(1);
}

if (args.dry) {
  console.log('\ndry run — nothing written');
  process.exit(0);
}

// Every source failing is an outage, not a quiet day. The feed still holds
// carried-over roles so the board keeps working, but the run is marked failed
// so GitHub emails you instead of the problem going unnoticed for weeks.
const totalFailure = ready.length > 0 && okResults.length === 0;

// Every job's id is `method:company_id:sourceId` (see normalise()), which is
// stable across runs and unique per posting. `all` shouldn't contain
// duplicates — fresh jobs come from companies scrapedIds covers, carried jobs
// explicitly exclude those companies — but a dedupe pass costs nothing and
// means a config or carry-over bug produces a missing row, never a repeated
// one on the board.
const byId = new Map();
for (const j of all.sort((a, b) => (b.posted_at || '').localeCompare(a.posted_at || ''))) {
  if (!byId.has(j.id)) byId.set(j.id, j);
}

// One job often appears on several boards. Keep the employer's own posting if
// there is one, otherwise the best-ranked board.
const SOURCE_RANK = { companies: 1, himalayas: 2, weworkremotely: 3, jobicy: 4 };
const rankOf = (j) => SOURCE_RANK[j.source_key] || 5;
const dedupeKey = (j) => `${j.title}|${j.company}`.toLowerCase().normalize('NFKD').replace(/[^a-z0-9|]+/g, '');
const byKey = new Map();
for (const j of byId.values()) {
  const kept = byKey.get(dedupeKey(j));
  if (!kept || rankOf(j) < rankOf(kept)) byKey.set(dedupeKey(j), j);
}
const deduped = [...byKey.values()].sort((a, b) => (b.posted_at || '').localeCompare(a.posted_at || ''));

// The board shows at most 100 open roles at a time, freshest first (the sort
// above already ran before deduping). This caps payload size and keeps the
// front end's 10-tabs-of-10 layout exact. Anything beyond 100 simply hasn't
// surfaced yet — it isn't dropped from the source of truth, since tomorrow's
// run re-derives the full set from each company's live feed rather than from
// today's file, so a role that ages out of the 100 today can reappear once
// older roles close.
// Leads are taken before the board's cap, so none are lost to it.
const leads = deduped.filter((j) => leadCategory(j.title));
await writeFile('leads.sql', leadsSql(leads));
console.log(`\nwrote leads.sql — ${leads.length} assistant leads`);

// Everything collected this run, for the jobs table. Carried-over rows are left
// out: D1 already has them, and re-sending them would fake a fresh sighting.
const freshIds = new Set(fresh.map((j) => j.id));
const forD1 = deduped.filter((j) => freshIds.has(j.id));
await writeFile('jobs.sql', jobsSql(forD1));
console.log(`wrote jobs.sql — ${forD1.length} jobs for the database`);

const MAX_PUBLISHED = 100;
const publishable = deduped.filter((j) => !AGGREGATORS[j.source_key]?.d1Only);
const published = publishable.slice(0, MAX_PUBLISHED);
if (publishable.length > MAX_PUBLISHED) {
  console.log(`\ncapped   ${publishable.length} open roles down to ${MAX_PUBLISHED} for the board`);
}

const feed = {
  generated_at: new Date().toISOString(),
  count: published.length,
  total_open: publishable.length,
  sources_ok: okResults.length,
  sources_failed: failed.length,
  jobs: published,
};

await writeFile(OUT, JSON.stringify(feed, null, 2) + '\n');
console.log(`\nwrote ${OUT} — ${published.length} roles`);

/* No history-sync step here — this build only writes the daily feed to
   site/jobs.json. If you want a historical record of postings over time,
   add a `job_history` table to schema.sql and a matching endpoint in
   worker.js, then reintroduce a sync step here. */

if (totalFailure) {
  console.error('\nEvery source failed. The feed kept its previous roles, but this needs looking at.');
  process.exit(1);
}

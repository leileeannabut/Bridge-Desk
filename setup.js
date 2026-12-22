/**
 * setup.js — the site looks after its own database
 * ---------------------------------------------------------------------------
 *   GET  /api/setup/status    what the database has and still needs     (public, no data)
 *   POST /api/setup/migrate   add whatever is missing                   (scrape workflow)
 *   POST /api/setup/jobs      store a batch of scraped jobs             (scrape workflow)
 *
 * No passwords or API tokens. The scrape workflow asks GitHub for a signed,
 * short-lived token that says "I am scrape.yml on main in Bridge-Desk", and the
 * signature is checked here against GitHub's public keys.
 *
 * This database is shared with The Virtual Circle, so BridgeDesk's newer tables
 * all start with bd_. Never touch a table that is not in schema.sql.
 *
 * The upgrade only adds tables and columns. If an existing table is missing
 * something it cannot safely add, it stops before changing anything.
 */
import schema from './schema.sql';
import { reply, inMs, DAY } from './shared.js';
import { retryQuota } from './submissions.js';

const REPO = 'leileeannabut/bridge-desk';
const REPO_ID = '1342022270';     // stays the same repo even if the name is ever reused
const WORKFLOW = `${REPO}/.github/workflows/scrape.yml@refs/heads/main`;
const ISSUER = 'https://token.actions.githubusercontent.com';

// Columns that may be added to a table that already exists.
const ADDABLE = {
  pool_candidates: { ai_review_score: 'integer', ai_review_summary: 'text', ai_reviewed_at: 'text' },
  // The live tables came from an earlier build. Without the first three, every
  // application sent through the site's form fails to save.
  applications: { name: 'text', resume_url: 'text', cover_note: 'text' },
  job_clicks: { created_at: 'text' },
  outreach_contacts: { ref: 'text' },
  outreach_unsubscribes: { created_at: 'text' },
};

/* ---------- reading table definitions ---------- */
const stripComments = (sql) => sql.replace(/--[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');

/** Column names from a "create table" statement. */
export function columnsOf(createSql) {
  const sql = stripComments(createSql);
  const parts = [''];
  let depth = 0, quote = '';
  for (const ch of sql.slice(sql.indexOf('(') + 1, sql.lastIndexOf(')'))) {
    if (quote) { if (ch === quote) quote = ''; }
    else if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && !depth) { parts.push(''); continue; }
    parts[parts.length - 1] += ch;
  }
  return parts.map((p) => p.trim().match(/^["'`[]?(\w+)/)?.[1]?.toLowerCase())
    .filter((w) => w && !['unique', 'primary', 'check', 'foreign', 'constraint'].includes(w));
}

const STATEMENTS = stripComments(schema).split(';').map((s) => s.trim()).filter(Boolean).map((sql) => {
  const m = sql.match(/^create (table|index) if not exists (\w+)/i);
  return { sql, type: m?.[1].toLowerCase() || 'data', name: m?.[2] };
});

async function plan(env) {
  const { results } = await env.DB.prepare("select type, name, sql from sqlite_master where type in ('table','index')").all();
  const have = new Set(results.map((r) => r.name));
  const live = Object.fromEntries(results.filter((r) => r.type === 'table' && r.sql).map((r) => [r.name, columnsOf(r.sql)]));

  const conflicts = [], run = [], newTables = [];
  for (const s of STATEMENTS) {
    if (s.type === 'table' && live[s.name]) {
      const missing = columnsOf(s.sql).filter((c) => !live[s.name].includes(c) && !ADDABLE[s.name]?.[c]);
      if (missing.length) conflicts.push(`${s.name}: ${missing.join(', ')}`);
    } else if (s.type === 'data' || !have.has(s.name)) {
      if (s.type === 'table') newTables.push(s.name);
      run.push(s.sql);
    }
  }
  const newColumns = [];
  for (const [table, cols] of Object.entries(ADDABLE)) {
    const created = STATEMENTS.find((s) => s.type === 'table' && s.name === table);
    const now = live[table] || columnsOf(created.sql);
    for (const [col, type] of Object.entries(cols)) {
      if (!now.includes(col)) { newColumns.push(`${table}.${col}`); run.push(`alter table ${table} add column ${col} ${type}`); }
    }
  }
  return { ready: !newTables.length && !newColumns.length && !conflicts.length, newTables, newColumns, conflicts, run };
}

async function migrate(env) {
  const p = await plan(env);
  if (p.conflicts.length) return reply({ error: 'Stopped, nothing changed. Existing tables do not match: ' + p.conflicts.join('; ') }, 409);
  // A batch is one transaction: either all of it happens or none of it.
  await env.DB.batch(p.run.map((sql) => env.DB.prepare(sql)));
  const after = await plan(env);
  return reply({ ok: after.ready, added_tables: p.newTables, added_columns: p.newColumns }, after.ready ? 200 : 500);
}

/* ---------- storing jobs ---------- */
const JOB_COLUMNS = ['job_id', 'source_key', 'source_label', 'source_rank', 'company_id', 'title', 'company', 'category',
  'role_group', 'hub', 'segment', 'level', 'location', 'offshore_scope', 'employment_type', 'comp_min', 'comp_max',
  'pay_text', 'summary', 'description', 'apply_url', 'apply_mode', 'dedupe_key', 'posted_at', 'expires_at',
  'first_seen_at', 'last_seen_at'];
const LEAD_COLUMNS = ['job_id', 'title', 'company', 'category', 'location', 'offshore_scope', 'comp_min', 'comp_max',
  'summary', 'description', 'apply_url', 'source', 'posted_at', 'last_seen_at'];

/** One statement stores a whole batch, which keeps within D1's free limits. */
function upsert(env, table, columns, keep, rows, extra = '') {
  const update = columns.filter((c) => !keep.includes(c)).map((c) => `${c}=excluded.${c}`).join(', ') + extra;
  return env.DB.prepare(
    `insert into ${table} (${columns.join(', ')}) select ${columns.map((c) => `json_extract(value, '$.${c}')`).join(', ')}
     from json_each(?1) where true on conflict(job_id) do update set ${update}`
  ).bind(JSON.stringify(rows));
}

export async function storeJobs(body, env) {
  const jobs = (Array.isArray(body.jobs) ? body.jobs : []).filter((j) => j.job_id && j.title && /^https?:\/\//i.test(j.apply_url || ''));
  // The live job_leads table was made for VA roles and refuses any other category.
  const leads = (Array.isArray(body.leads) ? body.leads : []).filter((l) => l.category === 'Virtual Assistant');
  const steps = [];
  if (jobs.length) steps.push(upsert(env, 'bd_jobs', JOB_COLUMNS, ['job_id', 'first_seen_at'], jobs, ", status='open', closed_at=null"));
  if (leads.length) steps.push(upsert(env, 'job_leads', LEAD_COLUMNS, ['job_id'], leads));

  // The last batch carries the run summary and closes what has gone.
  if (body.finish) {
    const { run_at: at, rules_since: rulesSince = '', read_ok: readOk = [], runs = [] } = body.finish;
    const close = "update bd_jobs set status='closed', closed_at=?1 where status='open'";
    steps.push(
      // The company was read, and the job was not there any more.
      env.DB.prepare(`${close} and source_key='companies' and last_seen_at < ?1 and company_id in (select value from json_each(?2))`).bind(at, JSON.stringify(readOk)),
      env.DB.prepare(`${close} and expires_at < ?1`).bind(at),
      // Boards only show recent posts, so absence alone means nothing for 14 days.
      env.DB.prepare(`${close} and source_key <> 'employers' and last_seen_at < ?2`).bind(at, new Date(Date.parse(at) - 14 * DAY).toISOString()),
      // Stored under older, looser rules (RULES_SINCE in filter.js) and not taken again since.
      env.DB.prepare(`${close} and source_key <> 'employers' and last_seen_at < ?2`).bind(at, String(rulesSince)),
      // The same job already stored from a better source.
      env.DB.prepare(`${close} and source_key <> 'employers' and exists (select 1 from bd_jobs d where d.dedupe_key = bd_jobs.dedupe_key and d.status='open'
        and (d.source_rank < bd_jobs.source_rank or (d.source_rank = bd_jobs.source_rank and d.last_seen_at > bd_jobs.last_seen_at)))`).bind(at),
      env.DB.prepare(`insert into bd_sources (source_key, label, last_run_at, last_status, last_error, last_kept)
        select json_extract(value,'$.key'), json_extract(value,'$.label'), ?2, json_extract(value,'$.status'), json_extract(value,'$.error'), json_extract(value,'$.kept')
        from json_each(?1) where true on conflict(source_key) do update set last_run_at=excluded.last_run_at, last_status=excluded.last_status,
        last_error=excluded.last_error, last_kept=excluded.last_kept`).bind(JSON.stringify(runs), at),
      env.DB.prepare(`insert into bd_scrape_runs (source_key, run_at, status, found, kept, error)
        select json_extract(value,'$.key'), ?2, json_extract(value,'$.status'), json_extract(value,'$.found'), json_extract(value,'$.kept'), json_extract(value,'$.error')
        from json_each(?1)`).bind(JSON.stringify(runs), at),
    );
  }
  if (steps.length) await env.DB.batch(steps);
  if (body.finish) { try { await retryQuota(env); } catch (err) { console.error('retry', err.message); } }
  return reply({ ok: true, stored: jobs.length });
}

/* ---------- is this really our workflow? ---------- */
const fromB64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

export async function isOurWorkflow(request) {
  try {
    const token = (request.headers.get('authorization') || '').replace(/^Bearer /, '');
    const [h, p, sig] = token.split('.');
    const header = JSON.parse(new TextDecoder().decode(fromB64(h)));
    const claims = JSON.parse(new TextDecoder().decode(fromB64(p)));
    const now = Date.now() / 1000;
    if (header.alg !== 'RS256' || claims.iss !== ISSUER || claims.aud !== 'bridgedesk') return false;
    if (!(claims.exp > now) || claims.nbf > now + 60) return false;
    if (String(claims.repository).toLowerCase() !== REPO || String(claims.workflow_ref).toLowerCase() !== WORKFLOW
      || String(claims.repository_id) !== REPO_ID) return false;

    const { keys } = await (await fetch(`${ISSUER}/.well-known/jwks`)).json();
    const jwk = keys.find((k) => k.kid === header.kid);
    if (!jwk) return false;
    const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e },
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    return await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, fromB64(sig), new TextEncoder().encode(`${h}.${p}`));
  } catch { return false; }
}

/** Returns null when the path is not one of ours. */
export async function setupRoutes(request, env) {
  const { pathname } = new URL(request.url);
  if (!pathname.startsWith('/api/setup/')) return null;
  const route = `${request.method} ${pathname}`;
  if (!env.DB) return reply({ error: 'No database configured.' }, 503);
  try {
    if (route === 'GET /api/setup/status') {
      const { ready, newTables, newColumns, conflicts } = await plan(env);
      return reply({ version: 1, ready, new_tables: newTables, new_columns: newColumns, conflicts });
    }
    if (route !== 'POST /api/setup/migrate' && route !== 'POST /api/setup/jobs') return reply({ error: 'Not found.' }, 404);
    if (!await isOurWorkflow(request)) return reply({ error: 'Only the scrape workflow can do this.' }, 401);
    return route.endsWith('migrate') ? await migrate(env) : await storeJobs(await request.json(), env);
  } catch (err) {
    console.error(route, err.message);
    return reply({ error: err.message.slice(0, 300) }, 500);
  }
}

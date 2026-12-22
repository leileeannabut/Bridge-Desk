/**
 * trainees.js — job board from D1, trainee sign-in, tracker and matches
 * ---------------------------------------------------------------------------
 *   GET  /api/jobs               every open job, without descriptions   (public)
 *   GET  /api/job?id=            one job with its description           (public)
 *   POST /api/auth/request       email a sign-in link                   (public)
 *   POST /api/auth/verify        trade the link for a session           (public)
 *   POST /api/auth/logout        end the session
 *   GET  /api/me                 profile                                (trainee)
 *   POST /api/me                 save profile                           (trainee)
 *   GET  /api/me/saved           tracker                                (trainee)
 *   POST /api/me/saved           save a job, or change its stage/notes  (trainee)
 *   POST /api/me/unsave          remove a job from the tracker          (trainee)
 *   GET  /api/me/matches         suggested jobs with reasons            (trainee)
 *   POST /api/me/dismiss         hide one suggestion                    (trainee)
 *   CV upload, checking and forwarding are in submissions.js
 *   GET/POST /api/admin/sources  see sources, turn one on or off        (admin)
 *   GET/POST /api/admin/trainees see trainees, block or unblock         (admin)
 */
import { ROLE_GROUPS } from './roles.js';
import { reply, text, inMs, isEmail, MIN, HOUR, DAY } from './shared.js';
import { mailProvider, sendMail, SIGN_IN_RESERVE } from './mail.js';
import { sha256, randomToken } from './sso.js';
import { submissionRoutes } from './submissions.js';

const LINK_MINUTES = 15;
const SESSION_DAYS = 30;
const MATCH_HOURS = 6;
const STAGES = ['saved', 'applied', 'interview', 'hired', 'rejected'];

async function readBody(request) {
  try { const b = await request.json(); return b && typeof b === 'object' ? b : {}; } catch { return {}; }
}

/* ==========================================================================
   JOBS
   ========================================================================== */
const VISIBLE = `j.status = 'open' and (j.expires_at is null or j.expires_at > ?1)
  and not exists (select 1 from bd_sources s where s.source_key = j.source_key and s.enabled = 0)`;

async function listJobs(request, env, ctx) {
  // Same answer for everyone, so it is cached for five minutes. That keeps a
  // busy day well inside D1's free daily read allowance.
  const cache = globalThis.caches?.default;
  const key = new Request(new URL('/api/jobs', request.url).href);
  const hit = await cache?.match(key);
  if (hit) return hit;

  const { results } = await env.DB.prepare(
    `select j.job_id as id, j.title, j.company, j.category, j.role_group, j.level, j.location, j.employment_type,
            j.comp_min, j.comp_max, j.pay_text, j.apply_url, j.apply_mode, j.source_key, j.source_label,
            j.posted_at, j.last_seen_at
     from bd_jobs j where ${VISIBLE} order by j.posted_at desc limit 1000`
  ).bind(new Date().toISOString()).all();

  const updated = results.reduce((m, j) => (j.last_seen_at > m ? j.last_seen_at : m), '');
  const res = reply({ generated_at: updated || null, groups: ROLE_GROUPS, jobs: results }, 200,
    { 'cache-control': 'public, max-age=300' });
  if (cache && results.length) ctx?.waitUntil(cache.put(key, res.clone()));
  return res;
}

async function getJob(request, env) {
  const id = new URL(request.url).searchParams.get('id') || '';
  const job = await env.DB.prepare(
    `select j.job_id as id, j.title, j.company, j.category, j.role_group, j.location, j.pay_text, j.summary,
            j.description, j.apply_url, j.apply_mode, j.source_key, j.source_label
     from bd_jobs j where ${VISIBLE} and j.job_id = ?2`
  ).bind(new Date().toISOString(), id).first();
  return job ? reply({ job }) : reply({ error: 'This job is no longer open.' }, 404);
}

/* ==========================================================================
   SIGN-IN BY EMAILED LINK
   ========================================================================== */
async function requestLink(request, env) {
  if (!mailProvider(env)) {
    return reply({ error: 'Sign-in emails are not switched on yet. Please ask your BridgeDesk trainer for a sign-in link.' }, 503);
  }
  const email = text((await readBody(request)).email, 200)?.toLowerCase();
  if (!isEmail(email)) {
    return reply({ error: 'Please enter a valid email address.' }, 400);
  }

  // Limits stop this form being used to flood someone's inbox.
  const ipHash = await sha256('bd:' + (request.headers.get('cf-connecting-ip') || 'unknown'));
  const recent = await env.DB.prepare(
    `select (select count(*) from bd_login_tokens where email = ?1 and created_at > ?2 and ip_hash <> 'admin') as by_email,
            (select count(*) from bd_login_tokens where ip_hash = ?3 and created_at > ?4) as by_ip`
  ).bind(email, inMs(-15 * MIN), ipHash, inMs(-HOUR)).first();
  if (recent.by_email >= 3 || recent.by_ip >= 20) {
    return reply({ error: 'Too many sign-in links requested. Please wait 15 minutes, then try again.' }, 429);
  }

  const done = reply({ ok: true });
  const blocked = await env.DB.prepare("select 1 from bd_trainees where email = ?1 and status = 'blocked'").bind(email).first();
  if (blocked) return done;    // same answer as anyone else gets

  const token = randomToken();
  const hash = await sha256(token);
  await env.DB.batch([
    env.DB.prepare('delete from bd_login_tokens where expires_at < ?1').bind(inMs(-HOUR)),
    env.DB.prepare('delete from bd_sessions where expires_at < ?1').bind(inMs(0)),
    env.DB.prepare('insert into bd_login_tokens (token_hash, email, ip_hash, created_at, expires_at) values (?1,?2,?3,?4,?5)')
      .bind(hash, email, ipHash, inMs(0), inMs(LINK_MINUTES * MIN)),
  ]);

  // The token sits after '#', so it never reaches server logs.
  const site = String(env.SITE_URL || new URL(request.url).origin).replace(/\/+$/, '');
  const link = `${site}/trainee.html#signin=${token}`;
  const sent = await sendMail(env, {
    to: email, reserve: SIGN_IN_RESERVE, subject: 'Your BridgeDesk sign-in link',
    text: `Hi,\n\nOpen this link to sign in to BridgeDesk:\n${link}\n\nIt works once and expires in ${LINK_MINUTES} minutes. If you didn't ask for it, you can ignore this email.\n\nBridgeDesk`,
    html: `<div style="font-family:Arial,sans-serif;font-size:16px;color:#16214F;line-height:1.5"><p>Hi,</p><p>Use this button to sign in to BridgeDesk.</p><p><a href="${link}" style="display:inline-block;background:#2545D3;color:#fff;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:10px">Sign in</a></p><p>It works once and expires in ${LINK_MINUTES} minutes. If you didn't ask for it, you can ignore this email.</p><p>BridgeDesk</p></div>`,
  });
  if (!sent.ok) {
    console.error('sign-in email failed:', sent.error);
    await env.DB.prepare('delete from bd_login_tokens where token_hash = ?1').bind(hash).run();
    return reply({ error: sent.quota ? 'We have sent all the emails we can today. Please ask your BridgeDesk trainer for a sign-in link.' : 'We could not send the email just now. Please try again in a few minutes.' }, 502);
  }
  return done;
}

/** A link the admin sends by hand, for before sign-in emails are set up. */
async function adminSignInLink(request, body, env) {
  const email = text(body.email, 200)?.toLowerCase();
  if (!isEmail(email)) return reply({ error: 'Please enter a valid email address.' }, 400);
  const token = randomToken();
  await env.DB.prepare("insert into bd_login_tokens (token_hash, email, ip_hash, created_at, expires_at) values (?1,?2,'admin',?3,?4)")
    .bind(await sha256(token), email, inMs(0), inMs(DAY)).run();
  const site = String(env.SITE_URL || new URL(request.url).origin).replace(/\/+$/, '');
  return reply({ link: `${site}/trainee.html#signin=${token}` });
}

async function adminMailTest(body, env) {
  const to = text(body.email, 200);
  if (!isEmail(to)) return reply({ error: 'Please enter the email address to test with.' }, 400);
  const r = await sendMail(env, { to, subject: 'BridgeDesk test email', text: 'BridgeDesk can send email. Sign-in links and CVs will go out from this address.' });
  return r.ok ? reply({ ok: true }) : reply({ error: r.error }, 502);
}

async function verifyLink(request, env) {
  const token = text((await readBody(request)).token, 100);
  const now = inMs(0);
  // One statement both checks and spends the link, so it cannot be used twice.
  const row = token && await env.DB.prepare(
    `update bd_login_tokens set used_at = ?1
     where token_hash = ?2 and used_at is null and expires_at > ?1 returning email`
  ).bind(now, await sha256(token)).first();
  if (!row) return reply({ error: 'This link has expired or was already used. Please request a new one.' }, 400);

  await env.DB.prepare('insert into bd_trainees (email) values (?1) on conflict(email) do nothing').bind(row.email).run();
  let me = await env.DB.prepare('select * from bd_trainees where email = ?1').bind(row.email).first();
  if (me.status !== 'active') return reply({ error: 'This account is not active. Please contact BridgeDesk.' }, 403);

  // Opening the link proves they own the address, so it is safe to connect
  // their existing talent-pool profile and fill in what they left blank.
  if (!me.pool_candidate_id) {
    const pool = await env.DB.prepare(
      'select id, name, category, skills, years_experience, timezone_overlap from pool_candidates where lower(email) = ?1 order by id desc limit 1'
    ).bind(row.email).first();
    if (pool) {
      const group = groupFromPool(pool.category);
      await env.DB.prepare(
        `update bd_trainees set pool_candidate_id = ?1, name = coalesce(name, ?2), skills = coalesce(skills, ?3),
           years_experience = coalesce(years_experience, ?4), timezone_overlap = coalesce(timezone_overlap, ?5),
           preferred_groups = case when preferred_groups = '[]' then ?6 else preferred_groups end where id = ?7`
      ).bind(pool.id, pool.name, pool.skills, pool.years_experience, pool.timezone_overlap,
        JSON.stringify(group ? [group] : []), me.id).run();
    }
  }

  return reply({ ok: true }, 200, { 'set-cookie': await newSession(env, me.id) });
}

/** Starts a session and returns its cookie, or null when the account is not active. */
export async function newSession(env, traineeId) {
  const now = inMs(0);
  const me = await env.DB.prepare("select id from bd_trainees where id = ?1 and status = 'active'").bind(traineeId).first();
  if (!me) return null;
  const session = randomToken();
  await env.DB.batch([
    env.DB.prepare('update bd_trainees set last_login_at = ?1 where id = ?2').bind(now, me.id),
    env.DB.prepare('insert into bd_sessions (token_hash, trainee_id, created_at, expires_at) values (?1,?2,?3,?4)')
      .bind(await sha256(session), me.id, now, inMs(SESSION_DAYS * DAY)),
  ]);
  return cookie(session, SESSION_DAYS * 86400);
}

const groupFromPool = (category) => ({
  'Virtual Assistant': 'VA & Data Entry', 'Executive Assistant': 'Executive & Personal Assistant',
  'Personal Assistant': 'Executive & Personal Assistant', 'Legal Assistant': 'Legal',
}[category] || null);

const cookie = (value, age) => `bd_trainee=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${age}`;
const sessionToken = (request) => (request.headers.get('cookie') || '').match(/(?:^|;\s*)bd_trainee=([\w-]+)/)?.[1];

export async function currentTrainee(request, env) {
  const token = sessionToken(request);
  if (!token) return null;
  return env.DB.prepare(
    `select t.* from bd_sessions s join bd_trainees t on t.id = s.trainee_id
     where s.token_hash = ?1 and s.expires_at > ?2 and t.status = 'active'`
  ).bind(await sha256(token), inMs(0)).first();
}

async function logout(request, env) {
  const token = sessionToken(request);
  if (token) await env.DB.prepare('delete from bd_sessions where token_hash = ?1').bind(await sha256(token)).run();
  return reply({ ok: true }, 200, { 'set-cookie': cookie('', 0) });
}

/* ==========================================================================
   PROFILE AND TRACKER
   ========================================================================== */
const groupsOf = (me) => { try { return JSON.parse(me.preferred_groups) || []; } catch { return []; } };

function getProfile(me) {
  return reply({
    email: me.email, name: me.name, skills: me.skills, years_experience: me.years_experience,
    timezone_overlap: me.timezone_overlap, preferred_groups: groupsOf(me),
    in_pool: Boolean(me.pool_candidate_id), groups: ROLE_GROUPS,
  });
}

async function saveProfile(me, body, env) {
  const groups = Array.isArray(body.preferred_groups) ? ROLE_GROUPS.filter((g) => body.preferred_groups.includes(g)) : [];
  await env.DB.prepare(
    `update bd_trainees set name = ?1, skills = ?2, years_experience = ?3, timezone_overlap = ?4,
       preferred_groups = ?5, matched_at = null where id = ?6`
  ).bind(text(body.name, 200), text(body.skills, 1000), text(body.years_experience, 60),
    text(body.timezone_overlap, 200), JSON.stringify(groups), me.id).run();
  return reply({ ok: true });
}

async function listSaved(me, env) {
  const { results } = await env.DB.prepare(
    `select s.job_id, s.job_title, s.company, s.apply_url, s.stage, s.notes, s.applied_at, s.updated_at,
            j.source_label, j.apply_mode, coalesce(j.status, 'closed') as job_status, c.status as cv_status, c.checks as cv_checks
     from bd_saved_jobs s left join bd_jobs j on j.job_id = s.job_id
     left join bd_cv_submissions c on c.trainee_id = s.trainee_id and c.job_id = s.job_id
     where s.trainee_id = ?1 order by s.updated_at desc limit 500`
  ).bind(me.id).all();
  return reply({ saved: results });
}

async function saveJob(me, body, env) {
  const jobId = text(body.job_id, 500);
  if (!jobId) return reply({ error: 'job_id is required.' }, 400);
  if (body.stage != null && !STAGES.includes(body.stage)) return reply({ error: 'Unknown stage.' }, 400);
  const now = inMs(0);
  const existing = await env.DB.prepare('select id from bd_saved_jobs where trainee_id = ?1 and job_id = ?2').bind(me.id, jobId).first();

  if (existing) {
    // Only what was sent changes: moving a stage keeps the notes.
    await env.DB.prepare(
      `update bd_saved_jobs set stage = coalesce(?1, stage), notes = case when ?2 then ?3 else notes end,
         applied_at = case when ?1 = 'applied' then coalesce(applied_at, ?4) else applied_at end, updated_at = ?4
       where id = ?5`
    ).bind(body.stage ?? null, 'notes' in body ? 1 : 0, text(body.notes, 2000), now, existing.id).run();
    return reply({ ok: true });
  }
  // Details come from our own table, never from the browser.
  const job = await env.DB.prepare('select title, company, apply_url from bd_jobs where job_id = ?1').bind(jobId).first();
  if (!job) return reply({ error: 'That job is no longer listed.' }, 404);
  const stage = body.stage || 'saved';
  await env.DB.prepare(
    `insert into bd_saved_jobs (trainee_id, job_id, job_title, company, apply_url, stage, notes, applied_at, created_at, updated_at)
     values (?1,?2,?3,?4,?5,?6,?7,?8,?9,?9) on conflict(trainee_id, job_id) do nothing`
  ).bind(me.id, jobId, job.title, job.company, job.apply_url, stage, text(body.notes, 2000), stage === 'applied' ? now : null, now).run();
  return reply({ ok: true });
}

async function unsaveJob(me, body, env) {
  await env.DB.prepare('delete from bd_saved_jobs where trainee_id = ?1 and job_id = ?2').bind(me.id, text(body.job_id, 500) || '').run();
  return reply({ ok: true });
}

/* ==========================================================================
   MATCHES
   Same approach as the employer matching in worker.js: a plain sum, with every
   part of the score written out for the trainee to read.
   ========================================================================== */
export function scoreJob(me, job, now = Date.now()) {
  const why = [];
  let score = 0;

  if (groupsOf(me).includes(job.role_group)) { score += 50; why.push(`${job.role_group} is one of your chosen roles (+50)`); }

  const body = `${job.title} ${job.description || ''}`.toLowerCase();
  const skills = [...new Set(String(me.skills || '').toLowerCase().split(/[,;\n]/).map((s) => s.trim()).filter((s) => s.length > 1))];
  const found = skills.filter((s) => new RegExp(`(?<![a-z0-9])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`).test(body));
  if (found.length) {
    const pts = Math.min(30, found.length * 10);
    score += pts; why.push(`Mentions ${found.slice(0, 4).join(', ')} (+${pts})`);
  }
  if (!score) return { score: 0, rationale: '' };     // neither role nor skill fits

  const years = parseFloat(String(me.years_experience || '').match(/\d+(\.\d+)?/)?.[0]);
  if (!Number.isNaN(years)) {
    if (job.level === 'Senior' && years < 3) why.push(`Asks for a senior person, you have ${years} years (+0)`);
    else { score += 10; why.push('Level suits your experience (+10)'); }
  }
  if (job.posted_at && now - Date.parse(job.posted_at) < 7 * DAY) { score += 10; why.push('Posted this week (+10)'); }
  return { score, rationale: why.join('; ') };
}

async function listMatches(me, env) {
  if (!groupsOf(me).length && !me.skills) return reply({ needs_profile: true, matches: [] });

  if (!me.matched_at || me.matched_at < inMs(-MATCH_HOURS * HOUR)) {
    const groups = groupsOf(me);
    const now = inMs(0);
    const marks = groups.map((_, i) => `?${i + 2}`).join(', ');
    const { results } = await env.DB.prepare(
      `select j.job_id, j.title, j.role_group, j.level, j.posted_at, substr(j.description, 1, 3000) as description
       from bd_jobs j where ${VISIBLE} ${groups.length ? `and j.role_group in (${marks})` : ''}
       order by j.posted_at desc limit 200`
    ).bind(now, ...groups).all();
    const top = results.map((j) => ({ id: j.job_id, ...scoreJob(me, j) })).filter((m) => m.score > 0)
      .sort((a, b) => b.score - a.score).slice(0, 40);
    await env.DB.batch([
      env.DB.prepare('delete from bd_matches where trainee_id = ?1 and dismissed = 0').bind(me.id),
      // A suggestion they hid stays hidden.
      env.DB.prepare(
        `insert into bd_matches (trainee_id, job_id, score, rationale, created_at)
         select ?1, json_extract(value,'$.id'), json_extract(value,'$.score'), json_extract(value,'$.rationale'), ?2
         from json_each(?3) where true on conflict do nothing`
      ).bind(me.id, now, JSON.stringify(top)),
      env.DB.prepare('update bd_trainees set matched_at = ?1 where id = ?2').bind(now, me.id),
    ]);
  }

  const { results } = await env.DB.prepare(
    `select m.score, m.rationale, j.job_id as id, j.title, j.company, j.role_group, j.location, j.pay_text,
            j.apply_url, j.apply_mode, j.source_label, j.posted_at, s.stage
     from bd_matches m join bd_jobs j on j.job_id = m.job_id
     left join bd_saved_jobs s on s.job_id = m.job_id and s.trainee_id = m.trainee_id
     where ${VISIBLE} and m.trainee_id = ?2 and m.dismissed = 0
     order by m.score desc, j.posted_at desc limit 20`
  ).bind(inMs(0), me.id).all();
  return reply({ matches: results });
}

async function dismissMatch(me, body, env) {
  await env.DB.prepare('update bd_matches set dismissed = 1 where trainee_id = ?1 and job_id = ?2')
    .bind(me.id, text(body.job_id, 500) || '').run();
  return reply({ ok: true });
}

/* ==========================================================================
   ADMIN
   ========================================================================== */
async function adminSources(env) {
  const { results } = await env.DB.prepare(
    `select s.*, (select count(*) from bd_jobs j where j.source_key = s.source_key and j.status = 'open') as open_jobs
     from bd_sources s order by open_jobs desc`
  ).all();
  return reply({ sources: results });
}

async function adminSetSource(body, env) {
  await env.DB.prepare('update bd_sources set enabled = ?1 where source_key = ?2')
    .bind(body.enabled ? 1 : 0, text(body.source_key, 60) || '').run();
  return reply({ ok: true });
}

async function adminTrainees(env) {
  const { results } = await env.DB.prepare(
    `select t.id, t.email, t.name, t.preferred_groups, t.status, t.last_login_at, t.pool_candidate_id,
            count(s.id) as tracked, sum(s.applied_at is not null) as applied,
            sum(s.stage = 'interview') as interviews, sum(s.stage = 'hired') as hired
     from bd_trainees t left join bd_saved_jobs s on s.trainee_id = t.id
     group by t.id order by t.last_login_at desc limit 500`
  ).all();
  return reply({ trainees: results });
}

async function adminSetTrainee(body, env) {
  const id = parseInt(body.id, 10);
  if (!id || !['active', 'blocked'].includes(body.status)) return reply({ error: 'id and a valid status are required.' }, 400);
  const steps = [env.DB.prepare('update bd_trainees set status = ?1 where id = ?2').bind(body.status, id)];
  if (body.status === 'blocked') steps.push(env.DB.prepare('delete from bd_sessions where trainee_id = ?1').bind(id));
  await env.DB.batch(steps);
  return reply({ ok: true });
}

/* ==========================================================================
   ROUTES — returns null when the path is not one of ours
   ========================================================================== */
export async function traineeRoutes(request, env, ctx, requireAdmin) {
  const { pathname } = new URL(request.url);
  const route = `${request.method} ${pathname}`;
  const known = /^\/api\/(jobs|job|auth\/\w+|me|me\/\w+|admin\/(signin-link|mail|sources|trainees|submissions|cv|contacts|listings))$/.test(pathname);
  if (!known) return null;
  if (!env.DB) return reply({ error: 'No database configured.' }, 503);

  // Browsers cannot send JSON to another site without permission, so this
  // blocks other websites from posting on a signed-in trainee's behalf.
  if (request.method === 'POST' && !(request.headers.get('content-type') || '').includes('application/json')) {
    return reply({ error: 'Send JSON.' }, 415);
  }

  try {
    if (route === 'GET /api/jobs') return await listJobs(request, env, ctx);
    if (route === 'GET /api/job') return await getJob(request, env);
    if (route === 'POST /api/auth/request') return await requestLink(request, env);
    if (route === 'POST /api/auth/verify') return await verifyLink(request, env);
    if (route === 'POST /api/auth/logout') return await logout(request, env);

    if (pathname.startsWith('/api/admin/')) {
      const denied = await requireAdmin(request, env);
      if (denied) return denied;
      if (route === 'POST /api/admin/signin-link') return await adminSignInLink(request, await readBody(request), env);
      if (route === 'GET /api/admin/mail') return reply({ provider: mailProvider(env) });
      if (route === 'POST /api/admin/mail') return await adminMailTest(await readBody(request), env);
      if (route === 'GET /api/admin/sources') return await adminSources(env);
      if (route === 'POST /api/admin/sources') return await adminSetSource(await readBody(request), env);
      if (route === 'GET /api/admin/trainees') return await adminTrainees(env);
      if (route === 'POST /api/admin/trainees') return await adminSetTrainee(await readBody(request), env);
      const res = await submissionRoutes(route, request, env, null, request.method === 'POST' ? await readBody(request) : null);
      if (res) return res;
    }

    if (pathname === '/api/me' || pathname.startsWith('/api/me/')) {
      const me = await currentTrainee(request, env);
      if (!me) return reply({ error: 'Please sign in.', email_links: Boolean(mailProvider(env)) }, 401);
      const body = request.method === 'POST' ? await readBody(request) : null;
      if (route === 'GET /api/me') return getProfile(me);
      if (route === 'POST /api/me') return await saveProfile(me, body, env);
      if (route === 'GET /api/me/saved') return await listSaved(me, env);
      if (route === 'POST /api/me/saved') return await saveJob(me, body, env);
      if (route === 'POST /api/me/unsave') return await unsaveJob(me, body, env);
      if (route === 'GET /api/me/matches') return await listMatches(me, env);
      if (route === 'POST /api/me/dismiss') return await dismissMatch(me, body, env);
      const res = await submissionRoutes(route, request, env, me, body);
      if (res) return res;
    }
    return reply({ error: 'Not found.' }, 404);
  } catch (err) {
    // Most likely the database upgrade has not been run yet.
    console.error(route, err.message);
    return reply({ error: 'This part of BridgeDesk is not available right now.' }, 503);
  }
}

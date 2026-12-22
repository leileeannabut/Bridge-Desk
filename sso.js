/**
 * sso.js — "Sign in with The Virtual Circle"
 * ---------------------------------------------------------------------------
 *   GET  /api/sso/start      go to the Portal to be recognised              (public)
 *   GET  /api/sso/callback   come back with the Portal's signed ticket      (public)
 *   GET  /api/sso/pending    is a Portal login waiting to be connected here?
 *   POST /api/sso/link       connect it to the account signed in here
 *   POST /api/sso/cancel     forget it
 *   GET  /api/admin/session  is this browser signed in as an admin?
 *
 * The old ways to sign in keep working. A Portal login opens a BridgeDesk
 * account only after its owner has connected the two once, signed in the usual
 * way (the emailed link, or the admin key). A matching email is never enough:
 * the Portal does not confirm addresses.
 *
 * The state kept in a cookie ties the ticket to the browser that asked for it,
 * so nobody can sign another person in to the wrong account with a link.
 */
import { reply, inMs, MIN, HOUR } from './shared.js';

const PORTAL = 'https://thevirtualcirclelms.thevirtualcircle.workers.dev';
const SITE = 'bridgedesk';           // the name the Portal's tickets for this site carry
const ADMIN_HOURS = 12;
const PENDING_MINUTES = 30;

export async function sha256(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
export function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const readCookie = (request, name) => (request.headers.get('cookie') || '').match(new RegExp(`(?:^|;\\s*)${name}=([\\w-]+)`))?.[1];
const setCookie = (name, value, seconds, sameSite = 'Lax') => `${name}=${value}; HttpOnly; Secure; SameSite=${sameSite}; Path=/; Max-Age=${seconds}`;

function go(location, cookies = []) {
  const headers = new Headers({ location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
  for (const c of cookies) headers.append('set-cookie', c);
  return new Response(null, { status: 302, headers });
}

/** Asks the Portal who a ticket is for. Cloudflare refuses a plain fetch
    between two workers.dev sites, so this goes through the PORTAL binding. */
async function askPortal(env, ticket) {
  const base = String(env.PORTAL_URL || PORTAL).replace(/\/+$/, '');
  const request = new Request(base + '/api/verify-ticket', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket, site: SITE }),
  });
  try {
    const res = await (env.PORTAL ? env.PORTAL.fetch(request) : fetch(request));
    const who = await res.json();
    if (who.ok === true && who.uid) return { uid: String(who.uid), name: String(who.name || '').slice(0, 120), admin: who.admin === true };
    return { problem: res.status >= 500 ? 'unavailable' : who.code === 'account' ? 'account' : 'expired' };
  } catch (err) {
    console.error('portal check failed:', err.message);
    return { problem: 'unavailable' };
  }
}

const start = (env) => {
  const state = randomToken();
  const base = String(env.PORTAL_URL || PORTAL).replace(/\/+$/, '');
  return go(`${base}/api/launch?tool=${SITE}&state=${state}`, [setCookie('bd_sso_state', state, 600)]);
};

async function callback(request, env, newSession) {
  const params = new URL(request.url).searchParams;
  const state = readCookie(request, 'bd_sso_state');
  const spent = setCookie('bd_sso_state', '', 0);
  const ticket = params.get('ticket') || '';
  if (!state || state !== params.get('state') || !ticket || ticket.length > 3000) return go('/trainee.html?sso=expired', [spent]);

  const who = await askPortal(env, ticket);
  if (who.problem) return go(`/trainee.html?sso=${who.problem}`, [spent]);

  // Each ticket works once.
  const now = inMs(0);
  await env.DB.batch([
    env.DB.prepare('delete from bd_sso_used where expires_at < ?1').bind(now),
    env.DB.prepare('delete from bd_sso_pending where expires_at < ?1').bind(now),
    env.DB.prepare('delete from bd_admin_sessions where expires_at < ?1').bind(now),
  ]);
  const used = await env.DB.prepare('insert into bd_sso_used (ticket_hash, expires_at) values (?1, ?2) on conflict do nothing')
    .bind(await sha256(ticket), inMs(HOUR)).run();
  if (!used.meta.changes) return go('/trainee.html?sso=expired', [spent]);

  const page = who.admin ? '/admin.html' : '/trainee.html';
  const link = await env.DB.prepare('select * from bd_sso_links where portal_uid = ?1 and is_admin = ?2').bind(who.uid, who.admin ? 1 : 0).first();
  if (link) {
    await env.DB.prepare('update bd_sso_links set last_login_at = ?1 where portal_uid = ?2').bind(now, who.uid).run();
    if (who.admin) return go(page, [spent, await adminSession(env, who.uid)]);
    const session = await newSession(env, link.trainee_id);
    return go(session ? page : `${page}?sso=blocked`, session ? [spent, session] : [spent]);
  }

  // First time: remember who the Portal says this is, until they sign in here.
  const token = randomToken();
  await env.DB.prepare('insert into bd_sso_pending (token_hash, portal_uid, name, is_admin, expires_at) values (?1,?2,?3,?4,?5)')
    .bind(await sha256(token), who.uid, who.name, who.admin ? 1 : 0, inMs(PENDING_MINUTES * MIN)).run();
  return go(page, [spent, setCookie('bd_sso_pending', token, PENDING_MINUTES * 60)]);
}

async function pendingFor(request, env) {
  const token = readCookie(request, 'bd_sso_pending');
  return token ? env.DB.prepare('select * from bd_sso_pending where token_hash = ?1 and expires_at > ?2').bind(await sha256(token), inMs(0)).first() : null;
}

async function adminSession(env, uid) {
  const token = randomToken();
  await env.DB.prepare('insert into bd_admin_sessions (token_hash, portal_uid, expires_at) values (?1,?2,?3)')
    .bind(await sha256(token), uid, inMs(ADMIN_HOURS * HOUR)).run();
  return setCookie('bd_admin_sso', token, ADMIN_HOURS * 3600, 'Strict');
}

/** An admin who came in with a connected Portal login. */
export async function portalAdmin(request, env) {
  const token = readCookie(request, 'bd_admin_sso');
  if (!token || !env.DB) return false;
  try {
    return Boolean(await env.DB.prepare(
      `select 1 from bd_admin_sessions s join bd_sso_links l on l.portal_uid = s.portal_uid and l.is_admin = 1
       where s.token_hash = ?1 and s.expires_at > ?2`
    ).bind(await sha256(token), inMs(0)).first());
  } catch { return false; }   // the database upgrade has not run yet
}

async function connect(request, env, { requireAdmin, currentTrainee }) {
  const wait = await pendingFor(request, env);
  if (!wait) return reply({ error: 'That took too long. Please choose "Sign in with The Virtual Circle" again.' }, 410);
  let traineeId = null;
  if (wait.is_admin) {
    const denied = await requireAdmin(request, env);
    if (denied) return denied;
  } else {
    const me = await currentTrainee(request, env);
    if (!me) return reply({ error: 'Please sign in first.' }, 401);
    traineeId = me.id;
    const other = await env.DB.prepare('select 1 from bd_sso_links where trainee_id = ?1 and portal_uid <> ?2').bind(me.id, wait.portal_uid).first();
    if (other) return reply({ error: 'This account is already connected to another Virtual Circle login. Please contact BridgeDesk.' }, 409);
  }
  await env.DB.batch([
    env.DB.prepare(
      `insert into bd_sso_links (portal_uid, is_admin, trainee_id, name, created_at, last_login_at) values (?1,?2,?3,?4,?5,?5)
       on conflict(portal_uid) do update set is_admin = excluded.is_admin, trainee_id = excluded.trainee_id, name = excluded.name, last_login_at = excluded.last_login_at`
    ).bind(wait.portal_uid, wait.is_admin, traineeId, wait.name, inMs(0)),
    env.DB.prepare('delete from bd_sso_pending where token_hash = ?1').bind(wait.token_hash),
  ]);
  return reply({ ok: true }, 200, { 'set-cookie': setCookie('bd_sso_pending', '', 0) });
}

/** Returns null when the path is not one of ours. */
export async function ssoRoutes(request, env, helpers) {
  const { pathname } = new URL(request.url);
  if (!/^\/api\/(sso\/(start|callback|pending|link|cancel)|admin\/session)$/.test(pathname)) return null;
  if (!env.DB) return reply({ error: 'No database configured.' }, 503);
  const route = `${request.method} ${pathname}`;
  if (request.method === 'POST' && !(request.headers.get('content-type') || '').includes('application/json')) return reply({ error: 'Send JSON.' }, 415);
  try {
    if (route === 'GET /api/sso/start') return start(env);
    if (route === 'GET /api/sso/callback') return await callback(request, env, helpers.newSession);
    if (route === 'GET /api/sso/pending') {
      const wait = await pendingFor(request, env);
      return reply({ pending: wait ? { name: wait.name, admin: Boolean(wait.is_admin) } : null });
    }
    if (route === 'POST /api/sso/link') return await connect(request, env, helpers);
    if (route === 'POST /api/sso/cancel') {
      const wait = await pendingFor(request, env);
      if (wait) await env.DB.prepare('delete from bd_sso_pending where token_hash = ?1').bind(wait.token_hash).run();
      return reply({ ok: true }, 200, { 'set-cookie': setCookie('bd_sso_pending', '', 0) });
    }
    if (route === 'GET /api/admin/session') return await helpers.requireAdmin(request, env) || reply({ ok: true });
    return reply({ error: 'Not found.' }, 404);
  } catch (err) {
    // Most likely the database upgrade has not been run yet.
    console.error(route, err.message);
    return pathname === '/api/sso/callback' ? go('/trainee.html?sso=unavailable') : reply({ error: 'Signing in with The Virtual Circle is not available right now.' }, 503);
  }
}

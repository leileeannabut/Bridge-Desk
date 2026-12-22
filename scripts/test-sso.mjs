/**
 * Checks "Sign in with The Virtual Circle" (sso.js) against an in-memory database.
 *   node --no-warnings scripts/test-sso.mjs [path to the LMS repository]
 * With the LMS path, the Portal's own launch and verify-ticket code makes and
 * checks the tickets. Without it, a small stand-in does.
 */
import { DatabaseSync } from 'node:sqlite';
import { registerHooks } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

registerHooks({ load: (url, ctx, next) => url.endsWith('.sql')
  ? { format: 'module', shortCircuit: true, source: 'export default ' + JSON.stringify(fs.readFileSync(fileURLToPath(url), 'utf8')) } : next(url, ctx) });

let failed = 0;
const ok = (cond, what) => { console.log((cond ? 'PASS ' : 'FAIL ') + what); if (!cond) failed++; };
function d1(sql) {
  const make = (q) => { let a = {}; const run = (m) => { const s = sql.prepare(q); return s[m](a); };
    const o = { bind: (...v) => { a = Object.fromEntries(v.map((x, i) => [String(i + 1), x ?? null])); return o; },
      first: async () => run('get') || null, all: async () => ({ results: run('all') }), run: async () => ({ meta: { changes: Number(run('run').changes) } }) };
    return o; };
  return { prepare: make, batch: async (list) => { const out = []; for (const s of list) out.push(await s.run()); return out; } };
}

/* ---------- the Portal ---------- */
const PORTAL = 'https://thevirtualcirclelms.thevirtualcircle.workers.dev';
const people = { maria: { id: '7', first: 'Maria', last: 'Santos', type: 'Trainee' }, bea: { id: '9', first: 'Bea', last: 'Cruz', type: 'Trainee' }, coach: { id: '3', first: 'Coach', last: 'Ana', type: 'Admin' } };
let portal;   // { ticket(username, launch url) → callback url, fetch(request) → Response }
if (process.argv[2]) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-'));
  fs.cpSync(path.join(process.argv[2], 'functions'), path.join(tmp, 'functions'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'package.json'), '{"type":"module"}');
  const load = (p) => import(pathToFileURL(path.join(tmp, 'functions', p)).href);
  const [u, launch, verify] = [await load('_utils.js'), await load('api/launch.js'), await load('api/verify-ticket.js')];
  const sql = new DatabaseSync(':memory:');
  sql.exec(fs.readFileSync(path.join(process.argv[2], 'schema.sql'), 'utf8'));
  for (const [name, p] of Object.entries(people)) {
    sql.prepare("insert into users (id, username, first_name, last_name, status, user_type, batch_id) values (?,?,?,?,'Approved',?,'B1')").run(p.id, name, p.first, p.last, p.type);
    sql.prepare("insert into heartbeats (username, user_type, batch_id, last_seen) values (?,?,'B1',datetime('now'))").run(name, p.type);
  }
  const db = { prepare: (q) => { let a = []; const o = { bind: (...x) => { a = x; return o; }, first: async () => sql.prepare(q).get(...a) || null, all: async () => ({ results: sql.prepare(q).all(...a) }), run: async () => ({ meta: { changes: Number(sql.prepare(q).run(...a).changes) } }) }; return o; } };
  const env = { DB: db, TRAINING_DB: db, SESSION_SECRET: 'test', PORTAL_SSO_SECRET: 'sso', COURSE_DOMAIN: 'thevirtualcircle.workers.dev' };
  portal = {
    ticket: async (name, url) => { const token = await u.createSessionToken({ username: name, userType: people[name].type, fullName: name, batchId: 'B1' }, env.SESSION_SECRET);
      const res = await launch.onRequestGet({ request: new Request(url, { headers: { cookie: 'tvc_session=' + token } }), env }); return res.headers.get('location') || ''; },
    fetch: (request) => verify.onRequestPost({ request, env }),
    suspend: (name) => sql.prepare("update users set status = 'Suspended' where username = ?").run(name),
  };
} else {
  const off = new Set();
  portal = {
    ticket: async (name, url) => { const q = new URL(url).searchParams; return `https://bridge-desk.thevirtualcircle.workers.dev/api/sso/callback?ticket=${name}.${Math.random().toString(36).slice(2)}.${q.get('tool')}&state=${q.get('state')}`; },
    fetch: async (request) => { const { ticket, site } = await request.json(); const [name, , tool] = String(ticket).split('.'); const p = people[name];
      const good = p && tool === site && !off.has(name);
      return new Response(JSON.stringify(good ? { ok: true, uid: p.id, name: `${p.first} ${p.last}`, admin: p.type === 'Admin' } : { ok: false, code: p ? 'account' : 'signature' }), { status: good ? 200 : 401 }); },
    suspend: (name) => off.add(name),
  };
}

/* ---------- BridgeDesk ---------- */
const { default: worker } = await import('../worker.js');
const { sha256 } = await import('../sso.js');
const sql = new DatabaseSync(':memory:');
sql.exec(fs.readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
const SITE = 'https://bridge-desk.thevirtualcircle.workers.dev';
const env = { DB: d1(sql), PORTAL: { fetch: (r) => portal.fetch(r) }, ADMIN_KEY: 'admin-key-for-tests', ASSETS: { fetch: async () => new Response('page') } };

function browser() {
  const jar = {};
  const send = async (url, body) => {
    const res = await worker.fetch(new Request(url.startsWith('http') ? url : SITE + url, { method: body ? 'POST' : 'GET', headers: { cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '), ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined }), env, {});
    for (const c of res.headers.getSetCookie()) { const [, k, v] = c.match(/^([^=]+)=([^;]*)/); if (v) jar[k] = v; else delete jar[k]; }
    const raw = await res.text(); let data = {}; try { data = JSON.parse(raw); } catch { /* a page */ }
    return { status: res.status, to: res.headers.get('location'), data };
  };
  return { jar, send,
    portal: async (name) => { const s = await send('/api/sso/start'); const back = await portal.ticket(name, s.to); return { back, ...(await send(back)) }; },
    emailLink: async (email) => { const token = 'link' + Math.random().toString(36).slice(2);
      sql.prepare("insert into bd_login_tokens (token_hash, email, created_at, expires_at) values (?,?,?,?)").run(await sha256(token), email, new Date().toISOString(), new Date(Date.now() + 9e5).toISOString());
      return send('/api/auth/verify', { token }); } };
}

// A trainee, first time
const m = browser();
let r = await m.portal('maria');
ok(r.to === '/trainee.html' && !m.jar.bd_trainee, 'the first time, a Portal login does not open any account');
r = await m.send('/api/sso/pending');
ok(r.data.pending?.name === 'Maria Santos' && !r.data.pending.admin, 'the page can greet the person the Portal recognised');
ok((await m.send('/api/sso/link', {})).status === 401, 'connecting needs a signed-in BridgeDesk account');
ok((await m.emailLink('maria@example.com')).status === 200 && (await m.send('/api/sso/link', {})).status === 200, 'signed in by email once, the login connects');

// Next time, on another device
const m2 = browser();
r = await m2.portal('maria');
ok(m2.jar.bd_trainee && (await m2.send('/api/me')).data.email === 'maria@example.com', 'after that, the Portal login opens the account');
ok((await m2.send('/api/admin/session')).status === 401, 'a trainee is never an admin');

// Attacks
const thief = browser();
ok((await thief.send(r.back)).to.includes('sso=expired') && !thief.jar.bd_trainee, "someone else's ticket link does nothing in another browser");
thief.jar.bd_sso_state = new URL(r.back).searchParams.get('state');
ok((await thief.send(r.back)).to.includes('sso=expired') && !thief.jar.bd_trainee, 'a ticket already used is refused, even with its state');
const w = browser(); const s = await w.send('/api/sso/start');
const other = await portal.ticket('maria', s.to.replace('tool=bridgedesk', 'tool=circle'));
r = await w.send(`/api/sso/callback?ticket=${new URL(other).searchParams.get('ticket')}&state=${new URL(s.to).searchParams.get('state')}`);
ok(/sso=(expired|account)/.test(r.to) && !w.jar.bd_trainee, 'a ticket made for another site is refused');
const b = browser(); await b.portal('bea'); await b.emailLink('maria@example.com');
ok((await b.send('/api/sso/link', {})).status === 409, 'an account already connected cannot be taken over by a second login');

// An admin
const c = browser(); r = await c.portal('coach');
ok(r.to === '/admin.html' && (await c.send('/api/admin/session')).status === 401, 'the first time, an admin still needs the admin key');
await c.emailLink('coach@example.com');
ok((await c.send('/api/sso/link', {})).status === 401, 'a trainee sign-in is not enough to connect an admin');
await c.send('/api/admin/login', { key: env.ADMIN_KEY });
ok((await c.send('/api/sso/link', {})).status === 200, 'with the key once, the admin login connects');
const c2 = browser(); await c2.portal('coach');
ok(!c2.jar.bd_admin && (await c2.send('/api/admin/session')).status === 200 && (await c2.send('/api/admin/pool')).status === 200 && (await c2.send('/api/admin/trainees')).status === 200, 'after that, Admin opens without the key');
ok((await browser().send('/api/admin/pool')).status === 401, 'Admin stays closed to everyone else');
sql.exec("delete from bd_sso_links where portal_uid = '3'");
ok((await c2.send('/api/admin/pool')).status === 401, 'removing the connection ends the admin session at once');

// Accounts that are no longer active
sql.exec("update bd_trainees set status = 'blocked' where email = 'maria@example.com'");
const x = browser(); ok((await x.portal('maria')).to.includes('sso=blocked') && !x.jar.bd_trainee, 'a blocked BridgeDesk account stays blocked');
const y = browser(); const ys = await y.send('/api/sso/start'); const yb = await portal.ticket('bea', ys.to); portal.suspend('bea');
ok((await y.send(yb)).to.includes('sso=account'), 'a Portal account suspended after the ticket was made is refused');
env.PORTAL = { fetch: async () => { throw new Error('down'); } };
const z = browser(); ok((await z.portal('maria')).to.includes('sso=unavailable'), 'if the Portal is down, the page says so');
sql.exec('drop table bd_sso_links');
ok((await browser().send('/api/admin/pool')).status === 401, 'before the database upgrade, the admin key still guards Admin');

console.log(failed ? `\n${failed} check(s) failed` : '\nAll sign-in checks passed.');
process.exit(failed ? 1 : 0);

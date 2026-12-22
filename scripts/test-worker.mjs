// The site's API and admin page on an in-memory database. Run: node --no-warnings scripts/test-worker.mjs   (the page part needs Playwright)
import { DatabaseSync } from 'node:sqlite'; import { createRequire, registerHooks } from 'node:module'; import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path';
registerHooks({ load: (url, ctx, next) => url.endsWith('.sql') ? { format: 'module', shortCircuit: true, source: 'export default ' + JSON.stringify(fs.readFileSync(new URL(url), 'utf8')) } : next(url, ctx) });
const root = path.resolve(import.meta.dirname, '..'), worker = (await import('../worker.js')).default;
const sql = new DatabaseSync(':memory:'); sql.exec(fs.readFileSync(root + '/schema.sql', 'utf8'));
const DB = { prepare: (q) => { let a = []; const s = { bind: (...x) => (a = x.map((v) => { if (v === undefined) throw new Error('undefined'); return v; }), s), first: async () => sql.prepare(q).get(...a) ?? null, all: async () => ({ results: sql.prepare(q).all(...a) }), run: async () => { const r = sql.prepare(q).run(...a); return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; } }; return s; }, batch: async (l) => { const o = []; for (const x of l) o.push(await x.run()); return o; } };
const types = { '.html': 'text/html', '.json': 'application/json', '.svg': 'image/svg+xml' };
const ASSETS = { fetch: async (r) => { const f = root + '/site' + decodeURIComponent(new URL(r.url).pathname); return fs.existsSync(f) && fs.statSync(f).isFile() ? new Response(fs.readFileSync(f), { headers: { 'content-type': types[path.extname(f)] || 'application/octet-stream' } }) : new Response(fs.readFileSync(root + '/site/index.html'), { headers: { 'content-type': 'text/html' } }); } };
const env = { DB, ASSETS, ADMIN_KEY: 'test-key', ANTHROPIC_API_KEY: 'x' };
let bad = 0; const ok = (c, what) => { console.log((c ? 'ok   ' : 'FAIL ') + what); if (!c) bad++; };
let paid = 0; const real = fetch; globalThis.fetch = async (u, i) => String(u).includes('api.anthropic.com') ? (paid++, Response.json({ content: [{ type: 'text', text: '{"job_complexity":3}' }] })) : real(u, i);
const call = async (p, body, h = {}) => { const r = await worker.fetch(new Request('https://x' + p, body === undefined ? { headers: h } : { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: JSON.stringify(body) }), env, { waitUntil() {} }); return { status: r.status, ...(await r.json().catch(() => ({}))) }; };
const admin = { 'x-admin-key': 'test-key' }, n = (t) => sql.prepare(`select count(*) n from ${t}`).get().n;

for (const p of ['apply', 'pool', 'employer', 'testimonial', 'role-dna']) for (const b of [null, [], 'x']) { const r = await call('/api/' + p, b); if (r.status !== 400) ok(false, `${p} with ${JSON.stringify(b)} → ${r.status}`); }
ok(!bad, 'a body that is not an object gets a 400 everywhere');
const cv = 'data:application/pdf;base64,' + Buffer.from('%PDF-1.4 test').toString('base64');
const forms = { apply: { name: 'Ana', email: 'ana@example.com', phone: '0917', job_id: 'j1', job_title: 'VA', cover_note: 'I am careful', resume_url: cv }, pool: { name: 'Ben', email: 'ben@example.com', phone: '0918', category: 'Virtual Assistant', skills: 'Excel', bio: 'Ten years', resume_url: cv },
  employer: { company: 'Acme', contact_name: 'Cy', email: 'cy@example.com', phone: '555', roles_needed: 'Virtual Assistant', notes: 'Start Monday' }, testimonial: { name: 'Di', rating: 5, quote: 'Great' } }, table = { apply: 'applications', pool: 'pool_candidates', employer: 'employer_requests', testimonial: 'testimonials' };
for (const [p, b] of Object.entries(forms)) { const a = await call('/api/' + p, b), c = await call('/api/' + p, b); ok(a.ref && a.ref === c.ref && n(table[p]) === 1, `${p}: sent twice, saved once`); }
await call('/api/apply', { ...forms.apply, job_id: 'j2', job_title: 'EA' }); ok(n('applications') === 2, 'applying for another job is a new application');
await call('/api/pool', { ...forms.pool, name: 'Eve', email: 'eve@example.com' });
const emp = sql.prepare('select ref from employer_requests').get().ref, run = () => call('/api/admin/match', { employer_ref: emp }, admin);
await run(); await run(); ok(n('matches') === 2, 'Run Match twice keeps one row a candidate');
const first = sql.prepare('select id from matches order by id').get().id; await call('/api/admin/matches', { id: first, status: 'sent' }, admin); await run();
ok(n('matches') === 2 && sql.prepare('select status from matches where id = ?').get(first)?.status === 'sent', 'a match already sent stays as it is');
sql.exec(`insert into outreach_contacts (ref, company, email) values ('OUT-1', 'Co', 'boss@example.com')`);
await call('/api/unsubscribe?email=boss@example.com&token=wrong'); await call('/api/unsubscribe?email=boss@example.com'); ok(n('outreach_unsubscribes') === 0, 'nobody else can unsubscribe an address');
await call('/api/unsubscribe?email=boss@example.com&token=OUT-1'); ok(n('outreach_unsubscribes') === 1, 'the link in the email does');
let last; for (let i = 0; i < 25; i++) last = await call('/api/role-dna', { title: 'VA' }, { 'cf-connecting-ip': '1.2.3.4' });
ok(last.status === 429 && paid === 20 && (await call('/api/role-dna', { title: 'VA' }, { 'cf-connecting-ip': '5.6.7.8' })).ok, 'the paid analysis stops at 20 an hour for one visitor, not for others');
ok((await call('/api/nothing')).status === 404, 'an unknown API address is a 404');

let pw; try { pw = createRequire(import.meta.url)('playwright'); } catch { console.log('(Playwright is not here: the page part is skipped)'); }
if (pw) {
  let fail = false; const srv = http.createServer(async (q, s) => { const c = []; for await (const x of q) c.push(x); if (fail && q.method === 'POST') { s.writeHead(500, { 'content-type': 'application/json' }); return s.end('{}'); }
    const r = await worker.fetch(new Request('http://127.0.0.1' + q.url, { method: q.method, headers: q.headers, body: c.length ? Buffer.concat(c) : undefined }), env, { waitUntil() {} }); s.writeHead(r.status, Object.fromEntries(r.headers)); s.end(Buffer.from(await r.arrayBuffer())); }).listen(0); await new Promise((r) => srv.once('listening', r));
  const b = await pw.chromium.launch(), page = await b.newPage({ viewport: { width: 390, height: 800 } }), errs = [], said = []; page.on('pageerror', (e) => errs.push(e.message)); page.on('dialog', (d) => { said.push(d.message()); d.accept(); });
  await page.goto(`http://127.0.0.1:${srv.address().port}/admin.html`); await page.locator('#login-screen input').first().fill('test-key'); await page.locator('#login-screen button').first().click(); await page.waitForSelector('#applications-table table');
  const [dl] = await Promise.all([page.waitForEvent('download'), page.locator('#applications-table button', { hasText: 'Download' }).first().click()]);
  ok(dl.suggestedFilename() === 'Ana resume.pdf' && fs.readFileSync(await dl.path(), 'utf8') === '%PDF-1.4 test', 'the admin can open a résumé');
  const wide = []; for (const t of ['applications', 'pool', 'employers', 'matches', 'jobs']) { await page.locator(`.tab[data-tab=${t}]`).click(); await page.waitForTimeout(250); const w = await page.evaluate(() => document.documentElement.scrollWidth); if (w > 390) wide.push(t + ' ' + w); }
  ok(!wide.length, 'no tab scrolls the page sideways on a phone ' + wide.join(', '));
  const all = await page.evaluate(() => document.body.textContent); ok(['I am careful', 'Ten years', 'Excel', 'Start Monday', '0918'].every((x) => all.includes(x)) && !all.includes('Invalid Date'), 'everything the forms collect is shown, with real dates');
  await page.locator('.tab[data-tab=applications]').click(); await page.waitForTimeout(250); fail = true; await page.locator('#applications-table select').first().selectOption('declined'); await page.waitForTimeout(400); fail = false;
  ok(said.length === 1 && (await page.locator('#applications-table select').first().inputValue()) === 'new', 'a save that failed says so and shows the saved value'); ok(!errs.length, 'no page errors ' + errs.join('; '));
  await b.close(); srv.close();
}
process.exit(bad ? 1 : 0);

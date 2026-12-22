#!/usr/bin/env node
/**
 * send-to-site.mjs — run by the scrape workflow after run.js
 * Upgrades the site's database if needed, then sends it the jobs in
 * jobs-payload.json. Signs in with GitHub's own identity token, so there are no
 * secrets to set up. It only works inside the scrape workflow on main.
 */
import { readFileSync } from 'node:fs';

const SITE = process.env.SITE.replace(/\/+$/, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function identity() {
  const url = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  if (!url) throw new Error('No GitHub identity available. The workflow needs "id-token: write".');
  const res = await fetch(url + '&audience=bridgedesk', { headers: { authorization: `Bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` } });
  if (!res.ok) throw new Error('GitHub refused an identity token: ' + res.status);
  return (await res.json()).value;
}

async function post(path, body) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(SITE + path, {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${await identity()}` },
    });
    const text = await res.text();
    if (res.ok) return JSON.parse(text);
    if (res.status < 500 || attempt === 3) throw new Error(`${path} failed (${res.status}): ${text.slice(0, 400)}`);
    await sleep(5000);
  }
}

// Right after a merge the new site can take a minute or two to go live.
let status;
for (let i = 0; i < 30; i++) {
  try {
    const res = await fetch(SITE + '/api/setup/status');
    if (res.ok && (res.headers.get('content-type') || '').includes('json')) { status = await res.json(); break; }
  } catch { /* try again */ }
  console.log('Waiting for the new version of the site...');
  await sleep(10000);
}
if (!status) throw new Error(`${SITE} is not running this version yet.`);

if (!status.ready) console.log('Database upgraded:', JSON.stringify(await post('/api/setup/migrate', {})));

const { jobs, leads, finish } = JSON.parse(readFileSync('jobs-payload.json', 'utf8'));
const SIZE = 40;
let stored = 0;
for (let i = 0; i < jobs.length; i += SIZE) stored += (await post('/api/setup/jobs', { jobs: jobs.slice(i, i + SIZE) })).stored;
await post('/api/setup/jobs', { finish });
console.log(`Sent ${stored} jobs to ${SITE}`);

// The private leads list is a side copy. A problem there is reported, but the
// job board is already up to date by now.
try {
  for (let i = 0; i < leads.length; i += SIZE) await post('/api/setup/jobs', { leads: leads.slice(i, i + SIZE) });
  console.log('Leads list updated');
} catch (err) { console.log('::warning::The leads list was not updated. ' + err.message); }

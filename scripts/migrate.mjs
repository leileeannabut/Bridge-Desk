#!/usr/bin/env node
/**
 * migrate.mjs — upgrades the BridgeDesk database without touching existing data
 * ---------------------------------------------------------------------------
 *   node scripts/migrate.mjs                    check the live database only
 *   node scripts/migrate.mjs --apply            back up, then upgrade it
 *   node scripts/migrate.mjs --local [--apply]  same, on the local test copy
 *
 * It reads what the database really contains, adds only what is missing, and
 * stops before changing anything if a table with the same name has a
 * different shape. The backup goes in backups/, which git ignores.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DB = 'bridgedesk-db';
const APPLY = process.argv.includes('--apply');
const WHERE = process.argv.includes('--local') ? '--local' : '--remote';

// Columns worker.js uses that older databases may not have.
const ADDED_COLUMNS = {
  pool_candidates: {
    ai_review_score: 'integer',
    ai_review_summary: 'text',
    ai_reviewed_at: 'text',
  },
  jobs: { must_haves: 'text', employer_ref: 'text' },
};

const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
const quote = (a) => (process.platform === 'win32' ? `"${a}"` : a);
const wrangler = (args, quiet = true) => execFileSync(npx, ['--yes', 'wrangler@4.118.0', ...args.map(quote)], {
  cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, shell: process.platform === 'win32',
  stdio: ['inherit', quiet ? 'pipe' : 'inherit', 'inherit'],
});

function liveColumns() {
  // Written to a file so no shell quoting is involved on any system.
  mkdirSync(ROOT + '.wrangler', { recursive: true });
  const cols = {};
  const out = wrangler(['d1', 'execute', DB, WHERE, '--json', '--command',
    'SELECT name, sql FROM sqlite_master']);
  const rows = JSON.parse(out.slice(out.indexOf('[')))[0].results;
  // Rebuild the live structure in memory, then read its columns. This needs
  // only the table definitions, never anyone's data.
  const mem = new DatabaseSync(':memory:');
  for (const r of rows) {
    if (!r.sql || !/^create table/i.test(r.sql) || /^(sqlite_|_cf_)/.test(r.name)) continue;
    mem.exec(r.sql);
    cols[r.name] = columnsOf(mem, r.name);
  }
  return cols;
}

function columnsOf(db, table) {
  return db.prepare(`select name from pragma_table_info('${table.replace(/'/g, "''")}')`).all().map((r) => r.name);
}

const schema = readFileSync(ROOT + 'schema.sql', 'utf8');
const wantDb = new DatabaseSync(':memory:');
wantDb.exec(schema);
const want = Object.fromEntries(
  wantDb.prepare("select name from sqlite_master where type='table' and name not like 'sqlite_%'").all()
    .map((r) => [r.name, columnsOf(wantDb, r.name)]));

console.log(`Reading the ${WHERE.slice(2)} database...`);
const live = liveColumns();

const newTables = Object.keys(want).filter((t) => !live[t]);
const conflicts = [];
for (const [table, columns] of Object.entries(want)) {
  if (!live[table]) continue;
  const missing = columns.filter((c) => !live[table].includes(c) && !ADDED_COLUMNS[table]?.[c]);
  if (missing.length) conflicts.push(`${table} is missing: ${missing.join(', ')}`);
}
const alters = [];
for (const [table, columns] of Object.entries(ADDED_COLUMNS)) {
  for (const [name, type] of Object.entries(columns)) {
    if (!(live[table] || want[table] || []).includes(name)) alters.push(`alter table ${table} add column ${name} ${type};`);
  }
}

console.log(`\nTables already there: ${Object.keys(live).length}`);
console.log(`New tables to add:    ${newTables.length ? newTables.join(', ') : 'none'}`);
console.log(`New columns to add:   ${alters.length ? alters.map((a) => a.split(' ').slice(2, 6).join(' ')).join('; ') : 'none'}`);

if (conflicts.length) {
  console.error('\nSTOPPED. These existing tables do not have the columns the site expects:');
  conflicts.forEach((c) => console.error('  - ' + c));
  console.error('Nothing was changed. Send this message to Claude before going further.');
  process.exit(1);
}
if (!APPLY) {
  console.log('\nCheck only. Nothing was changed. To upgrade: node scripts/migrate.mjs --apply');
  process.exit(0);
}

mkdirSync(ROOT + 'backups', { recursive: true });
const backup = `backups/${DB}-${new Date().toISOString().replace(/[:.]/g, '-')}.sql`;
console.log(`\nBacking up to ${backup} ...`);
wrangler(['d1', 'export', DB, WHERE, '--output', backup], false);
if (!readFileSync(ROOT + backup, 'utf8').trim()) throw new Error('The backup is empty, so nothing was changed.');

const file = '.wrangler/migration.sql';
writeFileSync(ROOT + file, schema + '\n' + alters.join('\n') + '\n');
console.log('Upgrading...');
wrangler(['d1', 'execute', DB, WHERE, '--file', file, '--yes'], false);
rmSync(ROOT + file);

const after = liveColumns();
const stillMissing = Object.keys(want).filter((t) => !after[t]);
if (stillMissing.length) {
  console.error('\nThese tables are still missing: ' + stillMissing.join(', '));
  process.exit(1);
}
console.log(`\nDone. The database now has ${Object.keys(after).length} tables. Keep the backup file private.`);

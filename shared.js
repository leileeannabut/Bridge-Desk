/** shared.js — small helpers used by trainees.js and submissions.js. */
export const reply = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
});
export const text = (v, max) => (v == null ? null : String(v).trim().slice(0, max) || null);
export const inMs = (ms) => new Date(Date.now() + ms).toISOString();
export const MIN = 60e3, HOUR = 60 * MIN, DAY = 24 * HOUR;
export const isEmail = (s) => /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/.test(s || '');

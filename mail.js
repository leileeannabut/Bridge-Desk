/**
 * mail.js — the one place BridgeDesk sends sign-in links and CVs from
 * ---------------------------------------------------------------------------
 * Two ways, chosen by which settings exist (same names as the LMS):
 *   Gmail   GMAIL_SCRIPT_URL + GMAIL_SCRIPT_SECRET   google/send-mail.gs, free, no domain
 *   Resend  RESEND_API_KEY + RESEND_FROM             needs a verified domain; used if set
 * Optional for Gmail: EMAIL_FROM_NAME, the name people see (default "BridgeDesk").
 *
 * Cold outreach in worker.js stays on Resend only. Bulk mail to strangers from a
 * personal Gmail can get the account suspended, and sign-ins depend on it.
 */
export const mailProvider = (env) => (env.RESEND_API_KEY && env.RESEND_FROM ? 'resend'
  : env.GMAIL_SCRIPT_URL && env.GMAIL_SCRIPT_SECRET ? 'gmail' : null);

// BridgeDesk sends from the same Gmail as the LMS, so both share one allowance of
// about 100 emails a day. The LMS keeps its last 15 for payment emails: sign-in
// links stop there too, and CVs stop earlier so trainees can still sign in.
export const SIGN_IN_RESERVE = 15;
export const CV_RESERVE = 40;

/** m: { to, subject, text, html, replyTo, attachments: [{ filename, content }], id, reserve }
 *  `id` stops one email going out twice when an answer is lost on the way back.
 *  Returns { ok } or { ok: false, error, quota }. */
export async function sendMail(env, m) {
  const provider = mailProvider(env);
  try {
    if (provider === 'gmail') return await viaGmail(env, m);
    if (provider === 'resend') return await viaResend(env, m);
    return { ok: false, error: 'Email is not set up yet.' };
  } catch (err) {
    return { ok: false, error: 'The email service could not be reached: ' + err.message };
  }
}

async function viaGmail(env, m) {
  const badAnswer = (status) => ({ ok: false, error: `The Gmail script answered ${status} without a result. Check that it is deployed as a Web app that "Anyone" can open, and that GMAIL_SCRIPT_URL ends in /exec.` });
  if (m.attachments?.length) {
    const about = await (await fetch(env.GMAIL_SCRIPT_URL)).json().catch(() => null);
    if (!about) return badAnswer('the check');
    if (!about.attachments) return { ok: false, error: 'This Gmail script cannot attach files. GMAIL_SCRIPT_URL must be the BridgeDesk script (google/send-mail.gs), not the LMS one.' };
  }
  const res = await fetch(env.GMAIL_SCRIPT_URL, {
    method: 'POST', redirect: 'follow', headers: { 'content-type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({
      secret: env.GMAIL_SCRIPT_SECRET, reserve: m.reserve || 0, name: env.EMAIL_FROM_NAME || 'BridgeDesk',
      messages: [{ id: m.id, to: m.to, subject: m.subject, text: m.text, html: m.html || '', replyTo: m.replyTo || '', attachments: m.attachments || [] }],
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) return badAnswer(res.status);
  if (data.error) return { ok: false, error: 'The Gmail script: ' + data.error };
  const r = data.results?.[0] || {};
  if (r.ok) return { ok: true };
  if (r.unsent && !r.error) return { ok: false, quota: true, error: "Gmail's daily sending limit is reached." };
  return { ok: false, error: 'Gmail: ' + (r.error || 'not sent') };
}

async function viaResend(env, m) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${env.RESEND_API_KEY}`, ...(m.id && { 'idempotency-key': m.id }) },
    body: JSON.stringify({ from: env.RESEND_FROM, to: m.to, reply_to: m.replyTo, subject: m.subject, text: m.text, html: m.html, attachments: m.attachments }),
  });
  if (res.ok) return { ok: true };
  return { ok: false, quota: res.status === 429, error: `Resend ${res.status}: ${(await res.text()).slice(0, 200)}` };
}

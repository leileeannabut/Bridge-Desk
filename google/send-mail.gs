/**
 * BridgeDesk: sends the site's emails from this Google account (free, no domain needed).
 * Same idea as the LMS script, plus two things BridgeDesk needs: attachments (CVs), and a
 * separate reply address for each email (an employer's reply goes to the trainee).
 *
 * Set up once, signed in to the LMS Gmail (the one that already runs the LMS script). This is a second,
 * separate project there. Leave the LMS project as it is.
 *   1. script.google.com > New project. Paste this whole file in place of what is there. Save.
 *   2. Project Settings (the gear) > Script properties > Add script property:
 *        Property: SECRET    Value: a long random password (at least 16 letters and numbers).
 *        Make a new one. Don't reuse the LMS password.
 *   3. Back in the editor, choose "checkSetUp", press Run, and allow it to send email as you.
 *      It emails you a test.
 *   4. Deploy > New deployment > type "Web app". Execute as: Me. Who has access: Anyone. Deploy.
 *      Copy the Web app URL (it ends in /exec).
 *   5. In Cloudflare (the bridge-desk Worker > Settings > Variables and Secrets) add, as Secrets:
 *        GMAIL_SCRIPT_URL     the /exec URL
 *        GMAIL_SCRIPT_SECRET  the same password as SECRET
 *   6. In BridgeDesk Admin > Trainees, press "Send test email".
 *
 * A free Gmail account can email about 100 people a day, shared with the LMS. Nothing is stored here.
 * If you change this file later: Deploy > Manage deployments > edit (pencil) > Version: New version > Deploy.
 */

var MAX_PER_REQUEST = 20;
var ADDRESS = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;

function doPost(e) {
  var body;
  try { body = JSON.parse(e.postData.contents); } catch (err) { return answer_({ error: 'The request was not JSON.' }); }
  var secret = PropertiesService.getScriptProperties().getProperty('SECRET') || '';
  if (secret.length < 16) return answer_({ error: 'The script has no SECRET of at least 16 characters (Project Settings > Script properties).' });
  if (!body || typeof body.secret !== 'string' || !same_(body.secret, secret)) return answer_({ error: 'Wrong password (GMAIL_SCRIPT_SECRET must match the script\'s SECRET).' });

  var messages = Array.isArray(body.messages) ? body.messages.slice(0, MAX_PER_REQUEST) : [];
  var reserve = Math.max(0, Math.floor(Number(body.reserve) || 0));
  var name = String(body.name || 'BridgeDesk').slice(0, 80);
  var cache = CacheService.getScriptCache();
  var results = [], full = false;

  for (var i = 0; i < messages.length; i++) {
    var m = messages[i] || {};
    // Already sent, but the site never heard back. Say so instead of sending it twice.
    var key = m.id ? 'sent-' + String(m.id).slice(0, 100) : '';
    if (key && cache.get(key)) { results.push({ ok: true, repeat: true }); continue; }
    if (full || MailApp.getRemainingDailyQuota() <= reserve) { full = true; results.push({ unsent: true }); continue; }
    var to = String(m.to || '').trim();
    if (!ADDRESS.test(to)) { results.push({ refused: true, error: 'Not an email address' }); continue; }

    var options = { to: to, subject: String(m.subject || '').slice(0, 250), body: String(m.text || ''), name: name };
    if (m.html) options.htmlBody = String(m.html);
    var replyTo = String(m.replyTo || body.replyTo || '').trim();
    if (ADDRESS.test(replyTo)) options.replyTo = replyTo;
    try {
      if (Array.isArray(m.attachments) && m.attachments.length) {
        options.attachments = m.attachments.slice(0, 3).map(function (a) {
          return Utilities.newBlob(Utilities.base64Decode(String(a.content)), 'application/pdf', String(a.filename || 'CV.pdf').slice(0, 120));
        });
      }
      MailApp.sendEmail(options);
      if (key) cache.put(key, '1', 21600);
      results.push({ ok: true });
    } catch (err) {
      var msg = String(err && err.message || err);
      if (/too many times|limit|quota/i.test(msg)) { full = true; results.push({ unsent: true }); }
      else if (/invalid email|recipient/i.test(msg)) results.push({ refused: true, error: msg.slice(0, 200) });
      else { full = true; results.push({ unsent: true, error: msg.slice(0, 200) }); }
    }
  }
  return answer_({ results: results });
}

// Opening the /exec URL in a browser shows this. BridgeDesk also reads "attachments" here before it
// sends a CV, so a CV can never go through a script that would drop the file.
function doGet() {
  return answer_({ ok: true, about: 'The BridgeDesk mail sender is running.', attachments: true });
}

// Run once from the editor: asks for permission to send email, checks SECRET, and emails you a test.
function checkSetUp() {
  var secret = PropertiesService.getScriptProperties().getProperty('SECRET') || '';
  if (secret.length < 16) throw new Error('Add a script property SECRET of at least 16 characters first (Project Settings > Script properties).');
  var me = Session.getEffectiveUser().getEmail();
  MailApp.sendEmail({ to: me, subject: 'The BridgeDesk mail sender works', body: 'This script can send email. Emails left today: ' + MailApp.getRemainingDailyQuota() + '.', name: 'BridgeDesk' });
  Logger.log('Test email sent to ' + me + '. Emails left today: ' + MailApp.getRemainingDailyQuota());
}

function answer_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

// Compares two strings in the same time whatever they hold.
function same_(a, b) {
  if (a.length !== b.length) return false;
  var d = 0;
  for (var i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

# BridgeDesk: how it runs

## Going live
Merge to `main`. That's all. Cloudflare publishes the site, then the scrape workflow upgrades the database and fills the job board. Progress is under GitHub > Actions > Scrape jobs.

The upgrade only adds tables and columns, in one step that either fully happens or doesn't. If something doesn't match, it stops and the run shows why. Cloudflare D1 also keeps its own restore history (Time Travel) if you ever need to go back.

To see the database's state at any time, open `/api/setup/status` on the site.

If the site gets its own domain, update `SITE` in `.github/workflows/scrape.yml`.

## Switching on emails (Gmail script, no domain needed)
Works like the LMS. The steps are at the top of `google/send-mail.gs`. In short: signed in to the LMS Gmail, paste it into a second project at script.google.com, set `SECRET`, run `checkSetUp`, deploy it as a Web app, then add `GMAIL_SCRIPT_URL` and `GMAIL_SCRIPT_SECRET` as secrets on the `bridge-desk` Worker.

- Use this script, not the LMS one. The LMS script can't attach CVs.
- BridgeDesk and the LMS share that Gmail's limit of about 100 emails a day. BridgeDesk never uses the last 15, which the LMS keeps for payment emails, and CVs stop at 40 left so sign-in links still go. CVs over the limit send themselves the next day.
- Until it's on, use Admin > Trainees > Create sign-in link, and in Admin > CVs, send the CV yourself and press Mark as sent.
- Cold outreach still needs Resend and a domain. Sending it from a personal Gmail risks the account.

## Sign in with The Virtual Circle
Trainees and admins can use their LMS login here. The first time, they sign in the usual way once (emailed link, or the admin key) and press Connect. The old ways keep working.

- An admin's connection opens Admin with no key. To take it away, delete their row in `bd_sso_links`.
- Changing `ADMIN_KEY` does not remove connections.

## CV checks
These need `ANTHROPIC_API_KEY` as a secret in the same place. If Role DNA works on your site, it's already set. Without it, every CV waits for you in Admin > CVs.

- **Company jobs:** Admin > Hiring emails. Add each company's published application address.
- **Employers who post with you:** Admin > Employers > Job listing. CVs are held until you mark the deposit as Paid.

## Optional
`HIMALAYAS_API_KEY` as a GitHub Actions secret raises the request limit for the biggest job source.

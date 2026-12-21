# BridgeDesk: how it runs

## Going live
Merge to `main`. That's all. Cloudflare publishes the site, then the scrape workflow upgrades the database and fills the job board. Progress is under GitHub > Actions > Scrape jobs.

The upgrade only adds tables and columns, in one step that either fully happens or doesn't. If something doesn't match, it stops and the run shows why. Cloudflare D1 also keeps its own restore history (Time Travel) if you ever need to go back.

To see the database's state at any time, open `/api/setup/status` on the site.

If the site gets its own domain, update `SITE` in `.github/workflows/scrape.yml`.

## Switching on emails (when you own a domain)
Until then, use Admin > Trainees > Create sign-in link, and in Admin > CVs, send the CV yourself and press Mark as sent.

1. Verify the domain at resend.com and create an API key.
2. In Cloudflare, open the `bridge-desk` Worker > Settings > Variables and Secrets. Add:
   - `RESEND_API_KEY` as a secret
   - `RESEND_FROM`, for example `BridgeDesk <hello@yourdomain.com>`
   - `SITE_URL`, your site's address

## CV checks
These need `ANTHROPIC_API_KEY` as a secret in the same place. If Role DNA works on your site, it's already set. Without it, every CV waits for you in Admin > CVs.

- **Company jobs:** Admin > Hiring emails. Add each company's published application address.
- **Employers who post with you:** Admin > Employers > Job listing. CVs are held until you mark the deposit as Paid.

## Optional
`HIMALAYAS_API_KEY` as a GitHub Actions secret raises the request limit for the biggest job source.

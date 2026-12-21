# BridgeDesk upgrade: more jobs and trainee accounts

Do these in order. Until step 4 has run, the site keeps showing the old `jobs.json` list.

You need Node 22.13 or newer (`node -v`).

## 1. Upgrade the database
From the project folder:

    npx wrangler login
    node scripts/migrate.mjs            # checks only, changes nothing
    node scripts/migrate.mjs --apply    # backs up, then upgrades

If it says STOPPED, nothing was changed. Send Claude the message.

The backup in `backups/` holds real people's details. This repo is public, so never commit or share it. Git already ignores that folder.

## 2. Turn on sign-in emails
Verify your domain at resend.com, then:

    npx wrangler secret put RESEND_API_KEY

In the Cloudflare dashboard, open the `bridge-desk` Worker > Settings > Variables and add:

- `RESEND_FROM`: for example `BridgeDesk <hello@yourdomain.com>`
- `SITE_URL`: your site's address, for example `https://yourdomain.com`

Skip any that are already set for outreach emails.

CV checks also need your Claude API key. If Role DNA already works on your site, it's set. If not:

    npx wrangler secret put ANTHROPIC_API_KEY

Without it, every submitted CV waits for you in Admin > CVs instead of being checked and sent.

## 3. Let the scraper fill the database
In GitHub: repo Settings > Secrets and variables > Actions. Add these if missing:

- `CLOUDFLARE_API_TOKEN`: a Cloudflare token with **D1 Edit** permission
- `CLOUDFLARE_ACCOUNT_ID`: `3a63af688ad86ed91ad99d76d5474a9b`
- `HIMALAYAS_API_KEY`: optional, a free key that raises the request limit

Without the two Cloudflare secrets, Himalayas jobs cannot appear on the site.

## 4. Go live
Push these files to `main`. Then in GitHub: Actions > Scrape jobs > Run workflow, with **Re-detect ATS** ticked.

## 5. Check it
- The job board shows more jobs and an "All sources" menu.
- Admin > Sources shows a result for each source.
- My Jobs: request a link with your own email and sign in.

## 6. Submit CV
- **Company jobs:** Admin > Hiring emails. Add each company's application address.
- **Employers who post with you:** Admin > Employers > Job listing. Add the must-haves CVs are checked against. CVs are held until you mark the deposit as Paid.
- **CVs that don't clearly pass:** Admin > CVs. You forward or decline them.

## To undo
Restore the previous files on `main`. The new tables can stay, because the old site ignores them.

-- BridgeDesk — D1 schema
-- ---------------------------------------------------------------------------
-- This database is shared with The Virtual Circle, which has its own tables
-- called jobs, matches, users and so on. New BridgeDesk tables start with bd_.
--
-- Job applications, the talent pool, employer requests and
-- matches, plus the job board itself, its sources, and trainee accounts.
--
-- HOW IT RUNS: by itself. setup.js compares this file with the live database
-- after each update to main and adds what is missing.
-- Safe to run more than once. Nothing here drops or rewrites existing data.
-- ---------------------------------------------------------------------------

-- A candidate applying to one specific scraped job listing.
create table if not exists applications (
  id            integer primary key autoincrement,
  ref           text unique,          -- short human reference, e.g. "BD-7K2M"
  job_id        text,                 -- the scraped listing id
  job_title     text,
  company       text,
  category      text,                 -- Virtual Assistant / Executive Assistant / Personal Assistant / Legal Assistant
  name          text not null,
  email         text not null,
  phone         text,
  resume_url    text,                 -- link to an uploaded resume (R2 or external)
  cover_note    text,
  status        text default 'new',   -- new / reviewed / shortlisted / introduced / declined
  decline_reason text,
  created_at    text default (datetime('now'))
);
create index if not exists idx_applications_status on applications(status);
create index if not exists idx_applications_email on applications(email);

-- "Join our Pool" — a candidate submitting a general profile, not tied to a
-- specific listing, so they can be matched against future employer requests.
create table if not exists pool_candidates (
  id                integer primary key autoincrement,
  ref               text unique,
  name              text not null,
  email             text not null,
  phone             text,
  category          text,             -- Virtual Assistant / Executive Assistant / Personal Assistant / Legal Assistant
  years_experience  text,
  skills            text,             -- free text / comma-separated
  rate_expectation  text,             -- e.g. "$8-12/hr" — candidate's own words
  availability      text,             -- e.g. "Full-time, immediate"
  timezone_overlap  text,             -- e.g. "US Eastern, 9am-5pm"
  english_level     text,
  bio               text,
  resume_url        text,
  portfolio_url     text,
  status            text default 'new',   -- new / reviewed / matched / placed
  created_at        text default (datetime('now'))
);
create index if not exists idx_pool_status on pool_candidates(status);
create index if not exists idx_pool_category on pool_candidates(category);

-- An employer's intake — either a single hire or a Hire-a-Team request.
-- There is no fee-agreement gate: the confirmation screen hands the employer
-- a payment link directly, and admin follow-up (matching, introductions)
-- happens after that.
create table if not exists employer_requests (
  id             integer primary key autoincrement,
  ref            text unique,
  tier           text not null,        -- 'single' or 'team'
  company        text not null,
  contact_name   text not null,
  email          text not null,
  phone          text,
  roles_needed   text,                 -- comma-separated categories
  team_size      integer,              -- only meaningful when tier = 'team'
  budget_range   text,
  timeline       text,
  notes          text,
  payment_status text default 'link_sent',  -- link_sent / paid (updated by admin)
  status         text default 'new',       -- new / reviewed / matching / placed / closed
  created_at     text default (datetime('now'))
);
create index if not exists idx_employer_status on employer_requests(status);

-- Admin-visible match scores between a pool candidate and an employer
-- request. Computed by a transparent heuristic (category fit, rate fit,
-- experience, timezone overlap) — never a black box, so admin can always see
-- why a score is what it is.
create table if not exists matches (
  id                   integer primary key autoincrement,
  candidate_id         integer not null references pool_candidates(id),
  employer_request_id  integer not null references employer_requests(id),
  score                integer not null,     -- 0-100
  rationale            text,                 -- short plain-text breakdown of the score
  status               text default 'suggested',  -- suggested / sent / accepted / declined
  created_at           text default (datetime('now'))
);
create index if not exists idx_matches_employer on matches(employer_request_id);
create index if not exists idx_matches_candidate on matches(candidate_id);

-- Click tracking on job board listings — self-hosted, no third-party
-- analytics. Optional: the site still works if this table is never queried.
create table if not exists job_clicks (
  id          integer primary key autoincrement,
  job_id      text,
  job_title   text,
  company     text,
  created_at  text default (datetime('now'))
);
create index if not exists idx_clicks_job on job_clicks(job_id);

-- Job leads scraped by run.js: assistant roles only (four categories).
-- Re-loading updates a lead but never overwrites
-- lead_status, notes or first_seen_at.
create table if not exists job_leads (
  job_id          text primary key,     -- stable id from run.js, so no duplicates
  title           text not null,
  company         text not null,
  category        text not null
                    check (category in ('Virtual Assistant','Virtual Executive Assistant',
                                        'Virtual Personal Assistant','Legal Assistant')),
  location        text,
  offshore_scope  text,                 -- worldwide / philippines / apac / stated_in_description
  comp_min        integer,              -- annual, null when not stated
  comp_max        integer,
  summary         text,
  description     text,
  apply_url       text not null,
  source          text,
  posted_at       text,
  lead_status     text not null default 'new'
                    check (lead_status in ('new','contacted','applied','placed','dismissed')),
  notes           text,
  first_seen_at   text not null default (datetime('now')),
  last_seen_at    text not null
);
create index if not exists idx_job_leads_status on job_leads(lead_status);
create index if not exists idx_job_leads_posted on job_leads(posted_at);

-- ===========================================================================
-- TABLES worker.js ALREADY USED BUT THIS FILE NEVER CREATED
-- If your live database already has them, these lines do nothing.
-- ===========================================================================
create table if not exists job_interactions (
  id          integer primary key autoincrement,
  visitor_id  text not null,
  job_id      text not null,
  job_title   text,
  company     text,
  type        text not null,                 -- viewed / applied
  created_at  text not null default (datetime('now'))
);

create table if not exists testimonials (
  id                    integer primary key autoincrement,
  ref                   text unique,
  name                  text not null,
  email                 text,
  role                  text,                -- candidate / employer
  company_or_title      text,
  rating                integer not null,
  quote                 text,
  improvement_feedback  text,                -- internal, never shown publicly
  status                text not null default 'pending',  -- pending / approved / featured / rejected
  created_at            text default (datetime('now'))
);

create table if not exists outreach_contacts (
  id          integer primary key autoincrement,
  ref         text,
  company     text not null,
  email       text not null unique,
  status      text not null default 'pending',  -- pending / sent / failed / unsubscribed
  sent_at     text,
  created_at  text default (datetime('now'))
);

create table if not exists outreach_unsubscribes (
  email       text primary key,
  created_at  text default (datetime('now'))
);

-- ===========================================================================
-- JOBS, SOURCES AND TRAINEES
-- ===========================================================================

-- Where jobs come from. Turning a source off in the admin console hides its
-- jobs straight away; nothing is deleted.
create table if not exists bd_sources (
  source_key   text primary key,             -- himalayas / weworkremotely / jobicy / companies ...
  label        text not null,
  credit_url   text,                         -- where the "via ..." credit links to
  enabled      integer not null default 1,
  last_run_at  text,
  last_status  text,                         -- ok / partial / failed
  last_error   text,
  last_kept    integer
);

-- One row per source per scrape, so a source going quiet is visible.
create table if not exists bd_scrape_runs (
  id          integer primary key autoincrement,
  source_key  text not null,
  run_at      text not null,
  status      text not null,                 -- ok / partial / failed
  found       integer not null default 0,    -- postings read
  kept        integer not null default 0,    -- postings that passed the filters
  error       text
);
create index if not exists idx_bd_scrape_runs_source on bd_scrape_runs(source_key, run_at);

-- Every job on the board. Filled by run.js through setup.js.
create table if not exists bd_jobs (
  job_id           text primary key,         -- stable id from run.js
  source_key       text not null,
  source_label     text not null,            -- the credit shown on the card
  source_rank      integer not null default 5,  -- lower wins when two sources list one job
  company_id       text,
  title            text not null,
  company          text not null,
  category         text not null,
  role_group       text not null,
  hub              text,
  segment          text,
  level            text,
  location         text,
  offshore_scope   text,
  employment_type  text,
  comp_min         integer,                  -- annual USD only, otherwise null
  comp_max         integer,
  pay_text         text,                     -- pay as advertised, e.g. "USD 5-6.50 / hour"
  summary          text,
  description      text,
  must_haves       text,                     -- one per line, for employer listings
  employer_ref     text,                     -- employer_requests.ref, when posted through BridgeDesk
  apply_url        text not null,
  apply_mode       text not null default 'external',  -- external / bridgedesk
  dedupe_key       text not null,
  posted_at        text,
  expires_at       text,
  first_seen_at    text not null,
  last_seen_at     text not null,
  status           text not null default 'open',      -- open / closed
  closed_at        text
);
create index if not exists idx_bd_jobs_open on bd_jobs(status, posted_at);
create index if not exists idx_bd_jobs_group on bd_jobs(status, role_group, posted_at);
create index if not exists idx_bd_jobs_dedupe on bd_jobs(dedupe_key);

-- A trainee account. Created the first time someone opens an emailed link.
create table if not exists bd_trainees (
  id                 integer primary key autoincrement,
  email              text not null unique collate nocase,
  name               text,
  pool_candidate_id  integer references pool_candidates(id),  -- set when the email matches
  preferred_groups   text not null default '[]',              -- JSON list of role groups
  skills             text,                                    -- comma-separated
  years_experience   text,
  timezone_overlap   text,
  status             text not null default 'active',          -- active / blocked
  matched_at         text,                                    -- null means matches need a refresh
  created_at         text not null default (datetime('now')),
  last_login_at      text
);

-- Sign-in links and sessions. Only a hash is stored, so a copy of this table
-- cannot be used to sign in as anyone.
create table if not exists bd_login_tokens (
  token_hash  text primary key,
  email       text not null collate nocase,
  ip_hash     text,
  created_at  text not null,
  expires_at  text not null,
  used_at     text
);
create index if not exists idx_bd_login_tokens_email on bd_login_tokens(email, created_at);
create index if not exists idx_bd_login_tokens_ip on bd_login_tokens(ip_hash, created_at);

create table if not exists bd_sessions (
  token_hash  text primary key,
  trainee_id  integer not null references bd_trainees(id),
  created_at  text not null,
  expires_at  text not null
);
create index if not exists idx_bd_trainee_sessions_trainee on bd_sessions(trainee_id);

-- "Sign in with The Virtual Circle" (sso.js). A Portal account opens a
-- BridgeDesk account only after its owner connected the two once.
create table if not exists bd_sso_links (
  portal_uid     text primary key,               -- the Portal account's id; 'master' is its Master Account
  is_admin       integer not null default 0,     -- 1 opens Admin, 0 opens trainee_id
  trainee_id     integer unique references bd_trainees(id),
  name           text,
  created_at     text not null,
  last_login_at  text
);
create table if not exists bd_sso_pending (      -- waiting to be connected, 30 minutes
  token_hash  text primary key,
  portal_uid  text not null,
  name        text,
  is_admin    integer not null default 0,
  expires_at  text not null
);
create table if not exists bd_sso_used (         -- each ticket works once
  ticket_hash  text primary key,
  expires_at   text not null
);
create table if not exists bd_admin_sessions (
  token_hash  text primary key,
  portal_uid  text not null,
  expires_at  text not null
);

-- A trainee's tracker. Title, company and link are copied in, so the record
-- still reads properly after the job closes.
create table if not exists bd_saved_jobs (
  id          integer primary key autoincrement,
  trainee_id  integer not null references bd_trainees(id),
  job_id      text not null,
  job_title   text not null,
  company     text,
  apply_url   text,
  stage       text not null default 'saved'
                check (stage in ('saved','applied','interview','hired','rejected')),
  notes       text,
  applied_at  text,
  created_at  text not null,
  updated_at  text not null,
  unique (trainee_id, job_id)
);

-- Jobs suggested to a trainee, with the reasons spelled out.
create table if not exists bd_matches (
  trainee_id  integer not null references bd_trainees(id),
  job_id      text not null,
  score       integer not null,              -- 0-100
  rationale   text,
  dismissed   integer not null default 0,
  created_at  text not null,
  primary key (trainee_id, job_id)
);

-- One stored CV per trainee, PDF only.
create table if not exists bd_cvs (
  trainee_id   integer primary key references bd_trainees(id),
  filename     text not null,
  data_base64  text not null,
  updated_at   text not null
);

-- Each CV submitted for a job: the check, where it went, and why it is waiting.
create table if not exists bd_cv_submissions (
  id             integer primary key autoincrement,
  ref            text not null unique,
  trainee_id     integer not null references bd_trainees(id),
  job_id         text not null,
  job_title      text not null,
  company        text,
  note           text,
  status         text not null,              -- checking / review / waiting / sending / forwarded / declined
  reason         text,                       -- no_email / unpaid / quota, or a sentence for the admin
  score          integer,                    -- share of requirements clearly met
  checks         text,                       -- JSON: requirement, result, evidence
  summary        text,
  attempts       integer not null default 1,
  cv_updated_at  text,
  sent_to        text,
  forwarded_at   text,
  created_at     text not null,
  updated_at     text not null,
  unique (trainee_id, job_id)
);
create index if not exists idx_bd_cv_submissions_status on bd_cv_submissions(status, updated_at);
create index if not exists idx_bd_cv_submissions_job on bd_cv_submissions(job_id);

-- The hiring email for a company whose jobs come from its career page.
create table if not exists bd_contacts (
  company_id  text primary key,
  email       text not null,
  updated_at  text not null
);

insert into bd_sources (source_key, label, credit_url) values
  ('employers', 'Employers on BridgeDesk', null),
  ('companies', 'Company career pages', null),
  ('himalayas', 'Himalayas', 'https://himalayas.app'),
  ('weworkremotely', 'We Work Remotely', 'https://weworkremotely.com'),
  ('jobicy', 'Jobicy', 'https://jobicy.com')
on conflict(source_key) do nothing;

-- How often a paid public feature was used: per visitor an hour (the address is hashed) and in all a day. Cleared after two days.
create table if not exists bd_limits (
  key        text primary key,
  n          integer not null default 0,
  created_at text default (datetime('now'))
);

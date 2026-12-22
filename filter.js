/**
 * filter.js — which postings belong on the board
 * ---------------------------------------------------------------------------
 * Only remote work a company outsources: support roles (assistant, admin, bookkeeping, customer support...)
 * that someone in the Philippines may take. A posting has to show it. When in doubt it stays out.
 *
 * Used by run.js. Tested by scripts/test-filter.mjs.
 */

/** When these rules last became stricter. Jobs last seen before this are taken off the site (setup.js). */
export const RULES_SINCE = '2026-12-22T02:20:00.000Z';

/**
 * Which assistant/VA-niche category a posting belongs to. These are the
 * buckets the board filters by (dynamically, from whatever shows up in
 * jobs.json) and the buckets the matching engine's free-text category fit
 * scores against, so a title should land in exactly one specific bucket
 * rather than a vague catch-all. Order matters: more specific niches are
 * checked before the general "Virtual Assistant" fallback so e.g. a
 * "Social Media Virtual Assistant" title lands in Social Media Manager,
 * not the generic bucket.
 */
export function categorise(title = '') {
  const t = title.toLowerCase();
  if (/\b(legal assistant|paralegal|legal secretary|legal (virtual |intake |admin(istrative)? )?(assistant|specialist|coordinator)|intake (specialist|coordinator)|contracts? (assistant|coordinator|admin))\b/.test(t)) return 'Legal Assistant';
  if (/\b(executive (virtual )?assistant|\bea\b|chief of staff|assistant to the (ceo|founder|president|cfo|coo|cto))\b/.test(t)) return 'Executive Assistant';
  if (/\b(personal (virtual )?assistant|\bpa\b|household|family assistant|lifestyle (assistant|manager))\b/.test(t)) return 'Personal Assistant';
  if (/\b(administrative assistant|admin assistant|admin(istrative)? (associate|coordinator|support)|office (assistant|coordinator|manager))\b/.test(t)) return 'Administrative Assistant';
  if (/\b(recruiter|recruit(ing|ment)|talent acquisition|talent sourc\w*|sourcer|hiring (assistant|coordinator)|(hr|human resources?) (virtual )?(assistant|coordinator|associate|administrator))\b/.test(t)) return 'Recruitment';
  // "AI trainer" work is data labelling, not a training role.
  if (/\b(trainer|training (assistant|coordinator|specialist|associate|facilitator|manager)|learning (and|&) development|instructional designer|onboarding (specialist|coordinator))\b/.test(t)
    && !/\b(ai|llm|model|data)\b/.test(t)) return 'Training';
  if (/\b(sales (support|assistant|coordinator|admin\w*|operations (assistant|coordinator|specialist|associate))|crm (assistant|specialist|coordinator))\b/.test(t)) return 'Sales Support';
  if (/\b(social media (manager|assistant|coordinator|specialist|strategist))\b/.test(t)) return 'Social Media Manager';
  if (/\b(graphic designer|graphic artist|visual designer)\b/.test(t)) return 'Graphic Designer';
  if (/\b(content writer|content creator|copywriter|blog writer)\b/.test(t)) return 'Content Writer';
  if (/\b(customer (support|service) (assistant|associate|specialist|representative|agent|coordinator)|customer success (assistant|associate|specialist)|(client|member) (services?|support|success|care) (coordinator|specialist|associate|representative))\b/.test(t)) return 'Customer Support';
  if (/\b(data entry (clerk|specialist|assistant|associate|operator))\b/.test(t)) return 'Data Entry Specialist';
  if (/\b(bookkeeper|bookkeeping|accounting (assistant|clerk)|accounts (payable|receivable))\b/.test(t)) return 'Bookkeeping Assistant';
  if (/\b(seo (specialist|assistant|associate))\b/.test(t)) return 'SEO Specialist';
  if (/\b(email marketing (assistant|specialist|coordinator))\b/.test(t)) return 'Email Marketing Specialist';
  if (/\b((e-?commerce|amazon) (assistant|specialist|coordinator|virtual assistant))\b/.test(t)) return 'E-commerce Assistant';
  if (/\bcommunity manager\b/.test(t)) return 'Community Manager';
  if (/\bvideo editor\b/.test(t)) return 'Video Editor';
  if (/\btranscriptionist\b/.test(t)) return 'Transcriptionist';
  if (/\b(appointment setter|scheduling assistant|scheduler)\b/.test(t)) return 'Appointment Setter';
  if (/\bproject coordinator\b/.test(t)) return 'Project Coordinator';
  if (/\bpodcast (manager|editor|producer)\b/.test(t)) return 'Podcast Manager';
  if (/\blead generation (specialist|assistant)\b/.test(t)) return 'Lead Generation Specialist';
  if (/\b(virtual ([a-z&\/-]+ ){0,3}(assistant|coordinator)|(?<!,\s)va|operations? (assistant|coordinator))\b/.test(t)) return 'Virtual Assistant';
  return 'Other';
}

/**
 * Is this posting actually an assistant-type role? Startups post far more
 * engineering and sales roles than admin-support ones, so every job pulled
 * from a company's full feed gets checked here before it reaches the board.
 * A posting that doesn't match is dropped, not miscategorised as "Other" —
 * "Other" is reserved for genuine near-misses a human should still see.
 */
/**
 * Every remote VA niche this board accepts, not just the core four. Kept as
 * one list so isAssistantRole and categorise can't quietly drift apart —
 * if a niche belongs on the board, it needs a matching bucket in categorise()
 * too, or it scrapes in and immediately falls into "Other".
 */
const NICHE_TITLES = /\b(virtual assistant|\bva\b|executive assistant|\bea\b|personal assistant|\bpa\b|legal assistant|paralegal|legal secretary|administrative assistant|admin assistant|admin(?:istrative)? (?:associate|coordinator|support)|office (?:manager|coordinator|assistant)|operations? (?:assistant|coordinator)|chief of staff|assistant to the|social media (?:manager|assistant|coordinator|specialist|strategist)|graphic designer|graphic artist|visual designer|content writer|content creator|copywriter|blog writer|customer (?:support|service) (?:assistant|associate|specialist|representative|agent|coordinator)|customer success (?:assistant|associate)|data entry (?:clerk|specialist|assistant|associate|operator)|bookkeeper|bookkeeping (?:assistant|associate|clerk)|seo (?:specialist|assistant|associate)|email marketing (?:assistant|specialist|coordinator)|(?:e-?commerce|amazon) (?:assistant|specialist|coordinator|virtual assistant)|community manager|video editor|transcriptionist|appointment setter|scheduling assistant|scheduler|project coordinator|podcast (?:manager|editor|producer)|lead generation (?:specialist|assistant)|inbox manager|calendar manager|onboarding (?:specialist|coordinator)|member(?:ship)? (?:support|services|coordinator)|client (?:success|services|support) (?:coordinator|specialist|associate)|\bassistant\b|\bcoordinator\b|\bspecialist\b|support (?:associate|agent|representative))\b/;

/**
 * A short, deliberately conservative exclude list — only titles that are
 * almost never a VA-type role even though they might brush against a niche
 * term above (e.g. "Product Manager, Support Tools" contains no niche term
 * on its own, but a compound title could still smuggle one of these roles
 * through). Widening NICHE_TITLES with a broad "assistant/coordinator/
 * specialist/support" fallback means this list is now the main thing
 * keeping clearly unrelated engineering/sales/analytics roles off the board,
 * so keep it short but don't remove it.
 */
export function isAssistantRole(title = '') {
  const t = title.toLowerCase();
  // Anything categorise() recognises belongs here, so the two cannot drift.
  if (!NICHE_TITLES.test(t) && categorise(title) === 'Other') return false;
  const exclude = /\b(account executive|software engineer|(?:senior |staff |principal )?(?:backend|frontend|full[- ]?stack) developer|product designer|ux designer|ui designer|data scientist|business analyst|financial analyst|product manager|ai (?:evaluator|trainer|annotator|rater|tutor))\b/;
  if (exclude.test(t)) return false;
  return true;
}

/* ==========================================================================
   REMOTE + OUTSOURCED
   ========================================================================== */

// Phrases that mean "this seat is in a building," not "remote."
const ONSITE_ONLY = /\b(on[- ]?site|in[- ]?office|in[- ]?person only|must (be|reside) (in|within) (the )?(office|hq|headquarters))\b/i;

// "Hybrid" means some number of in-office days are required — impossible for
// someone based in another country entirely, so this is checked separately
// and unconditionally, unlike ONSITE_ONLY below. A posting that also says
// "remote" (very common phrasing: "hybrid-remote", "flexible hybrid") is
// still hybrid — the in-office requirement doesn't go away just because the
// posting also uses the word "remote" elsewhere.
const HYBRID = /\b(hybrid|partially remote|flex(?:ible)?[- ]hybrid|\d+\s*days?\s*(?:a|per)\s*week\s*(?:in|at)\s*(?:the\s*)?office|in[- ]office\s*\d+\s*days?)\b/i;

// Phrases that restrict hiring to one specific country or region, which rules
// out an international hire even when the posting also says "remote." Covers
// the residency-lock phrasing most common in English-language postings —
// not exhaustive for every country, so this only removes what it is
// confident about (see the function doc below).
const RESIDENCY_LOCKED = /\b(u\.?s\.? citizens? only|must be (a )?u\.?s\.? citizen|must reside in the (united states|u\.?s\.?)|u\.?s\.?[- ]based candidates only|no (visa sponsorship|international candidates)|not open to candidates outside the (u\.?s\.?|united states)|EU residents? only|UK residents? only|singapore(an)? citizens? only|malaysian citizens? only|australian citizens? only|must (be|reside) in singapore|must (be|reside) in malaysia|must (be|reside) in australia|must (have|possess) (u\.?s\.?|united states) work authorization|requires? (u\.?s\.?|united states) work authorization|authoriz(?:ed|ation) to work in the (u\.?s\.?|united states) (?:is required|without (?:sponsorship|visa))|must have a green card|w-?2 only|no c2c|no corp-to-corp|physically located (?:in|within) [a-z]+ time ?zone|must be physically (?:located|present|based) in)\b/i;

// Location values that are open to offshore hires.
const WORLDWIDE_LOC = /\b(anywhere|worldwide|global)\b/i;
const PH_LOC = /\b(philippines|manila|cebu|makati|taguig|quezon city|davao)\b/i;
const ASIA_LOC = /\b(asia|apac)\b/i;

// A location that names no place at all, so the description has to prove it.
const UNSPECIFIED_LOC = /^\s*((fully|100%)\s+)?(remote|remoto|work from home|wfh|distributed|see posting)\s*$/i;

// Explicit offshore wording. "Work from anywhere in the US" must not count.
const OFFSHORE_TEXT = /\b(work(ing)? from anywhere|anywhere in the world|(hiring|candidates|applicants) (from )?(anywhere|worldwide|globally|around the world)|remote[- ,(]+(worldwide|anywhere|global)|offshore (candidates|applicants|hiring|talent)|(based in|talent (in|from)) (the )?philippines|filipino (candidates|applicants|talent))\b(?!\s+(in|within)\s+(?!the world))/i;

const REMOTE_TEXT = /\b(fully remote|remote (role|position|job)|work[- ]from[- ]home)\b/i;

// Companies that place outsourced staff, and postings that say the work is outsourced.
const OUTSOURCED_TEXT = /\b(bpo|outsourc(?:ed|ing)|offshor(?:e|ing) (?:team|staff|company|partner|talent)|staff leasing|virtual assistan(?:t|ce) (?:agency|company|service))\b/i;

// A place other than the Philippines or Asia-Pacific. Used where naming one means "only there".
const PLACE = String.raw`(?:the )?(?:u\.?s\.?a?\b|usa\b|united states|america\b|americas\b|north america|latin america|latam\b|canada|ca\b|toronto|uk\b|u\.k\.|united kingdom|england|ireland|europe\w*|eu\b|emea\b|eea\b|cet\b|germany|france|spain|portugal|poland|bulgaria|romania|netherlands|italy|greece|ukraine|serbia|turkey|türkiye|dubai|uae\b|united arab emirates|israel|south africa|nigeria|kenya|egypt|argentina|brazil|mexico|colombia|chile|peru|costa rica|australia|au\b|aus\b|new zealand|nz\b|japan|india|singapore|malaysia|hawaii|texas|california|new york|florida|colorado|nyc\b|sf\b|san francisco|chicago|seattle|amer\b)`;
const PLACE_ANY = new RegExp(String.raw`\b` + PLACE, 'i');

// "Headquarters: Remote US", "US-Remote; Toronto", "Dubai; Remote Roles - EMEA". A head office alone ("Texas") says nothing.
const HQ_LINE = /^\s*headquarters:([^\n]*)/i;

// The title itself names the country: "(US-REMOTE)", "- Hawaii", "Contractor (AUS)".
const TITLE_PLACE = new RegExp(String.raw`(?:\(|\[|[-–—,|]\s*)(?:remote[\s,–-]*(?:in\s+)?)?(?:western |eastern |northern |southern )?` + PLACE + String.raw`(?:[\s-]*(?:based|only|remote))*\s*[)\]]?\s*$`, 'i');

// Wording that keeps the job in one country, whatever the board's own label says.
const PLACE_LOCKED = [
  new RegExp(String.raw`\b(?:based|residing|reside|located|living|live) (?:and work )?(?:in|within|anywhere in|from) (?:western |eastern )?` + PLACE, 'i'),
  new RegExp(String.raw`\banywhere (?:in|within) ` + PLACE, 'i'),
  new RegExp(String.raw`\bremote[\s,(–-]+(?:in |within |from )?` + PLACE + String.raw`(?!\S*[- ]based (?:compan|client|business|team))`, 'i'),
  new RegExp(String.raw`\b(?:us|u\.s\.|usa|uk|eu|canada)[\s-]+(?:remote|only|residents?|applicants only|candidates only)\b`, 'i'),
  /\bwithin the (?:country|state) of employment\b/i,
  /\b(?:visa )?sponsorship is (?:not|un)\s?available\b|\b(?:unable|not able) to (?:provide|offer|sponsor) (?:visa|work|employment)\b/i,
  /\b(?:usa|us|u\.s\.|canadian) (?:base )?(?:pay|salary) range\b|\b(?:us|canadian) employees (?:in|outside|\()/i,
  /\b401 ?\(?k\)?(?!\w)|\be-verify\b/i,
  /\bbased in an? (?:european|us|u\.s\.|north american|american) time ?zone\b/i,
  /\b(?:authori[sz]ed|authori[sz]ation|eligible|right) to work in\b/i,
];
// Named by a posting that is open to the Philippines or Asia as well.
const PH_OPEN = /\b(?:latin america|latam|africa|europe|india|asia)[^.\n]{0,40}\bphilippines\b|\bphilippines[^.\n]{0,40}\b(?:latin america|latam|africa|asia)\b|\b(?:based|live|living|located|residing|candidates|talent|applicants) (?:in|from|within) (?:the )?philippines\b|\bfilipino (?:candidates|applicants|talent|va)/i;
// The posting's own words for "anywhere". Needed where the board's label cannot be relied on.
const SAYS_ANYWHERE = /\bwork(?:ing)? from anywhere\b|\banywhere in the world\b|\bopen to (?:candidates|applicants|talent) (?:worldwide|globally|from (?:anywhere|any country|all over))|\b(?:remote|based)[\s,(–-]+(?:worldwide|anywhere|global(?:ly)?)\b|\b(?:hiring|hire|candidates|applicants|talent) (?:from )?(?:anywhere|worldwide|globally|around the world)\b|\b(?:across|in|from) \d+\+? (?:different )?countries\b/i;

/**
 * Why is this role open to someone in the Philippines working from home?
 * Returns 'philippines' | 'apac' | 'worldwide' | 'stated_in_description', or null: not for this board.
 *
 * remoteBoard: the source only lists remote jobs, so a region needs no separate proof that it is remote.
 * looseLabel:  the source labels jobs "Anywhere" that are not (We Work Remotely), so the text has to say it too.
 */
export function offshoreScope({ title, location, description }, { remoteBoard = false, looseLabel = false } = {}) {
  const loc = String(location || '').trim();
  const desc = String(description || '');
  const text = loc + ' ' + desc;
  if (HYBRID.test(text)) return null;

  // The employer named the Philippines: that settles it.
  if (PH_LOC.test(loc) || PH_OPEN.test(desc)) {
    const remote = remoteBoard || /\b(remote|work from home|wfh)\b/i.test(loc) || (REMOTE_TEXT.test(desc) && !ONSITE_ONLY.test(text));
    if (remote) return 'philippines';
    if (PH_LOC.test(loc)) return null;
  }

  if (RESIDENCY_LOCKED.test(text) || TITLE_PLACE.test(String(title || ''))) return null;
  const hq = (desc.match(HQ_LINE) || [])[1] || '';
  if (/remote/i.test(hq) && PLACE_ANY.test(hq)) return null;
  const body = desc.replace(HQ_LINE, '');
  if (PLACE_LOCKED.some((re) => re.test(body))) return null;

  if (ASIA_LOC.test(loc)) {
    const remote = remoteBoard || /\b(remote|work from home|wfh)\b/i.test(loc) || (REMOTE_TEXT.test(desc) && !ONSITE_ONLY.test(text));
    return remote ? 'apac' : null;
  }
  if (WORLDWIDE_LOC.test(loc)) {
    if (!looseLabel) return 'worldwide';
    // "Anywhere in the World, 🇦🇺 Australia": the flags are the countries it is really for.
    if (/\p{Regional_Indicator}/u.test(loc)) return null;
    return SAYS_ANYWHERE.test(body) ? 'worldwide' : null;
  }
  if (UNSPECIFIED_LOC.test(loc) && OFFSHORE_TEXT.test(desc)) return 'stated_in_description';
  return null; // any other named place is treated as locked to it
}

/** The one question run.js asks: the scope to store, or null to leave the posting out. */
export function boardScope(job, source) {
  if (!isAssistantRole(job.title)) return null;
  const scope = offshoreScope(job, source);
  if (!scope) return null;
  // Hired in the Philippines, or outsourced in so many words: any support title will do ("Payroll Specialist").
  // Elsewhere a bare "Specialist" is mostly an in-house expert, so it has to be a kind of role this board knows.
  if (scope === 'philippines' || OUTSOURCED_TEXT.test(String(job.description || ''))) return scope;
  return categorise(job.title) === 'Other' ? null : scope;
}

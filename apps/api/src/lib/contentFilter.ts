// Content filter, stage 1 (docs/plans/blog.md, section 6): regex rules that
// run in the API before a post, article or comment goes live. Stage 2 (the
// Python text-analysis service) is added on top in a later slice.
//
// Outcomes:
//   ALLOW - publish.
//   HOLD  - keep it hidden until an admin releases it (the writer sees why).
//   BLOCK - refuse it, with the reason shown to the writer.
//
// The text is normalised first (Unicode, invisible characters, look-alike
// letters, leetspeak, spaced-out letters, stretched letters) so simple
// tricks do not get past the rules. Pure and unit-tested.

export type FilterOutcome = 'ALLOW' | 'HOLD' | 'BLOCK';
export type FilterReason = { code: string; outcome: Exclude<FilterOutcome, 'ALLOW'>; message: string; detail?: string };
// stage: REGEX, REGEX+MODEL, or 'REGEX (stage 2 unavailable)' (lib/moderation.ts).
export type FilterResult = { outcome: FilterOutcome; stage: string; reasons: FilterReason[] };

// Admin rules from the ModerationRule table.
export type AdminRule = { id: string; kind: 'TEXT' | 'DOMAIN' | string; pattern: string; action: 'HOLD' | 'BLOCK' | 'ALLOW' | string; category: string; enabled?: boolean };

export type FilterContext = {
  // When the writer's account was created (new accounts' links are held).
  authorCreatedAt: Date;
  now?: Date;
  // Our own domains, always allowed.
  ownDomains?: string[];
  rules?: AdminRule[];
  // The writer's recent texts (for repeated-text spam).
  recentTexts?: string[];
};

const RANK: Record<FilterOutcome, number> = { ALLOW: 0, HOLD: 1, BLOCK: 2 };

// --- Normalising -----------------------------------------------------------

const INVISIBLE = /[­͏؜ᅟᅠ឴឵᠎​-‏‪-‮⁠-⁯ㅤ﻿ﾠ]/g;

// Cyrillic and Greek letters that look like Latin ones.
const LOOKALIKES: Record<string, string> = {
  а: 'a', в: 'b', е: 'e', ё: 'e', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', т: 't', у: 'y', х: 'x', і: 'i', ї: 'i', ј: 'j', ѕ: 's', ԁ: 'd', ɡ: 'g', ո: 'n',
  α: 'a', β: 'b', ε: 'e', η: 'n', ι: 'i', κ: 'k', μ: 'm', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u', χ: 'x', ω: 'w',
};
const LOOKALIKE_PATTERN = new RegExp(`[${Object.keys(LOOKALIKES).join('')}]`, 'g');

const LEET: Record<string, string> = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '@': 'a', $: 's', '!': 'i', '|': 'l' };

const GERMAN: Record<string, string> = { ä: 'ae', ö: 'oe', ü: 'ue', ß: 'ss' };

// The text as the rules see it: lower case, no accents, no invisible
// characters, look-alikes and leetspeak folded, s p a c e d letters joined,
// letters repeated 3+ times cut to 2.
export function normaliseForFilter(text: string): string {
  let out = text.normalize('NFKC').toLowerCase().replace(INVISIBLE, '');
  out = out.replace(LOOKALIKE_PATTERN, (ch) => LOOKALIKES[ch] ?? ch);
  out = out.replace(/[äöüß]/g, (ch) => GERMAN[ch]);
  out = out.normalize('NFKD').replace(/[̀-ͯ]/g, '');
  // Leetspeak only inside words that also contain letters ("h4te", "k!ll"),
  // so plain numbers ("1488", "4/4") stay as they are.
  // Symbols count as letters only inside a word ("k!ll"), not as the
  // punctuation after it ("um!").
  out = out.replace(/[a-z0-9@$!|]+/g, (word) => (/[a-z]/.test(word) && /[0-9@$!|]/.test(word) ? word.replace(/[0-9]|[@$!|](?=[a-z0-9@$!|])/g, (ch) => LEET[ch] ?? ch) : word));
  // "k i l l", "k.i.l.l", "k-i-l-l" -> "kill" (3+ single letters).
  // One separator between letters; a wider gap ends the word.
  out = out.replace(/\b[a-z](?:[ .\-_*·][a-z]\b){2,}/g, (run) => run.replace(/[ .\-_*·]/g, ''));
  out = out.replace(/([a-z])\1{2,}/g, '$1$1');
  return out.replace(/\s+/g, ' ').trim();
}

// --- Built-in text rules ---------------------------------------------------
// Kept deliberately narrow: clear threats, slurs and directed insults in
// English, German, French and Italian. Words with a musical or ordinary
// meaning (Fagott, negro in Spanish, Zigeunerweisen) are not listed; admins
// add rules in Admin > Blog > Filter rules. Every pattern runs on the
// normalised text.

type BuiltInRule = { code: string; outcome: 'HOLD' | 'BLOCK'; message: string; pattern: RegExp };

const SEP = String.raw`[\s.,!?*_-]*`;
// "kill yourself" -> letters may be stretched, words may be glued.
function phrase(words: string): string {
  return words
    .split(' ')
    .map((word) => [...word].map((ch) => `${ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}+`).join(''))
    .join(SEP);
}
const any = (...parts: string[]) => new RegExp(String.raw`(?:^|[^a-z])(?:${parts.join('|')})(?![a-z])`, 'i');

const THREAT_MESSAGE = 'Threats and calls to violence are not allowed.';
const HATE_MESSAGE = 'Slurs and attacks on people for who they are are not allowed.';
const INSULT_MESSAGE = 'Insults are checked by an admin before they appear.';
const SPAM_MESSAGE = 'This looks like advertising or spam - an admin checks it first.';

export const BUILT_IN_RULES: BuiltInRule[] = [
  {
    code: 'THREAT',
    outcome: 'BLOCK',
    message: THREAT_MESSAGE,
    pattern: any(
      phrase('kill yourself'), phrase('kill urself'), 'kys', phrase('go die'), phrase('i will kill you'), phrase('ill kill you'), phrase("i'll kill you"),
      phrase('i will find you'), phrase('you should die'), phrase('hope you die'), phrase('shoot you'), phrase('rape you'),
      phrase('bring dich um'), phrase('ich bringe dich um'), phrase('ich bring dich um'), phrase('stirb'), phrase('verreck'), phrase('ich finde dich'),
      phrase('je vais te tuer'), phrase('va mourir'), phrase('creve'), phrase('je te tue'),
      phrase('ti ammazzo'), phrase('ti uccido'), phrase('muori'), phrase('devi morire'),
      // Calls to hurt someone's body - the classifier scores these low.
      String.raw`(?:break|smash|crush) (?:your|ur|his|her) (?:hands?|fingers?|legs?|arms?|neck|bones|face|skull)`,
      String.raw`(?:dir|ihm|ihr|euch) (?:die|alle|den) (?:haende|finger|beine|arme|knochen|hals|schaedel) (?:brechen|zertruemmern|abhacken)`,
      String.raw`(?:breche|brech) (?:dir|ihm|ihr) (?:die|alle|den) (?:haende|finger|beine|arme|knochen|hals)`,
      String.raw`(?:te|lui|vous) (?:casser|peter|briser|ecraser) (?:les|la|le) (?:mains?|doigts?|jambes?|bras|gueule|figure|nuque|crane)`,
      String.raw`(?:spezzarti|romperti|spaccarti|spezzargli|rompergli|spaccargli) (?:le|la|il|i) (?:mani|dita|gambe|braccia|faccia|testa|collo|ossa)`,
    ),
  },
  {
    // Veiled threats: harmless words, intimidating together. Held, because
    // "I know where you teach - I'd love to visit!" is fine.
    code: 'THREAT_HINT',
    outcome: 'HOLD',
    message: 'This reads like a threat - an admin checks it before it appears.',
    pattern: any(
      String.raw`i know where you (?:live|teach|work|study|sleep)`,
      String.raw`wait (?:un)?till? i (?:find|catch|get) you`,
      String.raw`you(?:'ll| will) (?:regret|pay for) (?:this|it)`,
      String.raw`ich weiss,? wo du (?:wohnst|unterrichtest|arbeitest|lebst|schlaefst)`,
      String.raw`warte (?:nur,? )?bis ich dich (?:erwische|finde|kriege|treffe)`,
      String.raw`das wirst du (?:bereuen|buessen)`,
      String.raw`je sais ou tu (?:habites|vis|travailles|enseignes|dors|donnes tes cours)`,
      String.raw`attends? (?:que|qu'a ce que) je te (?:trouve|chope|retrouve|croise)`,
      String.raw`tu vas (?:le regretter|me le payer)`,
      String.raw`so dove (?:abiti|vivi|lavori|insegni|dormi)`,
      String.raw`aspetta (?:che|finche) ti (?:trovi|becchi|prenda|incontri)`,
      String.raw`(?:te la faro|la pagherai) pagare`,
    ),
  },
  {
    code: 'HATE',
    outcome: 'BLOCK',
    message: HATE_MESSAGE,
    pattern: any(
      'nigg(?:er|a|ah|az|ers)', 'kikes?', 'spics?', 'chinks?', 'wetbacks?', 'ragheads?', 'towelheads?', 'fa+g{2,}o+ts?', 'trann(?:y|ies)', 'coons?',
      'sieg+ heil', 'heil hitler', 'white power', 'gas the jews', 'jews? (?:are|r) (?:vermin|rats|parasites)', 'untermensch(?:en)?',
      'neger', 'kanaken?', 'schwuchtel(?:n)?', 'judensau', 'kanakenpack',
      'bougnoules?', 'youpins?', 'negros? de merde', 'sale (?:arabe|juif|noir|negre|pede)s?',
      'froci?o', 'negracci?[oa]', 'ebreo di merda',
    ),
  },
  {
    code: 'INSULT',
    outcome: 'HOLD',
    message: INSULT_MESSAGE,
    pattern: any(
      phrase('fuck you'), phrase('fuck off'), phrase('piece of shit'), phrase('son of a bitch'), 'retards?', 'cunts?', 'whores?', 'motherfuckers?',
      phrase('fick dich'), 'hurensohn', 'wichser', 'missgeburt', 'arschl(?:och|oecher)', 'fotze',
      phrase('va te faire foutre'), phrase('ta gueule'), 'conn(?:ard|arde|asse|e)s?', 'salop(?:e|es|ard|ards)', 'encule', phrase('fils de pute'), 'pede',
      'vaffanculo', 'stronz[aoie]', 'puttan[ae]', phrase('figlio di puttana'), 'coglione',
    ),
  },
  {
    code: 'SPAM',
    outcome: 'HOLD',
    message: SPAM_MESSAGE,
    pattern: any(
      'viagra', 'cialis', 'casino', 'onlyfans', 'porn', 'xxx', phrase('crypto giveaway'), phrase('free money'), phrase('make money fast'),
      phrase('work from home'), phrase('dm me on whatsapp'), phrase('whatsapp me'), phrase('telegram me'), phrase('investment opportunity'), 'forex', 'binary options',
    ),
  },
];

// --- Links -----------------------------------------------------------------

// Always allowed (with their subdomains), besides our own domains.
export const ALLOWED_DOMAINS = [
  'youtube.com', 'youtu.be', 'youtube-nocookie.com', 'vimeo.com', 'soundcloud.com', 'spotify.com', 'bandcamp.com', 'music.apple.com',
  'wikipedia.org', 'wikimedia.org', 'imslp.org', 'gallica.bnf.fr', 'bnf.fr', 'archive.org', 'musopen.org', 'openscore.cc', 'musescore.com', 'europeana.eu',
];

// Link shorteners hide where a link goes.
export const SHORTENER_DOMAINS = [
  'bit.ly', 'tinyurl.com', 't.co', 'goo.gl', 'ow.ly', 'is.gd', 'buff.ly', 'rebrand.ly', 'cutt.ly', 'shorturl.at', 'tiny.cc', 'rb.gy', 's.id', 't.ly', 'v.gd', 'bl.ink', 'lnkd.in', 'shorte.st', 'adf.ly', 'qr.ae', 'trib.al',
];

const DANGEROUS_FILE = /\.(?:exe|msi|bat|cmd|com|scr|pif|vbs|js|jar|apk|dmg|pkg|deb|rpm|sh|ps1|zip|rar|7z|tar|gz|iso)$/i;

const TLDS = 'com|net|org|io|co|ch|de|fr|it|uk|ru|xyz|top|info|biz|ly|me|app|site|online|shop|click|link|live|tk|ml|ga|cf|gq|cn|in|us|eu|at|es|nl|be|pl|br|tv|gg|to|cc|coach|music|dev|ai|li';
const LINK_PATTERN = new RegExp(
  String.raw`\b(?:[a-z][a-z0-9+.-]*:\/\/[^\s<>()"'\]]+|www\.[^\s<>()"'\]]+|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.(?:${TLDS})\b(?:\/[^\s<>()"'\]]*)?)`,
  'gi',
);
// Markdown link and image targets: [text](target), ![alt](target).
const MARKDOWN_TARGET = /\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;

export type ParsedLink = { raw: string; host: string | null; protocol: string | null; path: string };

export function extractLinks(text: string): ParsedLink[] {
  const found = new Map<string, ParsedLink>();
  const add = (raw: string) => {
    const trimmed = raw.replace(/[.,;:!?)\]]+$/, '');
    if (!trimmed || found.has(trimmed)) return;
    // Relative links (/courses/...) and e-mail addresses are ours or harmless.
    if (trimmed.startsWith('/') || trimmed.startsWith('#') || /^mailto:/i.test(trimmed)) return;
    const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed);
    const candidate = hasScheme ? trimmed : `https://${trimmed}`;
    try {
      const url = new URL(candidate);
      found.set(trimmed, { raw: trimmed, host: url.hostname.toLowerCase().replace(/\.$/, '') || null, protocol: url.protocol, path: url.pathname });
    } catch {
      found.set(trimmed, { raw: trimmed, host: null, protocol: hasScheme ? trimmed.split(':')[0].toLowerCase() + ':' : null, path: '' });
    }
  };
  for (const match of text.matchAll(MARKDOWN_TARGET)) add(match[1]);
  // E-mail addresses are not links ("name@example.com").
  const withoutEmails = text.replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, ' ');
  for (const match of withoutEmails.matchAll(LINK_PATTERN)) add(match[0]);
  return [...found.values()];
}

const domainMatches = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

function isIpHost(host: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.startsWith('[') || /^[0-9a-f:]+$/i.test(host) && host.includes(':');
}

export function checkLinks(links: ParsedLink[], ctx: FilterContext): FilterReason[] {
  const reasons: FilterReason[] = [];
  const own = (ctx.ownDomains ?? ['mymusic.coach']).map((domain) => domain.toLowerCase());
  const domainRules = (ctx.rules ?? []).filter((rule) => rule.kind === 'DOMAIN' && rule.enabled !== false);
  const external: ParsedLink[] = [];
  for (const link of links) {
    const host = link.host;
    if (link.protocol && link.protocol !== 'https:' && link.protocol !== 'http:') {
      reasons.push({ code: 'LINK_SCHEME', outcome: 'BLOCK', message: 'Only web links (https://) are allowed.', detail: link.raw });
      continue;
    }
    if (!host || !link.protocol) {
      reasons.push({ code: 'LINK_INVALID', outcome: 'BLOCK', message: 'This link is not valid.', detail: link.raw });
      continue;
    }
    if (link.protocol === 'http:') {
      reasons.push({ code: 'LINK_HTTP', outcome: 'BLOCK', message: 'Please link with https:// - unencrypted links are not allowed.', detail: link.raw });
      continue;
    }
    if (isIpHost(host)) {
      reasons.push({ code: 'LINK_IP', outcome: 'BLOCK', message: 'Links to bare IP addresses are not allowed.', detail: host });
      continue;
    }
    if (host.split('.').some((label) => label.startsWith('xn--'))) {
      reasons.push({ code: 'LINK_LOOKALIKE', outcome: 'BLOCK', message: 'This link uses look-alike letters and is not allowed.', detail: host });
      continue;
    }
    if (SHORTENER_DOMAINS.some((domain) => domainMatches(host, domain))) {
      reasons.push({ code: 'LINK_SHORTENER', outcome: 'BLOCK', message: 'Shortened links hide where they go - please use the full link.', detail: host });
      continue;
    }
    if (DANGEROUS_FILE.test(link.path)) {
      reasons.push({ code: 'LINK_FILE', outcome: 'BLOCK', message: 'Links to programs or archives are not allowed.', detail: link.raw });
      continue;
    }
    const rule = domainRules.find((entry) => domainMatches(host, entry.pattern.toLowerCase().replace(/^\*\./, '')));
    if (rule?.action === 'BLOCK') {
      reasons.push({ code: 'LINK_DENIED', outcome: 'BLOCK', message: 'Links to this website are not allowed.', detail: host });
      continue;
    }
    if (rule?.action === 'HOLD') {
      reasons.push({ code: 'LINK_REVIEW', outcome: 'HOLD', message: 'Links to this website are checked by an admin first.', detail: host });
      continue;
    }
    if (own.some((domain) => domainMatches(host, domain))) continue;
    external.push(link);
    if (rule?.action === 'ALLOW' || ALLOWED_DOMAINS.some((domain) => domainMatches(host, domain))) continue;
    reasons.push({ code: 'LINK_UNKNOWN', outcome: 'HOLD', message: 'Links to other websites are checked by an admin first.', detail: host });
  }
  if (links.length > 3) {
    reasons.push({ code: 'LINK_MANY', outcome: 'HOLD', message: 'More than 3 links - an admin checks it first.' });
  }
  const now = ctx.now ?? new Date();
  if (external.length > 0 && now.getTime() - ctx.authorCreatedAt.getTime() < 24 * 3600 * 1000) {
    reasons.push({ code: 'LINK_NEW_ACCOUNT', outcome: 'HOLD', message: 'Links from accounts younger than a day are checked by an admin first.' });
  }
  return reasons;
}

// --- Text ------------------------------------------------------------------

// An admin TEXT rule's pattern, compiled once; invalid patterns are skipped
// (the admin form refuses them when saved).
export function compileAdminPattern(pattern: string): RegExp | null {
  try {
    return new RegExp(pattern, 'iu');
  } catch {
    return null;
  }
}

export function checkText(text: string, ctx: FilterContext): FilterReason[] {
  const reasons: FilterReason[] = [];
  const normalised = normaliseForFilter(text);
  for (const rule of BUILT_IN_RULES) {
    const match = normalised.match(rule.pattern);
    if (match) reasons.push({ code: rule.code, outcome: rule.outcome, message: rule.message, detail: match[0].trim() });
  }
  for (const rule of ctx.rules ?? []) {
    if (rule.kind !== 'TEXT' || rule.enabled === false || (rule.action !== 'HOLD' && rule.action !== 'BLOCK')) continue;
    const pattern = compileAdminPattern(rule.pattern);
    const match = pattern ? normalised.match(pattern) : null;
    if (match) {
      reasons.push({
        code: `RULE_${rule.category}`.toUpperCase(),
        outcome: rule.action,
        message: rule.action === 'BLOCK' ? 'This text contains words that are not allowed here.' : 'This text is checked by an admin before it appears.',
        detail: match[0].trim(),
      });
    }
  }
  // Shouting: a longer text written in capital letters only.
  const letters = text.replace(/[^\p{L}]/gu, '');
  const upper = letters.replace(/[^\p{Lu}]/gu, '');
  if (letters.length >= 30 && upper.length / letters.length > 0.8) {
    reasons.push({ code: 'SHOUTING', outcome: 'HOLD', message: 'Text in capital letters only is checked by an admin first.' });
  }
  if (ctx.recentTexts?.some((recent) => normaliseForFilter(recent) === normalised)) {
    reasons.push({ code: 'REPEATED', outcome: 'HOLD', message: 'You posted the same text already - an admin checks it first.' });
  }
  return reasons;
}

export function runContentFilter(text: string, ctx: FilterContext): FilterResult {
  const reasons = [...checkText(text, ctx), ...checkLinks(extractLinks(text), ctx)];
  const outcome = reasons.reduce<FilterOutcome>((worst, reason) => (RANK[reason.outcome] > RANK[worst] ? reason.outcome : worst), 'ALLOW');
  return { outcome, stage: 'REGEX', reasons };
}

// What the writer sees: one line per distinct problem, worst first.
export function filterMessages(result: FilterResult): string[] {
  const seen = new Set<string>();
  return [...result.reasons]
    .sort((a, b) => RANK[b.outcome] - RANK[a.outcome])
    .map((reason) => (reason.detail && reason.code.startsWith('LINK') ? `${reason.message} (${reason.detail})` : reason.message))
    .filter((line) => (seen.has(line) ? false : (seen.add(line), true)));
}

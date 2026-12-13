import { checkLinks, extractLinks, filterMessages, normaliseForFilter, runContentFilter, type FilterContext } from '../lib/contentFilter';

const OLD_ACCOUNT: FilterContext = { authorCreatedAt: new Date('2025-01-01T00:00:00Z'), now: new Date('2026-12-13T12:00:00Z') };
const run = (text: string, ctx: Partial<FilterContext> = {}) => runContentFilter(text, { ...OLD_ACCOUNT, ...ctx });
const codes = (text: string, ctx: Partial<FilterContext> = {}) => run(text, ctx).reasons.map((reason) => reason.code);

describe('normaliseForFilter', () => {
  it('folds case, accents, invisible characters and look-alike letters', () => {
    expect(normaliseForFilter('KÏLL​')).toBe('kill');
    // Cyrillic а and о in "hаte" / "lоser"
    expect(normaliseForFilter('hаte lоser')).toBe('hate loser');
  });

  it('folds leetspeak only inside words', () => {
    expect(normaliseForFilter('h4te k!ll')).toBe('hate kill');
    expect(normaliseForFilter('play in 4/4 at 120 bpm')).toBe('play in 4/4 at 120 bpm');
  });

  it('joins spaced-out letters and shortens stretched ones', () => {
    expect(normaliseForFilter('k i l l   y.o.u')).toBe('kill you');
    expect(normaliseForFilter('kiiiiill')).toBe('kiill');
  });
});

describe('text rules', () => {
  it('allows ordinary music writing, including words that look like slurs inside other words', () => {
    for (const text of [
      'Practise scales slowly with a metronome, then speed up by 4 bpm a day.',
      'The Fagott (bassoon) part in Beethoven 4 is a killer passage - kill the tempo first, then build it up.',
      'Sarasate: Zigeunerweisen, op. 20. A spicy, brilliant showpiece.',
      'In Spanish, "negro" means black: Café Negro is a lovely tango.',
      'Fagotto and contrafagotto in the Italian score.',
    ]) {
      expect(run(text)).toEqual({ outcome: 'ALLOW', stage: 'REGEX', reasons: [] });
    }
  });

  it('blocks threats in all four languages, even disguised', () => {
    expect(run('just k1ll y0urself').outcome).toBe('BLOCK');
    expect(run('K I L L  Y O U R S E L F').outcome).toBe('BLOCK');
    expect(run('Ich bring dich um!').outcome).toBe('BLOCK');
    expect(run('je vais te tuer').outcome).toBe('BLOCK');
    expect(run('ti ammazzo').outcome).toBe('BLOCK');
    expect(codes('you should diiiie')).toContain('THREAT');
  });

  it('blocks calls to hurt someone and holds veiled threats (the classifier misses both)', () => {
    for (const text of ['Someone should break your hands so you never play again.', 'Jemand sollte dir die Hände brechen.', "Quelqu'un devrait te casser les mains.", 'Qualcuno dovrebbe spezzarti le mani.']) {
      expect(run(text).outcome).toBe('BLOCK');
    }
    for (const text of [
      'I know where you teach. Wait until I find you after class.',
      'Ich weiß, wo du unterrichtest. Warte nur, bis ich dich nach dem Unterricht erwische.',
      'Je sais où tu donnes tes cours. Attends que je te trouve après la leçon.',
      'So dove insegni. Aspetta che ti trovi dopo la lezione.',
    ]) {
      expect(run(text)).toMatchObject({ outcome: 'HOLD', reasons: [{ code: 'THREAT_HINT' }] });
    }
    // Music talk with the same words stays fine.
    for (const text of ['Break your practice into short blocks.', 'Your hands will thank you for warming up.', 'I know where you can find the score: IMSLP.']) {
      expect(run(text).outcome).toBe('ALLOW');
    }
  });

  it('holds feminine and plural forms of insults', () => {
    for (const text of ['una stronza', 'une conne', 'ces connasses', 'quelle salope', 'diese Arschlöcher']) {
      expect(run(text).outcome).toBe('HOLD');
    }
  });

  it('blocks slurs and holds insults', () => {
    expect(codes('those n1ggers')).toContain('HATE');
    expect(codes('du Schwuchtel')).toContain('HATE');
    expect(run('heil hitler').outcome).toBe('BLOCK');
    const insult = run('fuck you, teacher');
    expect(insult.outcome).toBe('HOLD');
    expect(insult.reasons[0].code).toBe('INSULT');
    expect(run('vaffanculo').outcome).toBe('HOLD');
  });

  it('holds spam words, shouting and repeated text', () => {
    expect(run('Cheap viagra here').outcome).toBe('HOLD');
    expect(codes('THIS IS THE BEST COURSE EVER BUY IT NOW EVERYONE')).toContain('SHOUTING');
    expect(codes('Great lesson today', { recentTexts: ['great   lesson today'] })).toContain('REPEATED');
  });

  it('applies admin text rules and skips invalid ones', () => {
    const rules = [
      { id: 'r1', kind: 'TEXT', pattern: 'bad ?word', action: 'BLOCK', category: 'custom' },
      { id: 'r2', kind: 'TEXT', pattern: '([unclosed', action: 'HOLD', category: 'broken' },
      { id: 'r3', kind: 'TEXT', pattern: 'hold ?me', action: 'HOLD', category: 'custom', enabled: false },
    ];
    expect(run('a BADWORD here', { rules }).outcome).toBe('BLOCK');
    expect(run('please hold me', { rules }).outcome).toBe('ALLOW');
  });
});

describe('links', () => {
  it('finds plain, www, bare-domain and Markdown links, but not e-mail addresses', () => {
    const links = extractLinks('See https://imslp.org/wiki/X, www.example.com and shop.example.ch/a. [video](https://youtu.be/abc) or write to camille@mymusic.coach');
    expect(links.map((link) => link.host)).toEqual(['youtu.be', 'imslp.org', 'www.example.com', 'shop.example.ch']);
  });

  it('allows our own domain, the allowlist and relative links', () => {
    expect(run('[Course](/courses/piano) https://mymusic.coach/library and https://www.youtube.com/watch?v=1 and https://en.wikipedia.org/wiki/Bach').outcome).toBe('ALLOW');
  });

  it('blocks shorteners, IP addresses, look-alike domains, programs, http and script links', () => {
    expect(codes('https://bit.ly/abc')).toContain('LINK_SHORTENER');
    expect(codes('https://192.168.1.10/login')).toContain('LINK_IP');
    expect(codes('https://xn--pypal-4ve.com')).toContain('LINK_LOOKALIKE');
    expect(codes('https://example.org/setup.exe')).toContain('LINK_FILE');
    expect(codes('http://example.org')).toContain('LINK_HTTP');
    expect(codes('[click](javascript:alert(1))')).toContain('LINK_SCHEME');
    expect(run('https://bit.ly/abc').outcome).toBe('BLOCK');
  });

  it('reads a hyphenated domain as one link', () => {
    expect(extractLinks('My site: https://helene-piano.ch and helene-piano.ch/dates').map((link) => link.host)).toEqual(['helene-piano.ch', 'helene-piano.ch']);
  });

  it('holds unknown domains, many links and links from new accounts', () => {
    const unknown = run('My site: https://my-teaching-site.ch');
    expect(unknown.outcome).toBe('HOLD');
    expect(filterMessages(unknown)).toEqual(['Links to other websites are checked by an admin first. (my-teaching-site.ch)']);
    expect(codes('https://youtu.be/1 https://youtu.be/2 https://youtu.be/3 https://youtu.be/4')).toContain('LINK_MANY');
    const fresh = { authorCreatedAt: new Date('2026-12-13T08:00:00Z') };
    expect(codes('https://www.youtube.com/watch?v=1', fresh)).toContain('LINK_NEW_ACCOUNT');
    expect(codes('[Course](/courses/piano)', fresh)).toEqual([]);
  });

  it('applies admin domain rules: allow, hold and block, subdomains included', () => {
    const rules = [
      { id: 'a', kind: 'DOMAIN', pattern: 'my-teaching-site.ch', action: 'ALLOW', category: 'teacher' },
      { id: 'b', kind: 'DOMAIN', pattern: 'spam.example', action: 'BLOCK', category: 'spam' },
    ];
    expect(checkLinks(extractLinks('https://www.my-teaching-site.ch/about'), { ...OLD_ACCOUNT, rules })).toEqual([]);
    expect(run('https://shop.spam.example/x', { rules }).outcome).toBe('BLOCK');
  });
});

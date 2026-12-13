import { moderate, outsideLinks, parseThreshold, redirectReasons, UNAVAILABLE_REASON, type ServiceAnswer } from '../lib/moderation';

const ctx = { authorCreatedAt: new Date('2025-01-01T00:00:00Z'), ownDomains: ['mymusic.coach'], rules: [] as any[] };
const store = (value: string | null = null) => ({ adminSetting: { findUnique: async () => (value === null ? null : { value }) } });
const answer = (extra: Partial<ServiceAnswer> = {}): ServiceAnswer => ({
  outcome: 'ALLOW', reasons: [], toxicity: 0.01, language: 'en', links: [], model: { name: 'textdetox/xlmr', revision: '38ab1b77bd3f' }, ms: 90, ...extra,
});
const service = (body: ServiceAnswer | Error) => {
  const calls: any[] = [];
  const fetchImpl = (async (url: string, init: any) => {
    calls.push({ url, body: JSON.parse(init.body) });
    if (body instanceof Error) throw body;
    return new Response(JSON.stringify(body), { status: 200 });
  }) as any;
  return { calls, fetchImpl };
};
const URL = 'http://moderation:8000';

describe('two-stage moderation', () => {
  it('runs only the regex rules when the service is not configured', async () => {
    const { calls, fetchImpl } = service(answer());
    const result = await moderate(store(), 'Nice article, thanks!', ctx, { url: null, fetchImpl });
    expect(result).toEqual({ outcome: 'ALLOW', stage: 'REGEX', reasons: [] });
    expect(calls).toHaveLength(0);
  });

  it('never asks the service about a text the rules already refuse', async () => {
    const { calls, fetchImpl } = service(answer());
    expect((await moderate(store(), 'I will kill you', ctx, { url: URL, fetchImpl })).outcome).toBe('BLOCK');
    expect(calls).toHaveLength(0);
  });

  it('adds the model finding, with the score, and sends the admin threshold and outside links', async () => {
    const { calls, fetchImpl } = service(answer({
      outcome: 'HOLD', toxicity: 0.97, language: 'de',
      reasons: [{ code: 'MODEL_TOXIC', outcome: 'HOLD', message: 'This may come across as hurtful - an admin checks it before it appears.', detail: 'toxicity 0.97 (threshold 0.75, de)' }],
    }));
    const result = await moderate(store('0.75'), 'Du Versager. Mehr auf https://my-studio.ch und [Kurse](/courses) und https://mymusic.coach/blog', ctx, { url: URL, fetchImpl });
    expect(calls[0]).toEqual({ url: `${URL}/v1/check`, body: { text: expect.any(String), links: ['https://my-studio.ch'], holdThreshold: 0.75 } });
    expect(result.stage).toBe('REGEX+MODEL');
    expect(result.outcome).toBe('HOLD');
    expect(result.reasons.map((r) => r.code)).toEqual(['LINK_UNKNOWN', 'MODEL_TOXIC']);
    expect(result.model).toBe('textdetox/xlmr@38ab1b7');
  });

  it('the model can never refuse: a BLOCK from the service is ignored', async () => {
    const { fetchImpl } = service(answer({ outcome: 'HOLD', reasons: [{ code: 'X', outcome: 'BLOCK', message: 'no' }] }));
    expect((await moderate(store(), 'Fine text', ctx, { url: URL, fetchImpl })).outcome).toBe('ALLOW');
  });

  it('applies the link rules to where a link really leads', async () => {
    const links = [
      { url: 'https://harmless.example/a', finalUrl: 'https://bit.ly/x', hops: ['https://bit.ly/x'], error: null },
      { url: 'https://ok.example/b', finalUrl: 'https://other.example/c', hops: ['https://other.example/c'], error: null },
      { url: 'https://ok.example/c', finalUrl: 'https://ok.example/c', hops: [], error: 'PRIVATE_ADDRESS' },
      { url: 'https://denied-start.example', finalUrl: 'https://casino.example/', hops: ['https://casino.example/'], error: null },
    ];
    const rules = [{ id: 'r', kind: 'DOMAIN', pattern: 'casino.example', action: 'BLOCK', category: 'SPAM', enabled: true }];
    const reasons = redirectReasons(links, { ...ctx, rules });
    expect(reasons.map((r) => `${r.outcome} ${r.detail}`)).toEqual([
      'BLOCK harmless.example → bit.ly',
      'HOLD https://ok.example/c',
      'BLOCK denied-start.example → casino.example',
    ]);
    const { fetchImpl } = service(answer({ links: links.slice(0, 1) }));
    const result = await moderate(store(), 'See https://harmless.example/a', ctx, { url: URL, fetchImpl });
    expect(result.outcome).toBe('BLOCK');
  });

  it('holds texts with outside links when the service is down - nothing with a link goes live unchecked', async () => {
    const down = service(new Error('connect ECONNREFUSED'));
    const log: string[] = [];
    const withLink = await moderate(store(), 'Great piece, see https://imslp.org/wiki/Bach', ctx, { url: URL, fetchImpl: down.fetchImpl, log: (m) => log.push(m) });
    expect(withLink).toEqual({ outcome: 'HOLD', stage: 'REGEX (stage 2 unavailable)', reasons: [UNAVAILABLE_REASON] });
    expect(log[0]).toContain('ECONNREFUSED');
    const ownLink = await moderate(store(), 'Read [our courses](/courses) and https://mymusic.coach/blog', ctx, { url: URL, fetchImpl: down.fetchImpl, log: () => {} });
    expect(ownLink.outcome).toBe('ALLOW');
    const plain = await moderate(store(), 'Great piece!', ctx, { url: URL, fetchImpl: down.fetchImpl, log: () => {} });
    expect(plain.outcome).toBe('ALLOW');
  });

  it('reads the threshold setting defensively', () => {
    expect(parseThreshold('0.7')).toBe(0.7);
    for (const bad of [null, '', 'abc', '0.2', '1.5']) expect(parseThreshold(bad as any)).toBe(0.8);
  });

  it('sends at most five outside links', () => {
    const text = Array.from({ length: 8 }, (_, i) => `https://site${i}.example/`).join(' ');
    expect(outsideLinks(text, ctx)).toHaveLength(5);
  });
});

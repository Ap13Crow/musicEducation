import { checkRelease, releaseLimits, type RightsSettings } from '../lib/digitisationRights.js';

const SETTINGS: RightsSettings = { historicCutoffYear: 1925, composerDeathYears: 71, commercialCdFromYear: 1982, moderationRequired: true };
const NOW = new Date('2026-12-13T12:00:00Z');

describe('copyright rule for publishing a recording', () => {
  it('limits: published by 1925, composers died by 1955 (in 2026)', () => {
    expect(releaseLimits(SETTINGS, NOW)).toEqual({ latestPublishedYear: 1925, latestComposerDeathYear: 1955 });
    // The 101-year rule moves on; the cutoff setting caps it.
    expect(releaseLimits({ ...SETTINGS, historicCutoffYear: 1950 }, new Date('2040-01-01'))).toEqual({ latestPublishedYear: 1939, latestComposerDeathYear: 1969 });
  });

  it('own recordings pass (the owner declares the rights)', () => {
    expect(checkRelease({ basis: 'OWN' }, SETTINGS, NOW)).toEqual({ ok: true });
  });

  it('a 1912 Caruso record of Verdi passes', () => {
    expect(checkRelease({ basis: 'HISTORIC', firstPublishedYear: 1912, composers: [{ name: 'Verdi', deathYear: 1901 }] }, SETTINGS, NOW)).toEqual({ ok: true });
  });

  it('a recording published after the limit is refused with the reason', () => {
    const check = checkRelease({ basis: 'HISTORIC', firstPublishedYear: 1958, composers: [{ name: 'Bach', deathYear: 1750 }] }, SETTINGS, NOW);
    expect(check).toEqual({ ok: false, reason: expect.stringContaining('after 1925') });
  });

  it('a composer who died too recently is refused, by name', () => {
    const check = checkRelease({ basis: 'HISTORIC', firstPublishedYear: 1920, composers: [{ name: 'Verdi', deathYear: 1901 }, { name: 'Ravel', deathYear: 1937 }, { name: 'Stravinsky', deathYear: 1971 }] }, SETTINGS, NOW);
    expect(check).toEqual({ ok: false, reason: expect.stringContaining('Stravinsky (died 1971)') });
  });

  it('traditional music needs no death year', () => {
    expect(checkRelease({ basis: 'HISTORIC', firstPublishedYear: 1910, composers: [{ name: '', traditional: true }] }, SETTINGS, NOW)).toEqual({ ok: true });
  });

  it('asks for what is missing', () => {
    expect(checkRelease({ basis: 'HISTORIC', composers: [{ name: 'Verdi', deathYear: 1901 }] }, SETTINGS, NOW)).toEqual({ ok: false, reason: expect.stringContaining('first published') });
    expect(checkRelease({ basis: 'HISTORIC', firstPublishedYear: 1910, composers: [] }, SETTINGS, NOW)).toEqual({ ok: false, reason: expect.stringContaining('Name the composer') });
    expect(checkRelease({ basis: 'HISTORIC', firstPublishedYear: 1910, composers: [{ name: 'Verdi' }] }, SETTINGS, NOW)).toEqual({ ok: false, reason: expect.stringContaining('year Verdi died') });
    expect(checkRelease({ basis: 'X' as any }, SETTINGS, NOW).ok).toBe(false);
  });
});

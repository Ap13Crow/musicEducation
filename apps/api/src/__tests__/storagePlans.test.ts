import {
  DEFAULT_STORAGE_PLANS,
  StoragePlanError,
  localPriceCents,
  parseStoragePlans,
  storageSubscriptionActive,
  validateStoragePlans,
} from '../lib/storagePlans.js';
import { graceDeadline, graceStep, pickForDeletion } from '../lib/storageGrace.js';
import { linkToken, verifyLinkToken } from '../lib/signedLinks.js';

// ECB style: units per 1 EUR.
const FX = { EUR: 1, CHF: 0.94, USD: 1.08, GBP: 0.85 };
const DAY = 24 * 60 * 60 * 1000;
const START = new Date('2026-12-01T10:00:00Z');
const at = (days: number) => new Date(START.getTime() + days * DAY);

describe('storage plans: settings', () => {
  it('defaults to Storage 20/50/100/200 for CHF 5/10/15/20', () => {
    expect(parseStoragePlans(null)).toEqual(DEFAULT_STORAGE_PLANS);
    expect(DEFAULT_STORAGE_PLANS.map((plan) => [plan.gigabytes, plan.priceChf])).toEqual([[20, 5], [50, 10], [100, 15], [200, 20]]);
  });

  it('a broken setting falls back to the defaults', () => {
    expect(parseStoragePlans('not json')).toEqual(DEFAULT_STORAGE_PLANS);
    expect(parseStoragePlans('[{"id":"X","gigabytes":0,"priceChf":5}]')).toEqual(DEFAULT_STORAGE_PLANS);
  });

  it('validates and sorts plans by size', () => {
    expect(validateStoragePlans([{ id: 's50', gigabytes: 50, priceChf: 10 }, { id: 'S20', gigabytes: 20, priceChf: 5.005 }])).toEqual([
      { id: 'S20', gigabytes: 20, priceChf: 5.01 },
      { id: 'S50', gigabytes: 50, priceChf: 10 },
    ]);
  });

  it('refuses duplicate ids, fractional GB, free plans and empty lists', () => {
    expect(() => validateStoragePlans([{ id: 'A', gigabytes: 20, priceChf: 5 }, { id: 'a', gigabytes: 50, priceChf: 10 }])).toThrow(StoragePlanError);
    expect(() => validateStoragePlans([{ id: 'A', gigabytes: 2.5, priceChf: 5 }])).toThrow(/whole number/);
    expect(() => validateStoragePlans([{ id: 'A', gigabytes: 20, priceChf: 0 }])).toThrow(/CHF 1/);
    expect(() => validateStoragePlans([])).toThrow(/between 1 and 8/);
  });
});

describe('storage plans: prices in the person currency', () => {
  it('CHF stays exact', () => {
    expect(localPriceCents(5, 'CHF', FX)).toBe(500);
    expect(localPriceCents(7.5, 'CHF', FX)).toBe(750);
  });

  it('converts at the ECB rate and rounds to a whole unit', () => {
    // 5 CHF = 5.32 EUR -> 5; 15 CHF = 17.23 USD -> 17; 20 CHF = 18.09 GBP -> 18
    expect(localPriceCents(5, 'EUR', FX)).toBe(500);
    expect(localPriceCents(15, 'USD', FX)).toBe(1700);
    expect(localPriceCents(20, 'GBP', FX)).toBe(1800);
  });

  it('never rounds down to nothing', () => {
    expect(localPriceCents(1, 'GBP', { ...FX, GBP: 0.3 })).toBe(100);
  });

  it('refuses a missing rate', () => {
    expect(() => localPriceCents(5, 'USD', { EUR: 1, CHF: 0.94 })).toThrow(/exchange rate/);
  });
});

describe('storage plans: active', () => {
  it('active, trialing and past_due count until the period ends', () => {
    expect(storageSubscriptionActive({ status: 'active', currentPeriodEnd: at(30) }, START)).toBe(true);
    expect(storageSubscriptionActive({ status: 'past_due', currentPeriodEnd: at(1) }, START)).toBe(true);
    expect(storageSubscriptionActive({ status: 'active', currentPeriodEnd: at(-1) }, START)).toBe(false);
    expect(storageSubscriptionActive({ status: 'canceled', currentPeriodEnd: at(30) }, START)).toBe(false);
    expect(storageSubscriptionActive(null, START)).toBe(false);
  });
});

describe('grace period after a plan ends', () => {
  const state = (overBytes: number, since: Date | null, reminders: number) => ({ overBytes, overQuotaSince: since, graceReminders: reminders });

  it('nothing to do within the space', () => {
    expect(graceStep(state(0, null, 0), START)).toEqual({ kind: 'NONE' });
    expect(graceStep(state(-5, null, 0), START)).toEqual({ kind: 'NONE' });
  });

  it('starts with the first e-mail on day 0', () => {
    expect(graceStep(state(1, null, 0), START)).toEqual({ kind: 'START' });
  });

  it('reminds on day 5 and day 9, once each', () => {
    expect(graceStep(state(1, START, 1), at(4.9))).toEqual({ kind: 'NONE' });
    expect(graceStep(state(1, START, 1), at(5))).toEqual({ kind: 'REMIND', reminder: 2 });
    expect(graceStep(state(1, START, 2), at(6))).toEqual({ kind: 'NONE' });
    expect(graceStep(state(1, START, 2), at(9.2))).toEqual({ kind: 'REMIND', reminder: 3 });
    expect(graceStep(state(1, START, 3), at(9.9))).toEqual({ kind: 'NONE' });
  });

  it('a missed run sends one catch-up e-mail, not several', () => {
    expect(graceStep(state(1, START, 1), at(9.5))).toEqual({ kind: 'REMIND', reminder: 3 });
  });

  it('deletes on day 10', () => {
    expect(graceStep(state(1, START, 3), at(10))).toEqual({ kind: 'DELETE' });
    expect(graceDeadline(START)).toEqual(at(10));
  });

  it('ends when usage fits again (deleted, published)', () => {
    expect(graceStep(state(0, START, 2), at(6))).toEqual({ kind: 'CLEAR' });
  });
});

describe('which recordings go on day 10', () => {
  const MB = 1_000_000;
  const counted = new Map([['a', 400 * MB], ['b', 300 * MB], ['c', 200 * MB], ['shared', 100 * MB]]);

  it('in the given order until usage fits', () => {
    const candidates = [
      { id: '1', title: 'Newest', files: [{ sha256: 'a', size: 400 * MB }] },
      { id: '2', title: 'Middle', files: [{ sha256: 'b', size: 300 * MB }] },
      { id: '3', title: 'Oldest', files: [{ sha256: 'c', size: 200 * MB }] },
    ];
    // 1000 MB used, 500 MB allowed: deleting 'Newest' (400) is not enough, 'Middle' too.
    expect(pickForDeletion(candidates, counted, 500 * MB).map((item) => item.title)).toEqual(['Newest', 'Middle']);
    expect(pickForDeletion(candidates, counted, 1000 * MB)).toEqual([]);
  });

  it('a file shared by two recordings frees space only when both go', () => {
    const candidates = [
      { id: '1', title: 'Take 1', files: [{ sha256: 'shared', size: 100 * MB }] },
      { id: '2', title: 'Take 2', files: [{ sha256: 'shared', size: 100 * MB }] },
      { id: '3', title: 'Big', files: [{ sha256: 'a', size: 400 * MB }] },
    ];
    const small = new Map([['shared', 100 * MB], ['a', 400 * MB]]);
    // 500 used, 450 allowed: Take 1 frees nothing, Take 2 frees 100.
    expect(pickForDeletion(candidates, small, 450 * MB).map((item) => item.id)).toEqual(['1', '2']);
  });
});

describe('signed link for the private recordings ZIP', () => {
  const secret = process.env.JWT_SECRET;
  beforeAll(() => {
    process.env.JWT_SECRET = 'test-secret';
  });
  afterAll(() => {
    process.env.JWT_SECRET = secret;
  });

  it('is bound to the person and the scope', () => {
    const token = linkToken('recordings-zip', 'user-1');
    expect(verifyLinkToken('recordings-zip', 'user-1', token)).toBe(true);
    expect(verifyLinkToken('recordings-zip', 'user-2', token)).toBe(false);
    expect(verifyLinkToken('order-zip', 'user-1', token)).toBe(false);
  });

  it('expires after 6 hours', () => {
    const token = linkToken('recordings-zip', 'user-1', Date.now() - 7 * 60 * 60 * 1000);
    expect(verifyLinkToken('recordings-zip', 'user-1', token)).toBe(false);
  });
});

describe('recording storage capacity (step 5)', () => {
  const { parseGarageDisk, backupCurrent } = require('../lib/storageCapacity');
  it('reads the data volume from Garage metrics', () => {
    const metrics = [
      '# HELP garage_local_disk_avail ...',
      'garage_local_disk_avail{volume="data"} 361530273792',
      'garage_local_disk_avail{volume="metadata"} 1',
      'garage_local_disk_total{volume="data"} 4.21606629376e11',
      'garage_local_disk_total{volume="metadata"} 2',
    ].join('\n');
    expect(parseGarageDisk(metrics)).toEqual({ totalBytes: 421606629376, freeBytes: 361530273792 });
    expect(parseGarageDisk('garage_local_disk_avail{volume="data"} 1')).toBeNull();
    expect(parseGarageDisk('')).toBeNull();
  });
  it('counts a backup check for 35 days', () => {
    const now = Date.parse('2027-01-31T12:00:00Z');
    expect(backupCurrent(null, now)).toBe(false);
    expect(backupCurrent({ checkedAt: '2026-12-28T12:00:00Z', location: 'x', restoredFile: 'y', note: null, checkedBy: 'a' }, now)).toBe(true);
    expect(backupCurrent({ checkedAt: '2026-12-26T11:00:00Z', location: 'x', restoredFile: 'y', note: null, checkedBy: 'a' }, now)).toBe(false);
  });
});

import { DEFAULT_TEACHER_FREE_GB, GB, StorageBudget, formatBytes, parseFreeGb } from '../lib/recordingStorage';

describe('recording space', () => {
  it('reads the free space setting, falling back to 5 GB', () => {
    expect(parseFreeGb(undefined)).toBe(DEFAULT_TEACHER_FREE_GB);
    expect(parseFreeGb('')).toBe(5);
    expect(parseFreeGb('abc')).toBe(5);
    expect(parseFreeGb('-1')).toBe(5);
    expect(parseFreeGb('7.5')).toBe(7.5);
    expect(parseFreeGb('0')).toBe(0);
  });

  it('formats sizes in decimal units', () => {
    expect(formatBytes(5 * GB)).toBe('5 GB');
    expect(formatBytes(25 * GB)).toBe('25 GB');
    expect(formatBytes(1_400_000_000)).toBe('1.4 GB');
    expect(formatBytes(950_000_000)).toBe('950 MB');
    expect(formatBytes(12_000)).toBe('12 KB');
  });

  it('lets files in while they fit, counting a file the person already has as nothing', () => {
    const budget = new StorageBudget({ usedBytes: 4 * GB, limitBytes: 5 * GB, counted: new Map([['known', 2 * GB]]) });
    budget.take('known', 2 * GB, 1);
    budget.take('new-1', 0.6 * GB, 2);
    expect(() => budget.take('new-2', 0.5 * GB, 3)).toThrow('Not enough space for file 3 (500 MB): 400 MB left.');
    // The same new file twice in one recording counts once.
    budget.take('new-1', 0.6 * GB, 4);
  });

  it('says the space is full when nothing is left', () => {
    const budget = new StorageBudget({ usedBytes: 5 * GB, limitBytes: 5 * GB, counted: new Map() });
    try {
      budget.take('x', 1, 1);
      throw new Error('should not fit');
    } catch (error: any) {
      expect(error.message).toMatch(/^Your recording space is full\./);
      expect(error.extensions.code).toBe('STORAGE_FULL');
    }
  });

  it('never limits admins', () => {
    const budget = new StorageBudget({ usedBytes: 900 * GB, limitBytes: null, counted: new Map() });
    expect(() => budget.take('huge', 1000 * GB, 1)).not.toThrow();
  });
});

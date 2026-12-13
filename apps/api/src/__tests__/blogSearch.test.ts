import { searchWords } from '../resolvers/blog';

describe('blog search words', () => {
  it('splits, lowercases, trims punctuation and drops repeats', () => {
    expect(searchWords('  Bach  "Inventions", #Piano bach?')).toEqual(['bach', 'inventions', 'piano']);
  });
  it('ignores empty or non-text input and caps the length', () => {
    expect(searchWords('')).toEqual([]);
    expect(searchWords(undefined)).toEqual([]);
    expect(searchWords(42)).toEqual([]);
    expect(searchWords('a b c d e f g h i j')).toHaveLength(8);
    expect(searchWords('x'.repeat(500))[0]).toHaveLength(100);
  });
});

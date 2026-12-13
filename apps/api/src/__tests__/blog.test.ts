import { excerpt, plainText, readingMinutes, slugify, titleFromBody, uniqueSlug, validateBlogDraft } from '../lib/blog';

describe('blog helpers', () => {
  it('makes readable, ASCII slugs', () => {
    expect(slugify('Üben mit dem Metronom: 5 Tipps')).toBe('ueben-mit-dem-metronom-5-tipps');
    expect(slugify('Chopin – Étude op. 10/3')).toBe('chopin-etude-op-10-3');
    expect(slugify('!!!')).toBe('post');
    expect(slugify('a'.repeat(30) + ' ' + 'b'.repeat(30) + ' ' + 'c'.repeat(30))).toBe('a'.repeat(30) + '-' + 'b'.repeat(30));
  });

  it('finds the first free slug', () => {
    expect(uniqueSlug('practice', new Set())).toBe('practice');
    expect(uniqueSlug('practice', new Set(['practice', 'practice-2']))).toBe('practice-3');
  });

  it('reads Markdown as plain text for reading time and excerpts', () => {
    expect(plainText('# Title\n\nSome **bold** [link](https://x.y) ![alt](/a.png) [[library:abc]]')).toBe('Title Some bold link alt');
    expect(plainText('- one\n- two-part item\n1. three\n\n---\n\nSee https://helene-piano.ch and _this_')).toBe('one two-part item three See https://helene-piano.ch and this');
    expect(readingMinutes('word '.repeat(10))).toBe(1);
    expect(readingMinutes('word '.repeat(1100))).toBe(5);
    expect(excerpt('Short text.', null)).toBe('Short text.');
    expect(excerpt('x', 'The summary')).toBe('The summary');
    expect(excerpt('word '.repeat(100), null, 50).endsWith('…')).toBe(true);
  });

  it('titles a post from its first words', () => {
    expect(titleFromBody('Today my student played her first scale!')).toBe('Today my student played her first scale!');
    expect(titleFromBody('One two three four five six seven eight nine ten eleven twelve thirteen', 40)).toBe('One two three four five six seven eight…');
  });

  it('validates drafts with messages for the author', () => {
    const base = { kind: 'ARTICLE', title: 'Practising', body: 'Text', category: 'PRACTICE' };
    expect(validateBlogDraft(base)).toMatchObject({ ok: true, draft: { title: 'Practising', tags: [], language: 'en' } });
    expect(validateBlogDraft({ ...base, title: '' })).toEqual({ ok: false, error: 'An article needs a title.' });
    expect(validateBlogDraft({ ...base, kind: 'POST', title: '', body: 'A short post' })).toMatchObject({ ok: true, draft: { title: 'A short post' } });
    expect(validateBlogDraft({ ...base, category: 'NOPE' })).toEqual({ ok: false, error: 'Choose a category.' });
    expect(validateBlogDraft({ ...base, coverImageUrl: '/api/files/x.png' })).toMatchObject({ ok: false });
    expect(validateBlogDraft({ ...base, kind: 'POST', body: 'x'.repeat(5001) })).toMatchObject({ ok: false });
    expect(validateBlogDraft({ ...base, tags: ['#Piano', 'piano', ' Jazz '] })).toMatchObject({ ok: true, draft: { tags: ['piano', 'jazz'] } });
  });
});

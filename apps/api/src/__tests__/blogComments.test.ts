import { commentMailRecipients } from '../lib/blogMail';
import { buildThread, cleanCommentBody, validateRuleInput } from '../resolvers/blogComments';

const user = (id: string, enabled = true) => ({ id, email: `${id}@x.test`, profile: { displayName: id, blogCommentEmailEnabled: enabled } });

describe('blog comments', () => {
  it('tidies comment text', () => {
    expect(cleanCommentBody('  a  \r\n\r\n\r\n\r\nb \n')).toBe('a\n\nb');
  });

  it('e-mails each person once, never the writer, only with the setting on', () => {
    expect(commentMailRecipients({ commenterId: 'c', postAuthor: user('p'), parentAuthor: user('r') }).map((r) => `${r.user.id}:${r.reason}`)).toEqual(['r:REPLY', 'p:POST']);
    expect(commentMailRecipients({ commenterId: 'c', postAuthor: user('p'), parentAuthor: user('p') }).map((r) => `${r.user.id}:${r.reason}`)).toEqual(['p:REPLY']);
    expect(commentMailRecipients({ commenterId: 'p', postAuthor: user('p'), parentAuthor: user('r', false) })).toEqual([]);
  });

  it('builds a one-level thread with placeholders only where replies remain', () => {
    const author = { id: 'a', role: 'STUDENT', profile: { displayName: 'A' }, teacherProfile: null };
    const row = (id: string, status: string, parentId: string | null = null, authorId = 'a') => ({ id, postId: 'p', parentId, body: id, status, authorId, author, heldReasons: [], reportCount: 0, createdAt: new Date(), editedAt: null });
    const rows = [row('1', 'VISIBLE'), row('2', 'REMOVED'), row('2r', 'VISIBLE', '2'), row('3', 'DELETED'), row('4', 'HELD', null, 'me'), row('1h', 'HELD', '1')];
    const visitor = buildThread(rows, null, 'x', new Set());
    expect(visitor.map((c) => `${c.id}:${c.body}:${c.replies.length}`)).toEqual(['1:1:0', '2::1']);
    const writer = buildThread(rows, { id: 'me', role: 'STUDENT' }, 'x', new Set(['1']));
    expect(writer.map((c) => c.id)).toEqual(['1', '2', '4']);
    expect(writer[0].reportedByMe).toBe(true);
  });

  it('checks admin rules', () => {
    expect(validateRuleInput({ kind: 'DOMAIN', pattern: 'http://WWW.Example.com/x', action: 'BLOCK', category: 'bad links' })).toMatchObject({ pattern: 'example.com', category: 'BAD_LINKS' });
    expect(() => validateRuleInput({ kind: 'DOMAIN', pattern: 'not a domain', action: 'BLOCK' })).toThrow('like example.com');
    expect(() => validateRuleInput({ kind: 'TEXT', pattern: '[', action: 'HOLD' })).toThrow('not a valid pattern');
    expect(() => validateRuleInput({ kind: 'TEXT', pattern: 'x', action: 'ALLOW' })).toThrow('Only domains');
  });
});

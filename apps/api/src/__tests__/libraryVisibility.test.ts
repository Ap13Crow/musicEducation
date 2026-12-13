process.env.JWT_SECRET = 'test-secret-key-for-unit-tests';

import {
  canViewItem,
  itemMediaUrl,
  mediaRequestAllowed,
  mediaToken,
  verifyMediaToken,
  visibleItemSql,
  visibleItemWhere,
} from '../lib/libraryVisibility';

const owner = { id: 'owner', role: 'STUDENT' };
const other = { id: 'other', role: 'TEACHER' };
const admin = { id: 'admin', role: 'ADMIN' };
const privateItem = { id: 'item-1', hiddenAt: null, visibility: 'PRIVATE', uploadedById: 'owner' };
const publicItem = { id: 'item-2', hiddenAt: null, visibility: 'PUBLIC', uploadedById: 'owner' };

describe('who may see a Library item', () => {
  it('shows public items to everyone, anonymous visitors included', () => {
    for (const viewer of [null, owner, other, admin]) expect(canViewItem(viewer, publicItem)).toBe(true);
  });

  it('shows a private item only to its owner and admins', () => {
    expect(canViewItem(null, privateItem)).toBe(false);
    expect(canViewItem(other, privateItem)).toBe(false);
    expect(canViewItem(owner, privateItem)).toBe(true);
    expect(canViewItem(admin, privateItem)).toBe(true);
  });

  it('treats a release request like a private item until an admin decides', () => {
    const pending = { ...privateItem, visibility: 'RELEASE_PENDING' };
    expect(canViewItem(other, pending)).toBe(false);
    expect(canViewItem(owner, pending)).toBe(true);
  });

  it('hides a moderated item from everyone, its owner included', () => {
    const hidden = { ...privateItem, hiddenAt: new Date() };
    expect(canViewItem(owner, hidden)).toBe(false);
    expect(canViewItem(admin, hidden)).toBe(false);
  });

  it('builds matching Prisma and SQL filters', () => {
    expect(visibleItemWhere(null)).toEqual({ hiddenAt: null, visibility: 'PUBLIC' });
    expect(visibleItemWhere(owner)).toEqual({ hiddenAt: null, OR: [{ visibility: 'PUBLIC' }, { uploadedById: 'owner', deleteAfter: null, ownerRemovedAt: null }] });
    expect(visibleItemWhere(admin)).toEqual({ hiddenAt: null });
    expect(visibleItemSql(owner, 'i').sql).toContain('i."uploadedById" = ?');
    expect(visibleItemSql(owner, 'i').sql).toContain('i."deleteAfter" IS NULL');
    expect(visibleItemSql(null).values).toEqual([]);
  });
});

describe('deleted recordings', () => {
  it('hides an owner\'s deleted private recording from them until restored; a published one stays public', () => {
    const own = { visibility: 'PRIVATE', uploadedById: 'owner', hiddenAt: null };
    expect(canViewItem(owner, own)).toBe(true);
    expect(canViewItem(owner, { ...own, deleteAfter: new Date() })).toBe(false);
    expect(canViewItem(admin, { ...own, deleteAfter: new Date() })).toBe(true);
    expect(canViewItem(null, { visibility: 'PUBLIC', uploadedById: 'owner', ownerRemovedAt: new Date() })).toBe(true);
  });
});

describe('signed media links for private items', () => {
  it('leaves public media URLs untouched so they stay cacheable', () => {
    expect(itemMediaUrl(publicItem, '/api/library/items/item-2/files/0.audio')).toBe('/api/library/items/item-2/files/0.audio');
  });

  it('signs private media URLs, and the signature opens only that item', () => {
    const url = itemMediaUrl(privateItem, '/api/library/items/item-1/files/0.audio');
    const token = new URL(url, 'https://x').searchParams.get('t');
    expect(mediaRequestAllowed(privateItem, token)).toBe(true);
    expect(mediaRequestAllowed({ ...privateItem, id: 'item-3' }, token)).toBe(false);
    expect(mediaRequestAllowed(privateItem, undefined)).toBe(false);
    expect(mediaRequestAllowed(privateItem, 'garbage')).toBe(false);
  });

  it('rejects an expired or tampered signature', () => {
    const old = mediaToken('item-1', Date.now() - 13 * 60 * 60 * 1000);
    expect(verifyMediaToken('item-1', old)).toBe(false);
    const [expires, sig] = mediaToken('item-1').split('.');
    expect(verifyMediaToken('item-1', `${Number(expires) + 3600}.${sig}`)).toBe(false);
  });

  it('never serves a moderated item, signed or not', () => {
    const token = mediaToken('item-1');
    expect(mediaRequestAllowed({ ...privateItem, hiddenAt: new Date() }, token)).toBe(false);
    expect(mediaRequestAllowed({ ...publicItem, hiddenAt: new Date() }, undefined)).toBe(false);
  });

  it('adds the token after an existing query string', () => {
    expect(itemMediaUrl(privateItem, '/api/library/items/item-1/qr.svg?file=1')).toMatch(/\?file=1&t=\d+\./);
  });
});

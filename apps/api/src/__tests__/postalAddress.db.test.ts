// Saving, reading and deleting the account's own postal address against a
// real PostgreSQL (migration 076). Runs only with TEST_DATABASE_URL set.
import { PrismaClient } from '@my-music-coach/database';
import { userResolvers } from '../resolvers/users';

const DB = process.env.TEST_DATABASE_URL;
const suite = DB ? describe : describe.skip;

suite('postal address (database)', () => {
  let prisma: PrismaClient;
  let user: { id: string; role: string };
  const Q = userResolvers.Query as any;
  const M = userResolvers.Mutation as any;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: DB } } });
    const row = await prisma.user.create({ data: { email: 'address@postal.test', role: 'STUDENT' } as any });
    user = { id: row.id, role: 'STUDENT' };
  });
  afterAll(async () => {
    await prisma.user.delete({ where: { id: user.id } }).catch(() => undefined);
    await prisma.$disconnect();
  });

  it('saves, updates, reads only for its owner, deletes, and goes with the account', async () => {
    const ctx = { prisma, user };
    expect(await Q.myPostalAddress(null, {}, ctx)).toBeNull();
    await expect(M.saveMyPostalAddress(null, { input: { firstName: 'Heidi', lastName: '', street1: 'x', postalCode: '8001', city: 'Z', country: 'CH' } }, ctx)).rejects.toThrow('Last name is missing');
    await M.saveMyPostalAddress(null, { input: { firstName: 'Heidi', lastName: 'Muster', street1: 'Bahnhofstrasse 1', postalCode: '8001', city: 'Zürich', country: 'CH' } }, ctx);
    const updated = await M.saveMyPostalAddress(null, { input: { firstName: 'Heidi', lastName: 'Muster', street1: 'Unter den Linden 1', postalCode: '10117', city: 'Berlin', country: 'DE', phone: '+49 30 1234567' } }, ctx);
    expect(updated).toMatchObject({ country: 'DE', city: 'Berlin', phone: '+49 30 1234567' });
    expect(await Q.myPostalAddress(null, {}, { prisma, user: null })).toBeNull();
    expect(await Q.myPostalAddress(null, {}, ctx)).toMatchObject({ firstName: 'Heidi', lastName: 'Muster', country: 'DE' });
    expect(await M.saveMyPostalAddress(null, { input: null }, ctx)).toBeNull();
    expect(await Q.myPostalAddress(null, {}, ctx)).toBeNull();
    await M.saveMyPostalAddress(null, { input: { firstName: 'Heidi', lastName: 'Muster', street1: 'Bahnhofstrasse 1', postalCode: '8001', city: 'Zürich', country: 'CH' } }, ctx);
    await prisma.user.delete({ where: { id: user.id } });
    expect(await (prisma as any).userPostalAddress.count({ where: { userId: user.id } })).toBe(0);
  });
});

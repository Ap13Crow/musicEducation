// The public event lists show bookable events only (2026-12-20: the front
// page counted 14,595 past Classictic concerts). A "from" date before today
// must not bring past events back either.
import { discoveryResolvers } from '../resolvers/discovery';
import { eventResolvers } from '../resolvers/events';

const prisma = () => ({
  externalEventProjection: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
  event: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
  $queryRaw: jest.fn().mockResolvedValue([]),
});

describe.each([
  ['externalEvents', (p: any, filter: any) => (discoveryResolvers.Query as any).externalEvents(null, { filter }, { prisma: p }), 'externalEventProjection'],
  ['events', (p: any, filter: any) => (eventResolvers.Query as any).events(null, { filter }, { prisma: p }), 'event'],
])('%s: upcoming only', (_name, run, model) => {
  const where = (p: any) => p[model].findMany.mock.calls[0][0].where;

  it('starts today without a "from" date', async () => {
    const p = prisma();
    const before = Date.now();
    await run(p, {});
    expect(where(p).startsAt.gte.getTime()).toBeGreaterThanOrEqual(before - 1000);
  });

  it('ignores a "from" date in the past', async () => {
    const p = prisma();
    const before = Date.now();
    await run(p, { minDate: '2020-01-01T00:00:00Z' });
    expect(where(p).startsAt.gte.getTime()).toBeGreaterThanOrEqual(before - 1000);
  });

  it('keeps a "from" date in the future, and the "until" date', async () => {
    const p = prisma();
    await run(p, { minDate: '2099-05-01T00:00:00Z', maxDate: '2099-06-01T00:00:00Z' });
    expect(where(p).startsAt).toEqual({ gte: new Date('2099-05-01T00:00:00Z'), lte: new Date('2099-06-01T00:00:00Z') });
  });
});

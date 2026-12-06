import {
  TicketInputError,
  attachmentUrl,
  checkStaffStatus,
  cleanText,
  firstResponseDue,
  formatTicketNumber,
  guestTicketKey,
  isOverdue,
  statusAfterCustomerReply,
  statusTimestamps,
  verifyAttachmentToken,
  verifyGuestTicketKey,
} from '../lib/supportTickets';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

describe('support tickets', () => {
  it('numbers tickets per year', () => {
    expect(formatTicketNumber(2027, 7)).toBe('MMC-S-2027-0007');
  });

  it('gives one business day for the first answer', () => {
    expect(firstResponseDue(new Date('2027-01-06T10:00:00Z')).toISOString()).toBe('2027-01-07T10:00:00.000Z'); // Wed → Thu
    expect(firstResponseDue(new Date('2027-01-08T15:00:00Z')).toISOString()).toBe('2027-01-11T15:00:00.000Z'); // Fri → Mon
    expect(firstResponseDue(new Date('2027-01-09T09:00:00Z')).toISOString()).toBe('2027-01-11T23:59:00.000Z'); // Sat → Mon evening
    expect(firstResponseDue(new Date('2027-01-10T09:00:00Z')).toISOString()).toBe('2027-01-11T23:59:00.000Z'); // Sun → Mon evening
  });

  it('flags overdue tickets until the first answer', () => {
    const due = new Date('2027-01-07T10:00:00Z');
    const later = new Date('2027-01-07T11:00:00Z');
    expect(isOverdue({ status: 'NEW', firstResponseAt: null, firstResponseDueAt: due }, later)).toBe(true);
    expect(isOverdue({ status: 'OPEN', firstResponseAt: due, firstResponseDueAt: due }, later)).toBe(false);
    expect(isOverdue({ status: 'RESOLVED', firstResponseAt: null, firstResponseDueAt: due }, later)).toBe(false);
  });

  it('reopens on a customer reply within 30 days, never after closing', () => {
    const now = new Date('2027-02-01T00:00:00Z');
    expect(statusAfterCustomerReply({ status: 'WAITING_CUSTOMER', resolvedAt: null }, now)).toBe('OPEN');
    expect(statusAfterCustomerReply({ status: 'WAITING_LAB', resolvedAt: null }, now)).toBe('WAITING_LAB');
    expect(statusAfterCustomerReply({ status: 'RESOLVED', resolvedAt: new Date('2027-01-20T00:00:00Z') }, now)).toBe('OPEN');
    expect(() => statusAfterCustomerReply({ status: 'RESOLVED', resolvedAt: new Date('2026-12-01T00:00:00Z') }, now)).toThrow('30 days');
    expect(() => statusAfterCustomerReply({ status: 'CLOSED', resolvedAt: null }, now)).toThrow(TicketInputError);
  });

  it('lets staff set any status but NEW, with matching timestamps', () => {
    expect(checkStaffStatus('WAITING_CARRIER')).toBe('WAITING_CARRIER');
    expect(() => checkStaffStatus('NEW')).toThrow();
    const now = new Date();
    expect(statusTimestamps('WAITING_CUSTOMER', now)).toMatchObject({ waitingSince: now, resolvedAt: null, closedAt: null });
    expect(statusTimestamps('RESOLVED', now)).toMatchObject({ waitingSince: null, resolvedAt: now });
  });

  it('checks text input', () => {
    expect(cleanText('  hi \r\n there ', 'Message', 100)).toBe('hi \n there');
    expect(() => cleanText('   ', 'Message', 100)).toThrow('Message is empty');
    expect(() => cleanText('x'.repeat(101), 'Message', 100)).toThrow('too long');
  });

  it('opens guest tickets and attachments only with valid signed links', () => {
    const key = guestTicketKey('t1');
    expect(verifyGuestTicketKey('t1', key)).toBe(true);
    expect(verifyGuestTicketKey('t2', key)).toBe(false);
    expect(verifyGuestTicketKey('t1', 'guess')).toBe(false);
    const url = attachmentUrl('m1', 0, 1_000_000);
    const token = new URL(`https://x${url}`).searchParams.get('t');
    expect(verifyAttachmentToken('m1', 0, token, 1_000_000)).toBe(true);
    expect(verifyAttachmentToken('m1', 1, token, 1_000_000)).toBe(false);
    expect(verifyAttachmentToken('m1', 0, token, 1_000_000 + 3 * 60 * 60 * 1000)).toBe(false);
  });
});

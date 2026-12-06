import { logger } from '../utils/logger.js';

// Append-only record of back-office changes (AdminAuditLog). Never pass a
// secret in before/after - log its last 4 characters instead. A failed
// audit write is logged but does not undo the change it describes.

type AuditPrisma = { adminAuditLog: { create(args: any): Promise<unknown> } };

export async function auditAdminChange(
  prisma: AuditPrisma,
  actorId: string | null | undefined,
  entry: { area: string; action: string; target?: string | null; before?: unknown; after?: unknown },
): Promise<void> {
  try {
    await prisma.adminAuditLog.create({
      data: {
        actorId: actorId ?? null,
        area: entry.area,
        action: entry.action,
        target: entry.target ?? null,
        before: entry.before === undefined ? undefined : JSON.parse(JSON.stringify(entry.before)),
        after: entry.after === undefined ? undefined : JSON.parse(JSON.stringify(entry.after)),
      },
    });
  } catch (error) {
    logger.error({ error, area: entry.area, action: entry.action }, 'Admin audit entry not written');
  }
}

// Settings keys whose values must never reach the audit log in clear text.
export function redactSetting(key: string, value: string | null | undefined): string | null {
  if (value == null) return null;
  return /secret|password|token|apikey|api_key/i.test(key) ? `…${value.slice(-4)}` : value;
}

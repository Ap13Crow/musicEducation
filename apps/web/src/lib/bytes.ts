// Sizes in decimal units (1 GB = 10^9 bytes), as storage is sold - the same
// as the API's recording space (lib/recordingStorage.ts).
export const GB = 1_000_000_000;

export function formatBytes(bytes: number): string {
  if (bytes >= GB) return `${(bytes / GB).toFixed(bytes >= 10 * GB ? 0 : 1).replace(/\.0$/, '')} GB`;
  if (bytes >= 1_000_000) return `${Math.round(bytes / 1_000_000)} MB`;
  return `${Math.max(bytes > 0 ? 1 : 0, Math.round(bytes / 1000))} KB`;
}

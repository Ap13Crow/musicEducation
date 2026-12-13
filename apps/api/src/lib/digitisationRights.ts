// Copyright rule for publishing a recording in the public Library
// (docs/plans/digitisation-service.md "Copyright rule for public release";
// used for teachers' own uploads and for digitised records alike).
//
// A recording may be published only if ONE of these holds:
//  (a) OWN - the owner declares it is their own recording and they hold
//      every right, the composition included (or the music is traditional
//      or in the public domain);
//  (b) HISTORIC - it was first published in or before
//      min(this year - 101, the cutoff setting) (US Music Modernization Act,
//      and the EU/UK/CH 70-year phonogram rule), AND every composer died at
//      least `composerDeathYears` years ago, or the music is traditional.
// Every request still goes to an admin, who decides (lib/recordingRelease.ts).

export type ReleaseBasis = 'OWN' | 'HISTORIC';

export interface ReleaseComposer {
  name: string;
  deathYear?: number | null;
  traditional?: boolean | null;
}

export interface ReleaseClaim {
  basis: ReleaseBasis;
  firstPublishedYear?: number | null;
  composers?: ReleaseComposer[] | null;
}

export interface RightsSettings {
  historicCutoffYear: number;
  composerDeathYears: number;
  commercialCdFromYear: number;
  moderationRequired: boolean;
}

export const RIGHTS_SETTINGS = {
  historicCutoffYear: { key: 'library.historicRecordingsCutoffYear', fallback: '1925' },
  composerDeathYears: { key: 'digitisation.rights.composerDeathYears', fallback: '71' },
  commercialCdFromYear: { key: 'digitisation.rights.commercialCdFromYear', fallback: '1982' },
  moderationRequired: { key: 'digitisation.rights.moderationRequired', fallback: 'true' },
} as const;

export async function readRightsSettings(prisma: { adminSetting: { findMany(args: any): Promise<Array<{ key: string; value: string }>> } }): Promise<RightsSettings> {
  const keys = Object.values(RIGHTS_SETTINGS).map((entry) => entry.key);
  const rows = await prisma.adminSetting.findMany({ where: { key: { in: keys } } });
  const value = (name: keyof typeof RIGHTS_SETTINGS) =>
    rows.find((row) => row.key === RIGHTS_SETTINGS[name].key)?.value ?? RIGHTS_SETTINGS[name].fallback;
  return {
    historicCutoffYear: Number(value('historicCutoffYear')),
    composerDeathYears: Number(value('composerDeathYears')),
    commercialCdFromYear: Number(value('commercialCdFromYear')),
    moderationRequired: value('moderationRequired') !== 'false',
  };
}

// The latest year a historic recording may have been first published in,
// and the latest year its composers may have died in.
export function releaseLimits(settings: RightsSettings, now = new Date()) {
  const year = now.getUTCFullYear();
  return {
    latestPublishedYear: Math.min(year - 101, settings.historicCutoffYear),
    latestComposerDeathYear: year - settings.composerDeathYears,
  };
}

export type ReleaseCheck = { ok: true } | { ok: false; reason: string };

export function checkRelease(claim: ReleaseClaim, settings: RightsSettings, now = new Date()): ReleaseCheck {
  if (claim.basis === 'OWN') return { ok: true };
  if (claim.basis !== 'HISTORIC') return { ok: false, reason: 'Say whose recording it is.' };
  const { latestPublishedYear, latestComposerDeathYear } = releaseLimits(settings, now);
  const published = claim.firstPublishedYear;
  if (!Number.isInteger(published) || published! < 1877 || published! > now.getUTCFullYear()) {
    return { ok: false, reason: 'Give the year the recording was first published.' };
  }
  if (published! > latestPublishedYear) {
    return {
      ok: false,
      reason: `Recordings first published after ${latestPublishedYear} are still protected: only their rights holders can publish them.`,
    };
  }
  const composers = (claim.composers ?? []).filter((composer) => composer.name?.trim() || composer.traditional);
  if (composers.length === 0) return { ok: false, reason: 'Name the composer, or mark the music as traditional.' };
  for (const composer of composers) {
    if (composer.traditional) continue;
    const died = composer.deathYear;
    if (!Number.isInteger(died)) return { ok: false, reason: `Give the year ${composer.name.trim()} died, or mark the music as traditional.` };
    if (died! > latestComposerDeathYear) {
      return {
        ok: false,
        reason: `The music of ${composer.name.trim()} (died ${died}) is still protected: composers must have died in ${latestComposerDeathYear} or earlier.`,
      };
    }
  }
  return { ok: true };
}

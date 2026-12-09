// Shared review category vocabulary. Pause Ad is a standalone tactic:
 // direct files in the Pause Ad folder form one Prospecting review group.
 // Other tactics retain their existing Prospecting / Retargeting hierarchy.
export const VARIANT_REVIEW_TACTICS = ['Audio', 'Display', 'Geofence', 'OOH', 'PMAX', 'Social', 'Video', 'Search'] as const;
export const PAUSE_AD_TACTIC = 'Pause Ad' as const;
export const STANDALONE_REVIEW_VARIANT = 'Prospecting' as const;
export const REVIEW_TACTICS = [...VARIANT_REVIEW_TACTICS, PAUSE_AD_TACTIC] as const;

export function normalizeReviewTactic(name: string): (typeof REVIEW_TACTICS)[number] | null {
  const lower = name.trim().toLowerCase();
  if (['pmax', 'p-max', 'performance max', 'performancemax'].includes(lower)) return 'PMAX';
  if (['ooh', 'out of home', 'out-of-home'].includes(lower)) return 'OOH';
  return REVIEW_TACTICS.find(t => t.toLowerCase() === lower) ?? null;
}

export function isStandaloneReviewTactic(name: string | null | undefined): boolean {
  return typeof name === 'string' && normalizeReviewTactic(name) === PAUSE_AD_TACTIC;
}

/** Direct Pause Ad delivery mirrors the root tactic folder, not a fictional variant. */
export function standaloneDeliveryTactic(folderName: string | null, recordTactic: string | null): string | null {
  return isStandaloneReviewTactic(folderName) && isStandaloneReviewTactic(recordTactic)
    ? folderName!.trim()
    : null;
}

import { describe, expect, it } from 'vitest';

import {
  preferDuplicateStatusRecord,
  type StatusRecord,
} from '@/lib/airtable/reviewAssetStatus';

function row(partial: Partial<StatusRecord>): StatusRecord {
  return {
    assetApprovedClient: false,
    hidden: false,
    showInClientPortal: true,
    muxStatus: null,
    muxPlaybackId: null,
    ...partial,
  } as StatusRecord;
}

describe('preferDuplicateStatusRecord', () => {
  it('keeps the Mux-ready row when the other copy is Drive-only', () => {
    const driveOnly = row({});
    const muxReady = row({ muxStatus: 'ready', muxPlaybackId: 'pb' });
    expect(preferDuplicateStatusRecord(driveOnly, muxReady).muxPlaybackId).toBe('pb');
    expect(preferDuplicateStatusRecord(muxReady, driveOnly).muxPlaybackId).toBe('pb');
  });

  it('does not let a Mux duplicate override an approval on the other row', () => {
    const approved = row({ assetApprovedClient: true });
    const muxReady = row({ muxStatus: 'ready', muxPlaybackId: 'pb' });
    expect(preferDuplicateStatusRecord(approved, muxReady).assetApprovedClient).toBe(true);
  });
});

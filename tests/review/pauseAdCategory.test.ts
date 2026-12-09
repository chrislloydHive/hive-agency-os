import { describe, it, expect, vi } from 'vitest';
import type { drive_v3 } from 'googleapis';
import {
  getReviewFolderMapFromJobFolderPartial,
  getReviewFolderMapFromJobFolder,
  listFilesInReviewVariantFolders,
  listPortalFolderChildren,
} from '@/lib/review/reviewFolders';
import { VARIANT_REVIEW_TACTICS, normalizeReviewTactic, standaloneDeliveryTactic } from '@/lib/review/reviewTactics';

const folderMime = 'application/vnd.google-apps.folder';
type Entry = { id: string; name: string; parent: string; mimeType: string };
const folder = (id: string, name: string, parent: string): Entry => ({ id, name, parent, mimeType: folderMime });
const entries: Entry[] = [
  folder('pause', 'Pause Ad', 'job'),
  { id: 'pause-jpg', name: 'PauseAd.jpg', parent: 'pause', mimeType: 'image/jpeg' },
  folder('nested', 'Internal notes', 'pause'),
  { id: 'internal-doc', name: 'Notes.docx', parent: 'nested', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  folder('display', 'Display', 'job'),
  folder('display-p', 'Prospecting', 'display'),
  folder('display-r', 'Retargeting', 'display'),
  { id: 'display-jpg', name: 'Display.jpg', parent: 'display-p', mimeType: 'image/jpeg' },
  folder('deliverables', 'Deliverables', 'job'),
  { id: 'web', name: 'Page.jpg', parent: 'deliverables', mimeType: 'image/jpeg' },
];
function mockDrive(files: Entry[]) {
  return { files: { list: vi.fn(async ({ q }: { q: string }) => {
    const parent = q.match(/'([^']+)' in parents/)?.[1];
    const name = q.match(/name = '([^']+)'/)?.[1];
    return { data: { files: files.filter(f => f.parent === parent &&
      (!name || f.name === name) &&
      (!q.includes("mimeType = 'application/vnd.google-apps.folder'") || f.mimeType === folderMime) &&
      (!q.includes("mimeType != 'application/vnd.google-apps.folder'") || f.mimeType !== folderMime)) } };
  }) } } as unknown as drive_v3.Drive;
}
describe('standalone Pause Ad review category', () => {
  it('discovers the direct root and leaves variant tactics intact', async () => {
    const { map } = await getReviewFolderMapFromJobFolderPartial(mockDrive(entries), 'job');
    expect([...map]).toEqual([['Prospecting:Display', 'display-p'], ['Retargeting:Display', 'display-r'], ['Prospecting:Pause Ad', 'pause']]);
  });
  it('ingests only direct standalone assets, not nested notes or website deliverables', async () => {
    const drive = mockDrive(entries);
    const files = await listFilesInReviewVariantFolders(drive, 'job');
    expect(files).toEqual([
      { id: 'display-jpg', name: 'Display.jpg', variant: 'Prospecting', tactic: 'Display', folderId: 'display-p' },
      { id: 'pause-jpg', name: 'PauseAd.jpg', variant: 'Prospecting', tactic: 'Pause Ad', folderId: 'pause' },
    ]);
    const listed = await listPortalFolderChildren(drive, ['pause', 'display-p'], new Set(['pause']));
    expect(listed.map(f => f.id)).toEqual(['pause-jpg', 'display-jpg']);
  });
  it('normalizes capitalization without inventing variants', async () => {
    const files = entries.map(f => f.id === 'pause' ? { ...f, name: 'pause ad' } : f);
    const { map } = await getReviewFolderMapFromJobFolderPartial(mockDrive(files), 'job');
    expect(map.get('Prospecting:Pause Ad')).toBe('pause');
    expect(map.has('Retargeting:Pause Ad')).toBe(false);
    expect(normalizeReviewTactic('Pause ad')).toBe('Pause Ad');
  });
  it('keeps Pause Ad optional for existing job folder structures', async () => {
    const original = VARIANT_REVIEW_TACTICS.flatMap(t => [
      folder(t, t, 'job'), folder(t + '-p', 'Prospecting', t), folder(t + '-r', 'Retargeting', t),
    ]);
    const result = await getReviewFolderMapFromJobFolder(mockDrive(original), 'job');
    expect(result?.map.size).toBe(16);
  });
  it('routes only a matching standalone asset into its own partner folder', () => {
    expect(standaloneDeliveryTactic('Pause Ad', 'Pause Ad')).toBe('Pause Ad');
    expect(standaloneDeliveryTactic('Pause Ad', 'Display')).toBeNull();
    expect(standaloneDeliveryTactic('Prospecting', 'Pause Ad')).toBeNull();
  });
});

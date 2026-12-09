// lib/review/reviewFolders.ts
// Resolves CRH folder IDs by traversing Drive: root → Client Review → job → tactic → variant.
// Shared by assets listing and file proxy so both use the same allowed folders.
// Variant folder names are resolved via detectVariantFromPath (Remarketing, RTG → Retargeting).

import type { drive_v3 } from 'googleapis';
import { getDriveClientWithServiceAccount } from '@/lib/google/driveClient';
import { isReviewWordDoc } from '@/lib/review/reviewMediaDisplay';
import { detectVariantFromPath } from '@/lib/review/reviewVariantDetection';
import { REVIEW_TACTICS, VARIANT_REVIEW_TACTICS, PAUSE_AD_TACTIC, STANDALONE_REVIEW_VARIANT, normalizeReviewTactic, isStandaloneReviewTactic } from '@/lib/review/reviewTactics';

const VARIANTS = ['Prospecting', 'Retargeting'] as const;
const TACTICS = REVIEW_TACTICS;
const normalizeTactic = normalizeReviewTactic;

/** Get child folder id by exact name. Shared Drive safe. */
export async function getChildFolderId(
  drive: drive_v3.Drive,
  parentId: string,
  name: string,
): Promise<string | null> {
  const escaped = name.replace(/'/g, "\\'");
  const res = await drive.files.list({
    q: `'${parentId}' in parents and name = '${escaped}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    fields: 'files(id, name)',
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });
  const files = res.data.files ?? [];
  return files.length > 0 ? files[0].id! : null;
}

/** List direct child folders (id, name). Shared Drive safe. */
async function listChildFolders(
  drive: drive_v3.Drive,
  parentId: string,
): Promise<Array<{ id: string; name: string }>> {
  const res = await drive.files.list({
    q: `'${parentId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    fields: 'files(id, name)',
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });
  const files = res.data.files ?? [];
  return files.map((f) => ({ id: f.id!, name: f.name ?? '' }));
}

export interface ReviewFolderMapResult {
  map: Map<string, string>;
  jobFolderId: string;
}

export interface ReviewVariantFile {
  id: string;
  name: string;
  tactic: string;
  variant: string;
  folderId: string;
}

/**
 * Resolve tactic→variant leaf folders from a Creative Review Hub / job folder.
 * Tries the hub itself (job → tactic → variant), then `Client Review` nested under it.
 */
export async function resolveReviewVariantFolderMap(
  drive: drive_v3.Drive,
  hubFolderId: string,
): Promise<ReviewFolderMapResult> {
  const fromHub = await getReviewFolderMapFromJobFolderPartial(drive, hubFolderId);
  if (fromHub.map.size > 0) return fromHub;
  const clientReviewFolderId = await getChildFolderId(drive, hubFolderId, 'Client Review');
  if (!clientReviewFolderId) return fromHub;
  return getReviewFolderMapFromJobFolderPartial(drive, clientReviewFolderId);
}

export interface PortalFolderChild {
  folderId: string;
  id: string;
  name: string;
  mimeType: string;
  modifiedTime: string;
  shortcutTargetId: string | null;
  shortcutTargetMimeType: string | null;
}

function isInternalReviewSubfolder(name: string): boolean {
  const n = name.trim().toLowerCase();
  if (!n) return true;
  return (
    n.includes('production') ||
    n.includes('animated display') ||
    n === 'evergreen' ||
    n === 'promotions'
  );
}

/**
 * Word docs and Google Docs one folder below a variant folder (for example
 * Prospecting/Documents/Brief.docx). Production and animated-display subfolders
 * are skipped so those video copies are not ingested.
 */
async function listNestedWordDocs(
  drive: drive_v3.Drive,
  variantFolderId: string,
): Promise<PortalFolderChild[]> {
  const folders = await listChildFolders(drive, variantFolderId);
  const out: PortalFolderChild[] = [];
  for (const folder of folders) {
    if (isInternalReviewSubfolder(folder.name)) continue;
    const children = await listPortalFolderChildrenOne(drive, folder.id);
    for (const child of children) {
      const mime = child.shortcutTargetMimeType || child.mimeType;
      if (!isReviewWordDoc(mime, child.name)) continue;
      out.push({ ...child, folderId: variantFolderId });
    }
  }
  return out;
}

/** Direct non-folder children of review variant folders, plus Word/Google Docs one level down. */
export async function listPortalFolderChildren(
  drive: drive_v3.Drive,
  folderIds: Iterable<string>,
  standaloneFolderIds: ReadonlySet<string> = new Set(),
): Promise<PortalFolderChild[]> {
  const ids = [...new Set([...folderIds].map((id) => id.trim()).filter(Boolean))];
  const groups = await Promise.all(
    ids.map(async (folderId) => {
      try {
        const direct = await listPortalFolderChildrenOne(drive, folderId);
        const nestedDocs = standaloneFolderIds.has(folderId) ? [] : await listNestedWordDocs(drive, folderId);
        return [...direct, ...nestedDocs];
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[reviewFolders] listPortalFolderChildren failed for ${folderId}: ${msg}`);
        return [];
      }
    }),
  );
  return groups.flat();
}

async function listPortalFolderChildrenOne(
  drive: drive_v3.Drive,
  folderId: string,
): Promise<PortalFolderChild[]> {
  const out: PortalFolderChild[] = [];
  let pageToken: string | undefined;
  do {
    const res = await drive.files.list({
      q: `'${folderId}' in parents and mimeType != 'application/vnd.google-apps.folder' and trashed = false`,
      fields:
        'nextPageToken, files(id, name, mimeType, modifiedTime, shortcutDetails(targetId, targetMimeType))',
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
      pageSize: 1000,
      pageToken,
    });
    for (const file of res.data.files ?? []) {
      if (!file.id) continue;
      out.push({
        folderId,
        id: file.id,
        name: file.name ?? '',
        mimeType: file.mimeType ?? 'application/octet-stream',
        modifiedTime: file.modifiedTime ?? '',
        shortcutTargetId: file.shortcutDetails?.targetId?.trim() || null,
        shortcutTargetMimeType: file.shortcutDetails?.targetMimeType?.trim() || null,
      });
    }
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);
  return out;
}

async function listDirectNonFolderFiles(
  drive: drive_v3.Drive,
  folderId: string,
): Promise<Array<{ id: string; name: string }>> {
  const out: Array<{ id: string; name: string }> = [];
  let pageToken: string | undefined;
  do {
    const res = await drive.files.list({
      q: `'${folderId}' in parents and mimeType != 'application/vnd.google-apps.folder' and trashed = false`,
      fields: 'nextPageToken, files(id, name)',
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
      pageSize: 1000,
      pageToken,
    });
    for (const f of res.data.files ?? []) {
      if (f.id) out.push({ id: f.id, name: f.name ?? '' });
    }
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);
  return out;
}

/**
 * Direct children of Prospecting/Retargeting tactic folders only — not Evergreen,
 * Promotions, or _Production Assets. Used by ingest so deleting a review file
 * cannot be undone by a copy elsewhere in the job hub.
 */
export async function listFilesInReviewVariantFolders(
  drive: drive_v3.Drive,
  hubFolderId: string,
): Promise<ReviewVariantFile[]> {
  const { map } = await resolveReviewVariantFolderMap(drive, hubFolderId);
  const out: ReviewVariantFile[] = [];
  for (const [key, folderId] of map.entries()) {
    const sep = key.indexOf(':');
    const variant = sep >= 0 ? key.slice(0, sep) : '';
    const tactic = sep >= 0 ? key.slice(sep + 1) : '';
    if (!variant || !tactic) continue;
    const files = await listDirectNonFolderFiles(drive, folderId);
    for (const file of files) {
      out.push({
        id: file.id,
        name: file.name,
        tactic,
        variant,
        folderId,
      });
    }
    const nestedDocs = isStandaloneReviewTactic(tactic) ? [] : await listNestedWordDocs(drive, folderId);
    for (const doc of nestedDocs) {
      out.push({
        id: doc.id,
        name: doc.name,
        tactic,
        variant,
        folderId,
      });
    }
  }
  return out;
}

/**
 * Build folder map: variant:tactic -> variant folder id (leaf).
 * Path: rootFolderId → Client Review → hubName (job) → tactic → variant.
 * Returns null if any folder in the path is missing.
 */
export async function getReviewFolderMap(
  drive: drive_v3.Drive,
  hubName: string,
  rootFolderId: string,
): Promise<ReviewFolderMapResult | null> {
  const clientReviewFolderId = await getChildFolderId(drive, rootFolderId, 'Client Review');
  if (!clientReviewFolderId) return null;

  const jobFolderId = await getChildFolderId(drive, clientReviewFolderId, hubName);
  if (!jobFolderId) return null;

  const map = new Map<string, string>();
  for (const tactic of VARIANT_REVIEW_TACTICS) {
    const tacticFolderId = await getChildFolderId(drive, jobFolderId, tactic);
    if (!tacticFolderId) return null;
    for (const variant of VARIANTS) {
      const variantFolderId = await getChildFolderId(drive, tacticFolderId, variant);
      if (!variantFolderId) return null;
      map.set(`${variant}:${tactic}`, variantFolderId);
    }
  }
  const standalone = await getChildFolderId(drive, jobFolderId, PAUSE_AD_TACTIC);
  if (standalone) map.set(`${STANDALONE_REVIEW_VARIANT}:${PAUSE_AD_TACTIC}`, standalone);
  return { map, jobFolderId };
}

/** All variant folder IDs for a project (for file proxy allowlist). */
export async function getAllowedReviewFolderIds(
  drive: drive_v3.Drive,
  hubName: string,
  rootFolderId: string,
): Promise<string[] | null> {
  const result = await getReviewFolderMap(drive, hubName, rootFolderId);
  return result ? [...result.map.values()] : null;
}

/**
 * Build folder map when job folder ID is already known (e.g. from Project record).
 * Path: jobFolderId → tactic → variant. Returns null if any child folder is missing.
 */
export async function getReviewFolderMapFromJobFolder(
  drive: drive_v3.Drive,
  jobFolderId: string,
): Promise<ReviewFolderMapResult | null> {
  const map = new Map<string, string>();
  for (const tactic of VARIANT_REVIEW_TACTICS) {
    const tacticFolderId = await getChildFolderId(drive, jobFolderId, tactic);
    if (!tacticFolderId) return null;
    for (const variant of VARIANTS) {
      const variantFolderId = await getChildFolderId(drive, tacticFolderId, variant);
      if (!variantFolderId) return null;
      map.set(`${variant}:${tactic}`, variantFolderId);
    }
  }
  const standalone = await getChildFolderId(drive, jobFolderId, PAUSE_AD_TACTIC);
  if (standalone) map.set(`${STANDALONE_REVIEW_VARIANT}:${PAUSE_AD_TACTIC}`, standalone);
  return { map, jobFolderId };
}

/**
 * Build folder map from job folder, including only tactic→variant folders that exist.
 *
 * This function now supports:
 * 1. Exact tactic name matches (Audio, Display, PMAX, etc.)
 * 2. Tactic name variations (PMax → PMAX, Performance Max → PMAX, etc.)
 * 3. Variant detection via detectVariantFromPath (Remarketing, RTG → Retargeting)
 *
 * Unknown child folders are logged (not silently skipped); skipped count is logged at end.
 */
export async function getReviewFolderMapFromJobFolderPartial(
  drive: drive_v3.Drive,
  jobFolderId: string,
): Promise<ReviewFolderMapResult> {
  const map = new Map<string, string>();
  let skippedFolderCount = 0;
  let skippedTacticFolderCount = 0;

  // First, try exact tactic name matches
  for (const tactic of TACTICS) {
    const tacticFolderId = await getChildFolderId(drive, jobFolderId, tactic);
    if (!tacticFolderId) continue;
    if (isStandaloneReviewTactic(tactic)) {
      map.set(`${STANDALONE_REVIEW_VARIANT}:${tactic}`, tacticFolderId);
      continue;
    }
    const childFolders = await listChildFolders(drive, tacticFolderId);
    for (const folder of childFolders) {
      const variant = detectVariantFromPath(folder.name);
      if (variant) {
        map.set(`${variant}:${tactic}`, folder.id);
      } else {
        skippedFolderCount += 1;
        console.warn(
          `[reviewFolders] Skipped unknown variant folder (tactic=${tactic}, folderId=${folder.id}, folderName=${folder.name})`
        );
      }
    }
  }

  // Second pass: check for tactic name variations that weren't matched exactly
  // This handles folders like "PMax", "Performance Max", etc.
  const topLevelFolders = await listChildFolders(drive, jobFolderId);
  const foundTactics = new Set<string>();

  for (const folder of topLevelFolders) {
    const normalizedTactic = normalizeTactic(folder.name);

    if (normalizedTactic) {
      // Check if we already processed this tactic (exact match)
      const exactMatch = await getChildFolderId(drive, jobFolderId, normalizedTactic);
      if (exactMatch === folder.id) {
        // Already processed via exact match
        foundTactics.add(normalizedTactic);
        continue;
      }

      // This is a tactic variation (e.g., "PMax" folder when we were looking for "PMAX")
      // Check if we already have entries for this tactic
      const hasEntriesForTactic = Array.from(map.keys()).some(key => key.endsWith(`:${normalizedTactic}`));
      if (hasEntriesForTactic) {
        // Already found via exact match, skip variation
        foundTactics.add(normalizedTactic);
        continue;
      }

      // Process this tactic folder with variation name
      console.log(`[reviewFolders] Found tactic variation: "${folder.name}" → "${normalizedTactic}" (folderId=${folder.id})`);
      foundTactics.add(normalizedTactic);

      if (isStandaloneReviewTactic(normalizedTactic)) {
        map.set(`${STANDALONE_REVIEW_VARIANT}:${normalizedTactic}`, folder.id);
        continue;
      }
      const childFolders = await listChildFolders(drive, folder.id);
      for (const variantFolder of childFolders) {
        const variant = detectVariantFromPath(variantFolder.name);
        if (variant) {
          map.set(`${variant}:${normalizedTactic}`, variantFolder.id);
        } else {
          skippedFolderCount += 1;
          console.warn(
            `[reviewFolders] Skipped unknown variant folder (tactic=${normalizedTactic}, folderId=${variantFolder.id}, folderName=${variantFolder.name})`
          );
        }
      }
    } else {
      // Not a recognized tactic - could be a non-tactic folder or unknown tactic
      const isKnownTactic = TACTICS.some(t => t.toLowerCase() === folder.name.toLowerCase());
      if (!isKnownTactic) {
        skippedTacticFolderCount += 1;
        console.log(
          `[reviewFolders] Skipped non-tactic folder at job level (folderId=${folder.id}, folderName=${folder.name})`
        );
      }
    }
  }

  if (skippedFolderCount > 0) {
    console.warn(`[reviewFolders] getReviewFolderMapFromJobFolderPartial: skipped ${skippedFolderCount} variant folder(s) with unrecognized name (jobFolderId=${jobFolderId})`);
  }
  if (skippedTacticFolderCount > 0) {
    console.log(`[reviewFolders] getReviewFolderMapFromJobFolderPartial: skipped ${skippedTacticFolderCount} non-tactic folder(s) at job level (jobFolderId=${jobFolderId})`);
  }

  console.log(`[reviewFolders] Folder map built: ${map.size} variant folders found for tactics: ${Array.from(foundTactics).join(', ')} (jobFolderId=${jobFolderId})`);

  return { map, jobFolderId };
}

/** All variant folder IDs when job folder ID is known (for file proxy allowlist).
 *  Uses partial map so missing tactic/variant folders don't block all previews. */
export async function getAllowedReviewFolderIdsFromJobFolder(
  drive: drive_v3.Drive,
  jobFolderId: string,
): Promise<string[] | null> {
  const result = await getReviewFolderMapFromJobFolderPartial(drive, jobFolderId);
  const ids = [...result.map.values()];
  return ids.length > 0 ? ids : null;
}

/**
 * Build folder map when job folder is under client Projects folder (by project name).
 * Path: clientProjectsFolderId → projectName → tactic → variant.
 * Use when Project record has no Creative Review Hub Folder ID (e.g. field missing or not yet written).
 * Uses partial map so missing tactic/variant folders do not cause null.
 */
export async function getReviewFolderMapFromClientProjectsFolder(
  drive: drive_v3.Drive,
  projectName: string,
  clientProjectsFolderId: string,
): Promise<ReviewFolderMapResult | null> {
  const jobFolderId = await getChildFolderId(drive, clientProjectsFolderId, projectName);
  if (!jobFolderId) return null;
  return getReviewFolderMapFromJobFolderPartial(drive, jobFolderId);
}

/** All variant folder IDs when job is under client Projects folder (for file proxy allowlist). */
export async function getAllowedReviewFolderIdsFromClientProjectsFolder(
  drive: drive_v3.Drive,
  projectName: string,
  clientProjectsFolderId: string,
): Promise<string[] | null> {
  const result = await getReviewFolderMapFromClientProjectsFolder(drive, projectName, clientProjectsFolderId);
  return result ? [...result.map.values()] : null;
}

export interface ReviewProjectFolderScope {
  jobFolderId?: string;
  name: string;
  hubName: string;
}

/**
 * Same folder cascade as `app/api/review/assets/download`: job folder → client Projects → production root.
 * Used by the review file proxy when CRAS rows are missing but Drive layout matches.
 */
export async function resolveAllowedReviewFolderIdsForProject(
  drive: drive_v3.Drive,
  project: ReviewProjectFolderScope,
): Promise<string[] | null> {
  if (project.jobFolderId) {
    const ids = await getAllowedReviewFolderIdsFromJobFolder(drive, project.jobFolderId);
    if (ids && ids.length > 0) return ids;
  }
  const clientProjectsFolderId = process.env.CAR_TOYS_PROJECTS_FOLDER_ID ?? '1NLCt-piSxfAFeeINuFyzb3Pxp-kKXTw_';
  if (clientProjectsFolderId) {
    const fromClient = await getAllowedReviewFolderIdsFromClientProjectsFolder(
      drive,
      project.name,
      clientProjectsFolderId,
    );
    if (fromClient?.length) return fromClient;
  }
  const rootFolderId = process.env.CAR_TOYS_PRODUCTION_ASSETS_FOLDER_ID;
  if (!rootFolderId) return null;
  return getAllowedReviewFolderIds(drive, project.hubName, rootFolderId);
}

const DRIVE_ANCESTOR_WALK_MAX_DEPTH = 50;

/**
 * True if the file is under one of the allowed Creative Review Hub variant folders
 * (walks parent chain so nested subfolders still match). Tries OAuth Drive first, then
 * service-account metadata when OAuth cannot see parents (same allowlist semantics).
 */
export async function isDriveFileDirectChildOfAllowedReviewFolders(
  drive: drive_v3.Drive,
  project: ReviewProjectFolderScope,
  fileId: string,
): Promise<boolean> {
  const allowedFolderIds = await resolveAllowedReviewFolderIdsForProject(drive, project);
  if (!allowedFolderIds || allowedFolderIds.length === 0) return false;
  const allowed = new Set(allowedFolderIds);

  const walkFrom = async (d: drive_v3.Drive, startId: string): Promise<boolean> => {
    const visit = async (fid: string, depth: number): Promise<boolean> => {
      if (depth > DRIVE_ANCESTOR_WALK_MAX_DEPTH) return false;
      let meta: { data: { parents?: string[] | null } };
      try {
        meta = await d.files.get({
          fileId: fid,
          fields: 'parents',
          supportsAllDrives: true,
        });
      } catch {
        return false;
      }
      const parents = meta.data.parents ?? [];
      for (const pid of parents) {
        if (allowed.has(pid)) return true;
      }
      for (const pid of parents) {
        if (await visit(pid, depth + 1)) return true;
      }
      return false;
    };
    return visit(startId, 0);
  };

  if (await walkFrom(drive, fileId)) return true;

  try {
    const saDrive = getDriveClientWithServiceAccount();
    return await walkFrom(saDrive, fileId);
  } catch {
    return false;
  }
}

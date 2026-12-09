// app/api/review/assets/route.ts
// Returns asset list (sections with files) for the Client Review Portal.
// AIRTABLE-FIRST APPROACH: Assets are discovered from CRAS records in Airtable.
// Only files whose Drive parent is a recognized variant folder (Prospecting/Retargeting)
// are shown — files in subfolders within variant folders are excluded.

import { NextRequest, NextResponse } from 'next/server';
import { google } from 'googleapis';
import { resolveReviewProject } from '@/lib/review/resolveProject';
import { resolveProjectsBaseId } from '@/lib/airtable/bases';
import { AIRTABLE_TABLES } from '@/lib/airtable/tables';
import { restListTableRecords } from '@/lib/review/airtableReviewRest';
import {
  listAssetStatuses,
  batchEnsureCrasRecords,
  getDriveFileIdsForBatch,
  isStatusRecordVisibleInPortal,
  statusRecordForDriveFile,
  type StatusRecord,
} from '@/lib/airtable/reviewAssetStatus';
import { listPortalFolderChildren, resolveReviewVariantFolderMap } from '@/lib/review/reviewFolders';
import { REVIEW_TACTICS, normalizeReviewTactic, isStandaloneReviewTactic, STANDALONE_REVIEW_VARIANT } from '@/lib/review/reviewTactics';
import {
  isDriveFileEligibleForReviewPortal,
  hiddenPortalAssetNames,
  matchPortalListedFile,
  normalizePortalAssetName,
  portalDisplayFileId,
  portalListedFileFromChild,
  portalListedFileIds,
  type PortalListedFile,
} from '@/lib/review/reviewPortalVisibility';
import { getGroupApprovals, groupKey } from '@/lib/airtable/reviewGroupApprovals';
import {
  getDeliveryContextByProjectId,
  listBatchesByProjectId,
  getProjectDefaultBatchId,
  getBatchDetails,
  getBatchDetailsInBase,
  type BatchContext,
} from '@/lib/airtable/partnerDeliveryBatches';
// Folder map imports removed — portal visibility now controlled by "Show in Client Portal" CRAS field
import type { drive_v3 } from 'googleapis';
import { resolveInlineContentType, reviewAssetIsDocumentFile } from '@/lib/review/reviewMediaDisplay';
import { driveErrorsSuggestServiceAccountFallback, flattenGoogleDriveError, isDriveNotFoundError } from '@/lib/review/googleDriveErrors';
import { getDriveClientWithServiceAccount } from '@/lib/google/driveClient';
import { requestReviewMuxBackfill } from '@/lib/review/requestMuxBackfill';
import { expandHtml5DeliveryFiles } from '@/lib/review/html5DeliveryPackage';
import { parseHtml5PortalFileId } from '@/lib/review/html5PortalIds';

export const dynamic = 'force-dynamic';

const VARIANTS = ['Prospecting', 'Retargeting'] as const;
const TACTICS = REVIEW_TACTICS;
const normalizeTactic = (name: string) => normalizeReviewTactic(name) ?? '';

function partitionPortalCras(statusMap: Map<string, StatusRecord>): {
  allCrasRecords: StatusRecord[];
  visibleCrasRecords: StatusRecord[];
  skippedHiddenCount: number;
  skippedPortalFlagCount: number;
  skippedFiles: Array<{ fileId: string; filename: string | null; reason: string }>;
} {
  const allCrasRecords = Array.from(statusMap.values());
  const visibleCrasRecords: StatusRecord[] = [];
  let skippedHiddenCount = 0;
  let skippedPortalFlagCount = 0;
  const skippedFiles: Array<{ fileId: string; filename: string | null; reason: string }> = [];
  for (const rec of allCrasRecords) {
    if (rec.hidden) {
      skippedHiddenCount++;
      continue;
    }
    if (!isStatusRecordVisibleInPortal(rec)) {
      skippedPortalFlagCount++;
      continue;
    }
    visibleCrasRecords.push(rec);
  }

  const hiddenNames = hiddenPortalAssetNames(allCrasRecords);
  const visibleAfterNameGate: StatusRecord[] = [];
  for (const rec of visibleCrasRecords) {
    const n = rec.filename ? normalizePortalAssetName(rec.filename) : '';
    if (n && hiddenNames.has(n)) {
      skippedPortalFlagCount++;
      skippedFiles.push({
        fileId: rec.driveFileId,
        filename: rec.filename,
        reason: 'same filename as a CRAS row with Show in Client Portal unchecked',
      });
      continue;
    }
    visibleAfterNameGate.push(rec);
  }

  return {
    allCrasRecords,
    visibleCrasRecords: visibleAfterNameGate,
    skippedHiddenCount,
    skippedPortalFlagCount,
    skippedFiles,
  };
}

export type ReviewState = 'new' | 'seen' | 'approved' | 'needs_changes';

interface ReviewAsset {
  fileId: string;
  name: string;
  mimeType: string;
  modifiedTime: string;
  reviewState?: ReviewState;
  /** Click-through URL: status override or project primary; null if neither set. */
  clickThroughUrl?: string | null;
  /** When client first saw this asset; null = never seen (show "New"). */
  firstSeenByClientAt?: string | null;
  /** Client approval checkbox; "New" and "Approved" are mutually exclusive. */
  assetApprovedClient?: boolean;
  /** When asset was delivered to partner; null = not delivered. */
  deliveredAt?: string | null;
  /** True if asset has been delivered (default false). */
  delivered?: boolean;
  /** Drive folder ID of the delivery run; null if not delivered. */
  deliveredFolderId?: string | null;
  /** URL to open delivered folder/file in Drive; null if not delivered. */
  deliveredFileUrl?: string | null;
  /** CRAS record id for delivery updates. */
  airtableRecordId?: string;
  /** When asset was approved (for "Newly Approved" tab: approvedAt > partnerLastSeenAt). */
  approvedAt?: string | null;
  /** Name of person who approved (client). */
  approvedByName?: string | null;
  /** Email of person who approved (client). */
  approvedByEmail?: string | null;
  /** First seen at (portal/lightbox open). */
  firstSeenAt?: string | null;
  /** Last seen at (portal/lightbox open). */
  lastSeenAt?: string | null;
  /** When partner downloaded this asset in the portal; null = not downloaded. */
  partnerDownloadedAt?: string | null;
  // Placement grouping fields (for carousel/grouped assets)
  /** Placement Group ID: groups multiple assets as one reviewable placement (e.g., carousel). */
  placementGroupId?: string | null;
  /** Display name for the grouped placement. */
  placementGroupName?: string | null;
  /** Placement type: "Carousel", "Static", etc. Controls rendering. */
  placementType?: string | null;
  /** Sort order within the group (1, 2, 3, 4 for carousel cards). */
  placementCardOrder?: number | null;
  /** Mux streaming (when Airtable Mux columns are present). */
  muxPlaybackId?: string | null;
  muxStatus?: string | null;
  muxDuration?: number | null;
  muxAspectRatio?: string | null;
}

interface TacticSectionData {
  variant: string;
  tactic: string;
  assets: ReviewAsset[];
  fileCount: number;
  /** As-of group approval timestamp (from Creative Review Group Approvals). */
  groupApprovalApprovedAt?: string | null;
  groupApprovalApprovedByName?: string | null;
  groupApprovalApprovedByEmail?: string | null;
  /** Count of assets with modifiedTime > groupApprovalApprovedAt. */
  newSinceApprovalCount?: number;
}

/** Drive file metadata (mimeType, modifiedTime, parents, trashed) fetched in batches. */
interface DriveFileMeta {
  mimeType: string;
  modifiedTime: string;
  parents: string[];
  trashed: boolean;
}

/**
 * Fetch Drive file metadata for a batch of file IDs.
 * Includes parents so the caller can verify files are direct children of variant folders.
 */
function driveFileMetaFromGet(res: { data: drive_v3.Schema$File }): DriveFileMeta {
  return {
    mimeType: res.data.mimeType ?? 'application/octet-stream',
    modifiedTime: res.data.modifiedTime ?? '',
    parents: res.data.parents ?? [],
    trashed: res.data.trashed ?? false,
  };
}

/**
 * Same OAuth → service-account fallback as `/api/review/files` so metadata (mime) succeeds
 * when the company OAuth cannot see a file but the SA can — avoids `file`-only UI + broken previews.
 */
async function getDriveFileMetaWithOAuthOrSa(
  oauthDrive: drive_v3.Drive,
  fileId: string,
): Promise<DriveFileMeta> {
  try {
    const res = await oauthDrive.files.get({
      fileId,
      fields: 'mimeType, modifiedTime, parents, trashed',
      supportsAllDrives: true,
    });
    return driveFileMetaFromGet(res);
  } catch (err: unknown) {
    if (!driveErrorsSuggestServiceAccountFallback(err)) throw err;
    console.warn(
      `[review/assets] Drive metadata OAuth failed for ${fileId.slice(0, 12)}…; retrying with service account`,
      flattenGoogleDriveError(err).slice(0, 200),
    );
    const saDrive = getDriveClientWithServiceAccount();
    const res = await saDrive.files.get({
      fileId,
      fields: 'mimeType, modifiedTime, parents, trashed',
      supportsAllDrives: true,
    });
    return driveFileMetaFromGet(res);
  }
}

async function batchGetDriveFileMeta(
  drive: drive_v3.Drive,
  fileIds: string[],
): Promise<{ metaMap: Map<string, DriveFileMeta>; notFoundIds: Set<string> }> {
  const metaMap = new Map<string, DriveFileMeta>();
  const notFoundIds = new Set<string>();
  const BATCH_SIZE = 100;

  for (let i = 0; i < fileIds.length; i += BATCH_SIZE) {
    const batch = fileIds.slice(i, i + BATCH_SIZE);
    const results = await Promise.allSettled(
      batch.map(async (fileId) => {
        const meta = await getDriveFileMetaWithOAuthOrSa(drive, fileId);
        return { fileId, ...meta };
      }),
    );

    for (let j = 0; j < results.length; j++) {
      const result = results[j];
      if (result.status === 'fulfilled') {
        const v = result.value;
        metaMap.set(v.fileId, {
          mimeType: v.mimeType,
          modifiedTime: v.modifiedTime,
          parents: v.parents,
          trashed: v.trashed,
        });
      } else {
        const failedFileId = batch[j];
        const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
        console.error(`[review/assets] batchGetDriveFileMeta FAILED for fileId=${failedFileId}:`, reason);
        if (isDriveNotFoundError(result.reason)) {
          notFoundIds.add(failedFileId);
        }
      }
    }
  }

  return { metaMap, notFoundIds };
}

/**
 * Convert StatusRecord from CRAS to ReviewAsset for portal display.
 * Uses CRAS data as the source of truth; enriches with Drive metadata when available.
 */
function statusRecordToReviewAsset(
  rec: StatusRecord,
  primaryLandingPageUrl: string | null,
  driveMeta?: DriveFileMeta,
): ReviewAsset {
  const toReviewState = (): ReviewState => {
    if (rec.assetApprovedClient) return 'approved';
    const s = rec.status.toLowerCase();
    if (s === 'needs changes') return 'needs_changes';
    if (s === 'seen') return 'seen';
    return 'new';
  };

  const clickThroughUrl = rec.landingPageOverrideUrl ?? rec.effectiveLandingPageUrl ?? primaryLandingPageUrl ?? null;

  const rawMime = driveMeta?.mimeType?.trim() ?? '';
  const mimeType = resolveInlineContentType(
    rawMime || 'application/octet-stream',
    rec.filename ?? '',
  );

  return {
    fileId: rec.driveFileId,
    name: rec.filename ?? rec.driveFileId, // Fallback to fileId if no filename
    mimeType,
    modifiedTime: driveMeta?.modifiedTime ?? '',
    reviewState: toReviewState(),
    clickThroughUrl,
    firstSeenByClientAt: rec.firstSeenByClientAt,
    assetApprovedClient: rec.assetApprovedClient,
    deliveredAt: rec.deliveredAt,
    delivered: rec.delivered,
    deliveredFolderId: rec.deliveredFolderId,
    deliveredFileUrl: rec.deliveredFileUrl,
    airtableRecordId: rec.recordId,
    approvedAt: rec.approvedAt,
    approvedByName: rec.approvedByName,
    approvedByEmail: rec.approvedByEmail,
    firstSeenAt: rec.firstSeenAt,
    lastSeenAt: rec.lastSeenAt,
    partnerDownloadedAt: rec.partnerDownloadedAt,
    placementGroupId: rec.placementGroupId,
    placementGroupName: rec.placementGroupName,
    placementType: rec.placementType,
    placementCardOrder: rec.placementCardOrder,
    muxPlaybackId: rec.muxPlaybackId,
    muxStatus: rec.muxStatus,
    muxDuration: rec.muxDuration,
    muxAspectRatio: rec.muxAspectRatio,
  };
}

export async function GET(req: NextRequest) {
  try {
    const token = req.nextUrl.searchParams.get('token');
    if (!token) {
      return NextResponse.json({ error: 'Missing token' }, { status: 400 });
    }

    const debugFlag = req.nextUrl.searchParams.get('debug') === '1';
    const batchIdParam = req.nextUrl.searchParams.get('batchId')?.trim() || null;

    const resolved = await resolveReviewProject(token);
    if (!resolved) {
      return NextResponse.json({ error: 'Invalid or expired token' }, { status: 404 });
    }

    const { project, auth } = resolved;
    const drive = google.drive({ version: 'v3', auth });

    // ═══════════════════════════════════════════════════════════════════════════
    // AIRTABLE-FIRST APPROACH: Fetch all CRAS records for this token first.
    // Assets are shown based on CRAS records, not Drive folder traversal.
    // This ensures all assets with CRAS records are displayed regardless of
    // their Drive folder location.
    // ═══════════════════════════════════════════════════════════════════════════

    let statusMap: Map<string, StatusRecord>;
    try {
      statusMap = await listAssetStatuses(token);
      console.log(`[review/assets] AIRTABLE-FIRST: Found ${statusMap.size} CRAS records for token ${token.slice(0, 8)}...`);
    } catch (err) {
      console.error('[review/assets] listAssetStatuses failed:', err instanceof Error ? err.message : err);
      return NextResponse.json(
        { error: 'Failed to load asset statuses from Airtable', detail: err instanceof Error ? err.message : String(err) },
        { status: 500 }
      );
    }

    const primaryLandingPageUrl = project.primaryLandingPageUrl ?? null;

    const allowedFolderIds = new Set<string>();
    const folderIdBySection = new Map<string, string>();
    try {
      const reviewBaseId = resolveProjectsBaseId();
      if (reviewBaseId) {
        const reviewSets = await restListTableRecords({
          baseId: reviewBaseId,
          tableName: AIRTABLE_TABLES.CREATIVE_REVIEW_SETS,
          filterByFormula: `FIND("${project.recordId}", ARRAYJOIN({Project})) > 0`,
        });
        for (const set of reviewSets) {
          const folderId = set.fields['Folder ID'];
          const variant = set.fields['Variant'];
          const tacticRaw = set.fields['Tactic'];
          if (typeof folderId !== 'string' || !folderId.trim()) continue;
          const id = folderId.trim();
          allowedFolderIds.add(id);
          if (typeof variant === 'string' && variant.trim() && typeof tacticRaw === 'string' && tacticRaw.trim()) {
            const tactic = normalizeTactic(tacticRaw) || tacticRaw.trim();
            folderIdBySection.set(`${variant.trim()}:${tactic}`, id);
          }
        }
      }
    } catch (err) {
      console.warn('[review/assets] CRS folder IDs failed (non-fatal):', err instanceof Error ? err.message : err);
    }
    if (project.jobFolderId) {
      try {
        const { map } = await resolveReviewVariantFolderMap(drive, project.jobFolderId);
        for (const [key, folderId] of map.entries()) {
          allowedFolderIds.add(folderId);
          folderIdBySection.set(key, folderId);
        }
      } catch (err) {
        console.warn('[review/assets] review variant folder map failed (non-fatal):', err instanceof Error ? err.message : err);
      }
    }

    let listedFiles: PortalListedFile[] = [];
    let expandedHtml5PackageIds = new Set<string>();
    if (allowedFolderIds.size > 0) {
      try {
        const standaloneFolderIds = new Set([...folderIdBySection].filter(([key]) => isStandaloneReviewTactic(key.split(':')[1])).map(([, id]) => id));
        const children = await listPortalFolderChildren(drive, allowedFolderIds, standaloneFolderIds);
        listedFiles = children.map((child) => portalListedFileFromChild(child));
        const expanded = await expandHtml5DeliveryFiles(drive, listedFiles);
        listedFiles = expanded.files;
        expandedHtml5PackageIds = expanded.expandedPackageIds;
        console.log(`[review/assets] Listed ${listedFiles.length} files in ${allowedFolderIds.size} review folders`, {
          html5PackagesExpanded: expanded.expandedPackageIds.size,
        });
      } catch (err) {
        console.warn('[review/assets] review folder listing failed (non-fatal):', err instanceof Error ? err.message : err);
      }
    }
    const listedFileIds = portalListedFileIds(listedFiles);

    const sectionByFolderId = new Map<string, { variant: string; tactic: string }>();
    for (const [key, folderId] of folderIdBySection) {
      const sep = key.indexOf(':');
      if (sep <= 0) continue;
      sectionByFolderId.set(folderId, {
        variant: key.slice(0, sep),
        tactic: key.slice(sep + 1),
      });
    }
    const missingCras: Array<{ fileId: string; filename: string; tactic: string; variant: string }> = [];
    const seenMissing = new Set<string>();
    for (const file of listedFiles) {
      const section = sectionByFolderId.get(file.folderId);
      if (!section) continue;
      const existing = statusRecordForDriveFile(statusMap, token, file.listedId) ||
        statusRecordForDriveFile(statusMap, token, file.fileId);
      // A previously ingested standalone Pause Ad can have blank classification.
      // Reconcile only its section fields, never its status or visibility.
      const needsClassification = existing && isStandaloneReviewTactic(section.tactic) &&
        (normalizeReviewTactic(existing.tactic ?? '') !== section.tactic ||
          existing.variant !== STANDALONE_REVIEW_VARIANT);
      if (existing && !needsClassification) continue;
      const fileId = existing?.driveFileId || file.listedId || file.fileId;
      if (!fileId || seenMissing.has(fileId)) continue;
      seenMissing.add(fileId);
      missingCras.push({
        fileId,
        filename: file.name,
        tactic: section.tactic,
        variant: section.variant,
      });
    }
    if (missingCras.length > 0) {
      try {
        const ensured = await batchEnsureCrasRecords(token, project.recordId, missingCras, {
          folderIds: [...allowedFolderIds],
        });
        console.log('[review/assets] Created CRAS rows for Drive files missing from Airtable', {
          missing: missingCras.length,
          created: ensured.created,
          skipped: ensured.skipped,
          errors: ensured.errors,
          filenames: missingCras.map((file) => file.filename),
        });
        if (ensured.created > 0 || (ensured.reclassified ?? 0) > 0) {
          statusMap = await listAssetStatuses(token);
        }
      } catch (err) {
        console.warn('[review/assets] CRAS backfill failed (non-fatal):', err instanceof Error ? err.message : err);
      }
    }

    const {
      allCrasRecords,
      visibleCrasRecords,
      skippedHiddenCount,
      skippedPortalFlagCount,
      skippedFiles,
    } = partitionPortalCras(statusMap);
    console.log(`[review/assets] Filtering: ${allCrasRecords.length} total, ${visibleCrasRecords.length} visible, ${skippedHiddenCount} hidden, ${skippedPortalFlagCount} not in portal`);

    // Fetch Drive metadata (mimeType, modifiedTime, parents, trashed) for visible assets
    let driveMetaMap = new Map<string, DriveFileMeta>();
    let driveNotFoundIds = new Set<string>();
    const fileIdsForMeta = visibleCrasRecords
      .map(r => r.driveFileId)
      .filter((id) => !parseHtml5PortalFileId(id));
    if (fileIdsForMeta.length > 0) {
      try {
        const driveLookup = await batchGetDriveFileMeta(drive, fileIdsForMeta);
        driveMetaMap = driveLookup.metaMap;
        driveNotFoundIds = driveLookup.notFoundIds;
        console.log(`[review/assets] Fetched Drive metadata for ${driveMetaMap.size}/${fileIdsForMeta.length} files`);
      } catch (err) {
        console.warn('[review/assets] batchGetDriveFileMeta failed (non-fatal):', err instanceof Error ? err.message : err);
      }
    }

    // Group CRAS records by tactic/variant and convert to ReviewAsset format
    const sectionMap = new Map<string, ReviewAsset[]>();

    // Initialize all sections (even empty ones)
    for (const variant of VARIANTS) {
      for (const tactic of TACTICS) {
        if (isStandaloneReviewTactic(tactic) && variant !== STANDALONE_REVIEW_VARIANT) continue;
        sectionMap.set(`${variant}:${tactic}`, []);
      }
    }

    // Populate sections from CRAS records
    let skippedTacticVariantCount = 0;
    let skippedDriveGoneCount = 0;

    for (const rec of visibleCrasRecords) {
      const rawTactic = rec.tactic ?? '';
      const rawVariant = rec.variant ?? '';

      // Normalize tactic/variant names
      const tactic = rawTactic ? normalizeTactic(rawTactic) : '';
      const variant = rawVariant ? rawVariant.charAt(0).toUpperCase() + rawVariant.slice(1) : '';

      const validTactic = TACTICS.includes(tactic as typeof TACTICS[number]);
      const validVariant = VARIANTS.includes(variant as typeof VARIANTS[number]) &&
        (!isStandaloneReviewTactic(tactic) || variant === STANDALONE_REVIEW_VARIANT);

      if (expandedHtml5PackageIds.has(rec.driveFileId)) {
        skippedFiles.push({
          fileId: rec.driveFileId,
          filename: rec.filename,
          reason: 'HTML5 delivery package expanded into size creatives',
        });
        continue;
      }

      if (!validTactic || !validVariant) {
        skippedTacticVariantCount++;
        skippedFiles.push({ fileId: rec.driveFileId, filename: rec.filename, reason: `unrecognized tactic/variant ("${rawTactic}"/"${rawVariant}")` });
        continue;
      }

      const key = `${variant}:${tactic}`;
      const listed = matchPortalListedFile(
        listedFiles,
        rec.driveFileId,
        rec.filename,
        folderIdBySection.get(key) ?? null,
      );
      const presentInReviewFolder =
        listedFileIds.has(rec.driveFileId) ||
        (listed != null && (listedFileIds.has(listed.fileId) || listedFileIds.has(listed.listedId)));
      const driveMeta = driveMetaMap.get(rec.driveFileId);
      if (!isDriveFileEligibleForReviewPortal({
        meta: driveMeta
          ? { trashed: driveMeta.trashed, parents: driveMeta.parents }
          : null,
        notFound: driveNotFoundIds.has(rec.driveFileId),
        allowedFolderIds: allowedFolderIds.size > 0 ? allowedFolderIds : null,
        presentInReviewFolder,
      })) {
        skippedDriveGoneCount++;
        skippedFiles.push({
          fileId: rec.driveFileId,
          filename: rec.filename,
          reason: 'deleted from Drive or not in a Client Review variant folder',
        });
        continue;
      }

      const asset = statusRecordToReviewAsset(rec, primaryLandingPageUrl, driveMeta);
      const displayFileId = portalDisplayFileId(rec.driveFileId, listed);
      if (displayFileId !== asset.fileId) {
        asset.fileId = displayFileId;
      }
      if (listed?.mimeType) {
        asset.mimeType = resolveInlineContentType(listed.mimeType, listed.name || asset.name);
      }
      if (listed?.modifiedTime && !asset.modifiedTime) {
        asset.modifiedTime = listed.modifiedTime;
      }

      const sectionAssets = sectionMap.get(key);
      if (sectionAssets) {
        sectionAssets.push(asset);
      }
    }

    if (skippedTacticVariantCount > 0) {
      console.log(`[review/assets] Skipped ${skippedTacticVariantCount} assets with missing/unrecognized tactic/variant`);
    }
    if (skippedDriveGoneCount > 0) {
      console.log(`[review/assets] Skipped ${skippedDriveGoneCount} assets not currently in Client Review folders`);
    }
    if (skippedFiles.length > 0) {
      console.log(`[review/assets] Skipped files detail:`, JSON.stringify(skippedFiles));
    }

    // Build sections array
    const sections: TacticSectionData[] = [];
    for (const variant of VARIANTS) {
      for (const tactic of TACTICS) {
        if (isStandaloneReviewTactic(tactic) && variant !== STANDALONE_REVIEW_VARIANT) continue;
        const key = `${variant}:${tactic}`;
        const assets = sectionMap.get(key) ?? [];
        sections.push({
          variant,
          tactic,
          assets,
          fileCount: assets.length,
        });
      }
    }

    // Attach group approval (as-of) and newSinceApprovalCount per section
    let groupApprovals: Record<string, { approvedAt: string; approvedByName: string | null; approvedByEmail: string | null }> = {};
    try {
      groupApprovals = await getGroupApprovals(token);
    } catch (err) {
      console.warn('[review/assets] getGroupApprovals failed (table may be missing):', err instanceof Error ? err.message : err);
    }
    for (const section of sections) {
      const key = groupKey(section.tactic, section.variant);
      const approval = groupApprovals[key];
      if (approval) {
        section.groupApprovalApprovedAt = approval.approvedAt;
        section.groupApprovalApprovedByName = approval.approvedByName ?? null;
        section.groupApprovalApprovedByEmail = approval.approvedByEmail ?? null;
        const approvedAtMs = new Date(approval.approvedAt).getTime();
        section.newSinceApprovalCount = section.assets.filter(
          (a) => a.modifiedTime && new Date(a.modifiedTime).getTime() > approvedAtMs
        ).length;
      } else {
        section.groupApprovalApprovedAt = null;
        section.groupApprovalApprovedByName = null;
        section.groupApprovalApprovedByEmail = null;
        section.newSinceApprovalCount = 0;
      }
    }

    const totalFiles = sections.reduce((sum, s) => sum + s.assets.length, 0);
    const lastFetchedAt = new Date().toISOString();

    // Delivery batches handling
    let deliveryBatches: BatchContext[] = [];
    let selectedBatchId: string | null = null;
    let deliveryContext: BatchContext | null = null;

    try {
      deliveryBatches = await listBatchesByProjectId(project.recordId);
    } catch (err) {
      console.warn('[review/assets] listBatchesByProjectId failed:', err instanceof Error ? err.message : err);
    }

    const defaultBatchId = await getProjectDefaultBatchId(project.recordId).catch(() => null);

    if (deliveryBatches.length > 0) {
      const batchIds = new Set(deliveryBatches.map((b) => b.batchId));
      if (batchIdParam && batchIds.has(batchIdParam)) {
        selectedBatchId = batchIdParam;
      } else if (defaultBatchId && batchIds.has(defaultBatchId)) {
        selectedBatchId = defaultBatchId;
      } else {
        const firstActive = deliveryBatches.find((b) => (b.status ?? '').toLowerCase() === 'active');
        selectedBatchId = (firstActive ?? deliveryBatches[0]).batchId;
      }
    }

    if (selectedBatchId && deliveryBatches.length > 0) {
      const selectedBatch = deliveryBatches.find((b) => b.batchId === selectedBatchId) ?? null;
      if (selectedBatch) {
        const details = await getBatchDetails(selectedBatchId);
        const detailsInBase =
          !details && process.env.PARTNER_DELIVERY_BASE_ID?.trim()
            ? await getBatchDetailsInBase(selectedBatchId, process.env.PARTNER_DELIVERY_BASE_ID.trim())
            : null;
        const d = details ?? detailsInBase;
        deliveryContext = {
          ...selectedBatch,
          partnerLastSeenAt: d?.partnerLastSeenAt ?? undefined,
          recordId: selectedBatch.batchRecordId,
          deliveryBatchId: selectedBatch.batchId,
        } as BatchContext & { recordId: string; deliveryBatchId: string };
      }
    }

    if (!deliveryContext && deliveryBatches.length === 0) {
      try {
        const ctx = await getDeliveryContextByProjectId(project.recordId);
        if (ctx) {
          selectedBatchId = ctx.deliveryBatchId;
          deliveryContext = {
            batchRecordId: ctx.recordId,
            batchId: ctx.deliveryBatchId,
            destinationFolderId: ctx.destinationFolderId,
            destinationFolderUrl: `https://drive.google.com/drive/folders/${ctx.destinationFolderId}`,
            vendorName: ctx.vendorName,
            partnerName: ctx.vendorName,
            partnerLastSeenAt: ctx.partnerLastSeenAt,
            recordId: ctx.recordId,
            deliveryBatchId: ctx.deliveryBatchId,
          } as BatchContext & { recordId: string; deliveryBatchId: string };
        }
      } catch (err) {
        console.warn('[review/assets] getDeliveryContextByProjectId failed:', err instanceof Error ? err.message : err);
      }
    }

    // Scope assets to the selected batch when we have one
    let batchFileIds: Set<string> | null = null;
    if (selectedBatchId) {
      const selectedBatchRecordId = deliveryBatches.find((b) => b.batchId === selectedBatchId)?.batchRecordId ?? null;
      try {
        batchFileIds = await getDriveFileIdsForBatch(token, selectedBatchId, selectedBatchRecordId);
      } catch (err) {
        console.warn('[review/assets] getDriveFileIdsForBatch failed:', err instanceof Error ? err.message : err);
      }
    }

    // Scope to delivery batch only when we actually resolved file IDs for that batch.
    // If CRAS rows exist for the portal token but none have Delivery Batch ID matching
    // the selected batch, getDriveFileIdsForBatch returns an empty Set — filtering
    // would hide every creative asset. Skip scoping in that case (creative review).
    if (batchFileIds !== null && batchFileIds.size > 0) {
      for (const section of sections) {
        section.assets = section.assets.filter(
          (a) =>
            batchFileIds!.has(a.fileId) ||
            reviewAssetIsDocumentFile(a.mimeType, a.name),
        );
        section.fileCount = section.assets.length;
      }
    } else if (batchFileIds !== null && batchFileIds.size === 0 && selectedBatchId) {
      console.warn(
        '[review/assets] Selected batch has no linked CRAS file IDs for this token; skipping batch filter so portal-visible assets still render',
        { selectedBatchId, visibleCrasCount: visibleCrasRecords.length },
      );
    }

    // No longer filter by ALLOWED_PORTAL_VARIANTS - all sections with assets are shown
    // The filtering is now done by Tactic/Variant fields in Airtable
    const portalSections = sections;

    const partnerLastSeenAt = deliveryContext?.partnerLastSeenAt ?? null;
    const allAssets = portalSections.flatMap((s) => s.assets) as ReviewAsset[];
    const approvedCount = allAssets.filter((a) => a.assetApprovedClient).length;
    const downloadedCount = allAssets.filter((a) => a.partnerDownloadedAt).length;
    const newApprovedCount = allAssets.filter((a) => {
      if (!a.assetApprovedClient || a.partnerDownloadedAt) return false;
      if (!partnerLastSeenAt) return true;
      return !!(a.approvedAt && new Date(a.approvedAt) > new Date(partnerLastSeenAt));
    }).length;
    const portalTotalFiles = portalSections.reduce((sum, s) => sum + s.fileCount, 0);

    const payload: Record<string, unknown> = {
      ok: true,
      version: 'review-assets-v2-airtable-first', // Version bump to indicate new approach
      token,
      projectId: project.recordId,
      lastFetchedAt,
      count: { sections: portalSections.length, files: portalTotalFiles },
      sections: portalSections,
      deliveryBatches,
      ...(selectedBatchId && { selectedBatchId }),
      ...(deliveryContext && { deliveryContext }),
      counts: {
        newApproved: newApprovedCount,
        approved: approvedCount,
        downloaded: downloadedCount,
      },
    };

    if (debugFlag) {
      payload.debug = {
        approach: 'airtable-first',
        totalCrasRecords: statusMap.size,
        visibleAssets: visibleCrasRecords.length,
        driveMetaFetched: driveMetaMap.size,
        skippedHidden: skippedHiddenCount,
        skippedNotInPortal: skippedPortalFlagCount,
        skippedDriveGoneCount,
        skippedFiles,
        skippedTacticVariantCount,
      };
    }

    if (totalFiles === 0) {
      const hint: Record<string, unknown> = {
        message: 'No CRAS records found for this review token. Assets are sourced from Airtable Creative Review Asset Status table.',
        checkAirtableTable: 'Creative Review Asset Status',
        checkField: 'Review Token',
        tokenPrefix: token.slice(0, 8) + '...',
      };
      payload.emptyAssetsHint = hint;
      console.warn('[review/assets] 0 files (Airtable-first)', { projectName: project.name, crasRecordsCount: statusMap.size });
    }

    void requestReviewMuxBackfill(token);

    return NextResponse.json(payload, {
      headers: {
        'Cache-Control': 'no-store, max-age=0',
      },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const stack = err instanceof Error ? err.stack : undefined;
    console.error('[review/assets] GET error:', message, stack);
    const isInvalidGrant = /invalid_grant/i.test(message);
    return NextResponse.json(
      {
        error: isInvalidGrant ? 'Google access expired or revoked' : 'Failed to load assets',
        detail: message,
        ...(isInvalidGrant && { code: 'GOOGLE_RECONNECT', hint: 'Reconnect Google for this company (CompanyIntegrations / Connect Google flow) to get a new refresh token.' }),
      },
      { status: 500, headers: { 'Cache-Control': 'no-store, max-age=0' } }
    );
  }
}

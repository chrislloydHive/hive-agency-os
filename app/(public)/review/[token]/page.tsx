// app/(public)/review/[token]/page.tsx
// Server component: Client Review Portal page.
// Resolves a project by its review token, loads all files from Creative Review Sets folders,
// reads existing feedback from the Project record, and renders interactive
// ReviewSection client components organized by variant (Prospecting/Retargeting).

import { notFound } from 'next/navigation';
import { google, drive_v3 } from 'googleapis';
import { resolveReviewProject } from '@/lib/review/resolveProject';
import { resolveProjectsBaseId } from '@/lib/airtable/bases';
import { restGetProjectRecordFields, restListTableRecords } from '@/lib/review/airtableReviewRest';
import { AIRTABLE_TABLES } from '@/lib/airtable/tables';
import { batchEnsureCrasRecords, listAssetStatuses } from '@/lib/airtable/reviewAssetStatus';
import { enrichReviewSectionsFromCras } from '@/lib/review/enrichReviewSectionsFromCras';
import { requestReviewMuxBackfill } from '@/lib/review/requestMuxBackfill';
import { expandHtml5DeliveryFiles } from '@/lib/review/html5DeliveryPackage';
import { REVIEW_TACTICS, PAUSE_AD_TACTIC, STANDALONE_REVIEW_VARIANT, isStandaloneReviewTactic } from '@/lib/review/reviewTactics';
import {
  getReviewFolderMapFromJobFolderPartial,
  getChildFolderId,
  getReviewFolderMapFromClientProjectsFolder,
} from '@/lib/review/reviewFolders';
import ReviewPortalClient from './ReviewPortalClient';
import type { Metadata } from 'next';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

// Whitelist of allowed folders for client portal display
// Only these variants will be visible; all other folders (internal, production, delivery) are filtered out
const VARIANTS = ['Prospecting', 'Retargeting'] as const;
const TACTICS = REVIEW_TACTICS;

interface ReviewAsset {
  fileId: string;
  name: string;
  mimeType: string;
  modifiedTime: string;
  muxPlaybackId?: string | null;
  muxStatus?: string | null;
  muxAspectRatio?: string | null;
  airtableRecordId?: string;
  reviewState?: 'new' | 'seen' | 'approved' | 'needs_changes';
  assetApprovedClient?: boolean;
  firstSeenByClientAt?: string | null;
}

interface TacticSectionData {
  variant: string;
  tactic: string;
  assets: ReviewAsset[];
  fileCount: number;
  groupId?: string; // Creative Review Sets record ID
}

interface TacticFeedback {
  approved: boolean;
  comments: string;
}

type ReviewData = Record<string, TacticFeedback>;

function parseReviewData(raw: unknown): ReviewData {
  if (typeof raw === 'string' && raw.length > 0) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as ReviewData;
      }
    } catch {
      // corrupted — return empty
    }
  }
  return {};
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ token: string }>;
}): Promise<Metadata> {
  const { token } = await params;
  try {
    const resolved = await resolveReviewProject(token);
    if (!resolved) return { title: 'Review Not Found' };
    return { title: `${resolved.project.name} – Creative Review` };
  } catch (error: any) {
    // If OAuth failed but project exists, use project name from error
    if (error?.code === 'OAUTH_RESOLUTION_FAILED' && error?.project) {
      return { title: `${error.project.name} – Review Portal Error` };
    }
    return { title: 'Review Portal Error' };
  }
}

export default async function ReviewPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  let resolved;
  try {
    resolved = await resolveReviewProject(token);
  } catch (error: any) {
    // OAuth resolution failed but project exists
    if (error?.code === 'OAUTH_RESOLUTION_FAILED' && error?.project) {
      console.error(`[review/page] OAuth resolution failed for project: ${error.project.name}`);
      // Show helpful error page instead of 404
      return (
        <div className="min-h-screen bg-[#050509] flex items-center justify-center p-4">
          <div className="max-w-2xl w-full bg-slate-900/70 rounded-xl p-8 border border-slate-700">
            <h1 className="text-2xl font-bold text-white mb-4">Unable to Access Review Portal</h1>
            <p className="text-slate-300 mb-4">
              The review portal for <strong className="text-white">{error.project.name}</strong> could not be loaded because Google Drive authentication failed.
            </p>
            <div className="bg-amber-500/10 border border-amber-500/20 rounded-lg p-4 mb-4">
              <p className="text-amber-200 text-sm">
                <strong>Error:</strong> {error.message}
              </p>
            </div>
            <div className="text-slate-400 text-sm space-y-2">
              <p><strong>Possible causes:</strong></p>
              <ul className="list-disc list-inside ml-2 space-y-1">
                {error.message.includes('Google is not connected') ? (
                  <>
                    <li><strong>Google OAuth is not connected for this company</strong> - The CompanyIntegrations record exists but doesn't have Google OAuth tokens configured</li>
                    <li>You need to connect Google for this company via the OAuth flow</li>
                    <li>Check the CompanyIntegrations table in Airtable - ensure there's a record with GoogleConnected = true and a valid GoogleRefreshToken</li>
                  </>
                ) : (
                  <>
                    <li>The Airtable API token lacks read access to the CompanyIntegrations table</li>
                    <li>Google OAuth tokens are missing or expired for this company</li>
                    <li>The CompanyIntegrations table is in a different base (check AIRTABLE_DB_BASE_ID or AIRTABLE_OS_BASE_ID)</li>
                  </>
                )}
              </ul>
              <p className="mt-4">
                Please contact your administrator to resolve this authentication issue.
              </p>
            </div>
          </div>
        </div>
      );
    }
    // Re-throw other errors
    throw error;
  }
  
  if (!resolved) {
    console.error(`[review/page] Token not found or invalid: ${token.slice(0, 20)}...`);
    notFound();
  }

  const { project, auth } = resolved;
  const drive = google.drive({ version: 'v3', auth });

  // Load existing feedback from the Project record (Projects base)
  let reviewData: ReviewData = {};
  try {
    const fields = await restGetProjectRecordFields(project.recordId);
    if (fields) {
      reviewData = parseReviewData(fields['Client Review Data']);
    }
  } catch {
    // If read fails, start with empty feedback
  }

  // ── Build folder map: CRS first, then fall back to job folder structure ──
  const reviewBaseId = resolveProjectsBaseId();
  const folderMap = new Map<string, { folderId: string; groupId?: string }>();

  // Try Creative Review Sets first (same base as Projects / CRAS — not necessarily OS base)
  try {
    const reviewSets = await restListTableRecords({
      baseId: reviewBaseId,
      tableName: AIRTABLE_TABLES.CREATIVE_REVIEW_SETS,
      filterByFormula: `FIND("${project.recordId}", ARRAYJOIN({Project})) > 0`,
    });

    for (const set of reviewSets) {
      const fields = set.fields;
      const variant = fields['Variant'] as string;
      const tactic = fields['Tactic'] as string;
      const folderId = fields['Folder ID'] as string;
      if (variant && tactic && folderId) {
        folderMap.set(`${variant}:${tactic}`, { folderId, groupId: set.id });
      }
    }
    console.log(`[review/page] CRS folder map: ${folderMap.size} entries from ${reviewSets.length} CRS records`);
  } catch (err) {
    console.warn('[review/page] CRS query failed (will fall back to job folder):', err instanceof Error ? err.message : err);
  }

  // Fall back to job folder structure (same as assets API) when CRS is empty
  if (folderMap.size === 0) {
    console.log('[review/page] CRS returned 0 folders — falling back to job folder discovery');
    try {
      const folderResult = project.jobFolderId
        ? await getReviewFolderMapFromJobFolderPartial(drive, project.jobFolderId)
        : await (async () => {
            const clientProjectsFolderId = process.env.CAR_TOYS_PROJECTS_FOLDER_ID ?? '1NLCt-piSxfAFeeINuFyzb3Pxp-kKXTw_';
            if (clientProjectsFolderId) {
              return getReviewFolderMapFromClientProjectsFolder(drive, project.name, clientProjectsFolderId);
            }
            return null;
          })();
      if (folderResult) {
        for (const [key, folderId] of folderResult.map.entries()) {
          folderMap.set(key, { folderId });
        }
        console.log(`[review/page] Job folder map: ${folderMap.size} variant folders found`);
      }
    } catch (err) {
      console.error('[review/page] Job folder discovery failed:', err instanceof Error ? err.message : err);
    }
  }

  // Pause Ad files can live directly in their own job-level folder even
  // when older projects already have Creative Review Sets for other tactics.
  const pauseKey = `${STANDALONE_REVIEW_VARIANT}:${PAUSE_AD_TACTIC}`;
  if (!folderMap.has(pauseKey) && project.jobFolderId) {
    try {
      const pauseFolderId = await getChildFolderId(drive, project.jobFolderId, PAUSE_AD_TACTIC);
      if (pauseFolderId) folderMap.set(pauseKey, { folderId: pauseFolderId });
    } catch (err) {
      console.warn('[review/page] Pause Ad folder discovery failed:', err instanceof Error ? err.message : err);
    }
  }

  // For each variant×tactic, list all files from the folder
  let sections: TacticSectionData[] = [];
  const allAssetsForCras: Array<{ fileId: string; filename: string; tactic: string; variant: string }> = [];

  for (const variant of VARIANTS) {
    for (const tactic of TACTICS) {
      if (isStandaloneReviewTactic(tactic) && variant !== STANDALONE_REVIEW_VARIANT) continue;
      const folderInfo = folderMap.get(`${variant}:${tactic}`);
      if (!folderInfo) {
        sections.push({ variant, tactic, assets: [], fileCount: 0 });
        continue;
      }

      const listed = await listAllFiles(drive, folderInfo.folderId);
      const assets = (await expandHtml5DeliveryFiles(drive, listed)).files;
      sections.push({
        variant,
        tactic,
        assets,
        fileCount: assets.length,
        groupId: folderInfo.groupId,
      });

      // Collect assets for batch CRAS creation
      for (const asset of assets) {
        allAssetsForCras.push({
          fileId: asset.fileId,
          filename: asset.name,
          tactic,
          variant,
        });
      }
    }
  }

  // Batch ensure CRAS records exist for all Drive-listed files BEFORE first paint
  // so visibility flags (Show in Client Portal) apply to Google Docs as well as video.
  if (allAssetsForCras.length > 0) {
    try {
      const folderIds = Array.from(folderMap.values()).map(f => f.folderId);

      console.log(`[review/page] Drive files found for CRAS sync`, {
        projectId: project.recordId,
        totalFiles: allAssetsForCras.length,
        files: allAssetsForCras.map(a => ({ fileId: a.fileId, filename: a.filename, tactic: a.tactic, variant: a.variant })),
      });

      const result = await batchEnsureCrasRecords(token, project.recordId, allAssetsForCras, { folderIds });
      console.log(`[review/page] CRAS sync complete`, {
        projectId: project.recordId,
        folderIds,
        filesScanned: allAssetsForCras.length,
        recordsCreated: result.created,
        recordsSkipped: result.skipped,
        recordsErrors: result.errors,
      });
    } catch (err) {
      console.error('[review/page] Failed to ensure CRAS records:', err);
    }
  }

  // Same OAuth Drive identity as /api/review/files (downloads already work).
  // Portal-created CRAS rows skip the ingest cron, so Mux must start here.
  void requestReviewMuxBackfill(token);

  // Enrich after ensure so newly created rows are included, and unchecked
  // "Show in Client Portal" rows (including YouTube Links docs) are dropped.
  try {
    const statusMap = await listAssetStatuses(token);
    sections = enrichReviewSectionsFromCras(sections, statusMap, token).map((sec) => ({
      ...sec,
      fileCount: sec.assets.length,
    }));
  } catch (err) {
    console.warn('[review/page] CRAS enrich for SSR failed (non-fatal):', err instanceof Error ? err.message : err);
  }

  return (
    <ReviewPortalClient
      projectName={project.name}
      sections={sections}
      reviewData={reviewData}
      token={token}
      variants={[...VARIANTS]}
    />
  );
}

// ─── Drive helpers (inline, Shared-Drive-safe) ──────────────────────────────

/**
 * List all non-trashed files in a folder, sorted by modified time descending.
 * Handles pagination to ensure all files are retrieved.
 */
async function listAllFiles(
  drive: ReturnType<typeof google.drive>,
  folderId: string,
): Promise<ReviewAsset[]> {
  const allFiles: ReviewAsset[] = [];
  let pageToken: string | undefined = undefined;
  let pageCount = 0;
  
  while (true) {
    const listParams: drive_v3.Params$Resource$Files$List = {
      q: `'${folderId}' in parents and mimeType != 'application/vnd.google-apps.folder' and trashed = false`,
      fields: 'nextPageToken, files(id, name, mimeType, modifiedTime, shortcutDetails(targetId, targetMimeType))',
      orderBy: 'modifiedTime desc',
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
      pageSize: 1000,
      pageToken,
    };
    const res = await drive.files.list(listParams);
    const data: drive_v3.Schema$FileList = res.data;

    const files = (data.files ?? []).map((f) => {
      const shortcutMime = f.shortcutDetails?.targetMimeType?.trim();
      const mimeType =
        f.mimeType === 'application/vnd.google-apps.shortcut' && shortcutMime
          ? shortcutMime
          : f.mimeType || 'application/octet-stream';
      return {
        fileId: f.id!,
        name: f.name!,
        mimeType,
        modifiedTime: f.modifiedTime || '',
      };
    });

    allFiles.push(...files);
    const nextToken = data.nextPageToken ?? undefined;
    pageToken = nextToken;
    pageCount++;
    
    if (pageToken) {
      console.log(`[review/page] Paginating Drive files list: page ${pageCount}, ${files.length} files in this page`);
    } else {
      break;
    }
  }
  
  if (pageCount > 1) {
    console.log(`[review/page] Retrieved ${allFiles.length} files across ${pageCount} pages from folder ${folderId}`);
  }
  
  // Deduplicate by fileId (keep first occurrence, which is most recent due to ordering)
  const seen = new Set<string>();
  return allFiles.filter((f) => {
    if (seen.has(f.fileId)) {
      console.warn(`[review/page] Duplicate fileId detected: ${f.fileId} (${f.name}), skipping duplicate`);
      return false;
    }
    seen.add(f.fileId);
    return true;
  });
}

'use client';

// ReviewPortalClient.tsx
// Client component: renders tabbed variant sections (Prospecting/Retargeting)
// with per-tactic approval UI. Wrapped in AuthorIdentityProvider for identity capture.
//
// Empty-state UX:
// - If variant has 0 total files: single empty-state card, no per-tactic list
// - If variant has files: show tactics with files; hide empty tactics behind toggle

import { useCallback, useEffect, useMemo, useRef, useState, useTransition, Suspense } from 'react';
import { useRouter, useSearchParams, usePathname } from 'next/navigation';
import HiveLogo from '@/components/HiveLogo';
import ReviewSection from './ReviewSection';
import LazyMountSection from './LazyMountSection';
import { AuthorIdentityProvider, useAuthorIdentity } from './AuthorIdentityContext';
import { mergeReviewSections } from '@/lib/review/mergeReviewSections';
import { reviewAssetIsDocumentFile } from '@/lib/review/reviewMediaDisplay';
import {
  formatPendingTypeBreakdown,
  getPortalApprovalStats,
  isAssetPending,
} from './reviewAssetUtils';
import {
  AllCaughtUpEmptyState,
  CampaignTypeApprovalProgress,
  CampaignTypeFilterChips,
  PendingReviewBanner,
  ReviewQueueFilterBar,
  type AssetListFilter,
} from './ReviewPortalApprovalUI';

const DEBOUNCE_MS = 800;

export type ReviewState = 'new' | 'seen' | 'approved' | 'needs_changes';

interface ReviewAsset {
  fileId: string;
  name: string;
  mimeType: string;
  reviewState?: ReviewState;
  clickThroughUrl?: string | null;
  firstSeenByClientAt?: string | null;
  assetApprovedClient?: boolean;
  deliveredAt?: string | null;
  delivered?: boolean;
  deliveredFolderId?: string | null;
  /** URL to open delivered folder/file in Drive. */
  deliveredFileUrl?: string | null;
  airtableRecordId?: string;
  approvedAt?: string | null;
  approvedByName?: string | null;
  approvedByEmail?: string | null;
  firstSeenAt?: string | null;
  lastSeenAt?: string | null;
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
  muxPlaybackId?: string | null;
  muxStatus?: string | null;
  /** CRAS "Mux Aspect Ratio" (e.g. 9:16) — used to size MuxPlayer in the lightbox. */
  muxAspectRatio?: string | null;
}

interface TacticSectionData {
  variant: string;
  tactic: string;
  assets: ReviewAsset[];
  fileCount: number;
  groupId?: string; // Creative Review Sets record ID
  groupApprovalApprovedAt?: string | null;
  groupApprovalApprovedByName?: string | null;
  newSinceApprovalCount?: number;
}

/** Selected batch context (backward compat: deliveryBatchId/recordId aliases). */
export interface DeliveryContext {
  recordId?: string;
  deliveryBatchId: string;
  batchId?: string;
  batchRecordId?: string;
  destinationFolderId: string;
  destinationFolderUrl?: string;
  vendorName: string | null;
  partnerName?: string | null;
  partnerLastSeenAt?: string | null;
  newApprovedCount?: number | null;
  downloadedCount?: number | null;
  status?: string;
  createdTime?: string;
}

/** Batch context from GET /api/review/assets (deliveryBatches); Option B. */
export interface DeliveryBatchOption {
  batchRecordId?: string;
  batchId: string;
  destinationFolderId: string;
  destinationFolderUrl?: string;
  vendorName?: string | null;
  partnerName?: string | null;
  status?: string;
  createdTime?: string;
  recordId?: string;
}

interface TacticFeedback {
  approved: boolean;
  comments: string;
}

type ReviewData = Record<string, TacticFeedback>;

interface ReviewPortalClientProps {
  projectName: string;
  sections: TacticSectionData[];
  reviewData: ReviewData;
  token: string;
  variants: string[];
}

export default function ReviewPortalClient(props: ReviewPortalClientProps) {
  return (
    <AuthorIdentityProvider>
      <Suspense fallback={null}>
        <ReviewPortalClientInner {...props} />
      </Suspense>
    </AuthorIdentityProvider>
  );
}

/** Empty-state card when variant has 0 files. Optional "Leave general feedback" expand. */
function EmptyStateCard({
  variant,
  token,
  initialComments,
}: {
  variant: string;
  token: string;
  initialComments: string;
}) {
  const [expanded, setExpanded] = useState(false);
  const [comments, setComments] = useState(initialComments);
  const [saving, setSaving] = useState(false);
  const [lastSaved, setLastSaved] = useState<string | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRef = useRef<string | null>(null);
  const { identity, requireIdentity } = useAuthorIdentity();

  const save = useCallback(
    async (value: string, currentIdentity: { name: string; email: string }) => {
      setSaving(true);
      try {
        const res = await fetch(
          `/api/review/feedback?token=${encodeURIComponent(token)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              variant,
              tactic: 'General',
              comments: value,
              authorName: currentIdentity.name,
              authorEmail: currentIdentity.email,
            }),
          }
        );
        if (res.ok) setLastSaved(new Date().toLocaleTimeString());
      } catch {
        // silent
      } finally {
        setSaving(false);
      }
    },
    [variant, token]
  );

  const handleChange = useCallback(
    (value: string) => {
      setComments(value);
      if (debounceRef.current) clearTimeout(debounceRef.current);
      pendingRef.current = value;
      debounceRef.current = setTimeout(() => {
        if (pendingRef.current?.trim()) {
          requireIdentity((currentIdentity) => {
            if (pendingRef.current) {
              save(pendingRef.current, currentIdentity);
              pendingRef.current = null;
            }
          });
        }
      }, DEBOUNCE_MS);
    },
    [requireIdentity, save]
  );

  useEffect(() => () => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
  }, []);

  return (
    <div className="rounded-lg border border-gray-700 bg-gray-800/50 p-8 text-center">
      <h2 className="text-xl font-semibold text-white">No assets shared yet</h2>
      <p className="mt-2 text-sm text-gray-400">
        Previews will appear here automatically when files are uploaded.
      </p>
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        className="mt-6 text-sm text-amber-400 hover:text-amber-300 hover:underline"
      >
        {expanded ? 'Hide feedback' : 'Leave general feedback'}
      </button>
      {expanded && (
        <div className="mt-4 text-left">
          <textarea
            value={comments}
            onChange={(e) => handleChange(e.target.value)}
            placeholder="Add comments or feedback..."
            rows={3}
            className="w-full rounded-md border border-gray-600 bg-gray-900 px-3 py-2 text-sm text-gray-200 placeholder-gray-600 focus:outline-none focus:ring-1 focus:ring-amber-500"
          />
          {(saving || lastSaved) && (
            <p className="mt-1 text-xs text-gray-500">
              {saving ? 'Saving...' : `Saved ${lastSaved}`}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

const REFRESH_DELAY_MS = 250;

function ReviewPortalClientInner({
  projectName,
  sections: initialSections,
  reviewData,
  token,
  variants,
}: ReviewPortalClientProps) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const [, startFilterTransition] = useTransition();
  const filterParam = searchParams.get('filter');
  const variantParam = searchParams.get('variant');
  const isQueueView = filterParam === 'pending' || filterParam === 'all';
  const assetListFilter: AssetListFilter = filterParam === 'all' ? 'all' : 'pending';
  const chipVariantFilter =
    isQueueView && variantParam && variants.includes(variantParam) ? variantParam : null;

  const [activeVariant, setActiveVariant] = useState(variants[0]);
  const [showEmptyTactics, setShowEmptyTactics] = useState(false);
  const [sections, setSections] = useState<TacticSectionData[]>(initialSections);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [lastRefreshedAt, setLastRefreshedAt] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [bulkApproving, setBulkApproving] = useState(false);
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' } | null>(null);
  const [selectedFileIds, setSelectedFileIds] = useState<Set<string>>(new Set());
  const [deliveryContext, setDeliveryContext] = useState<DeliveryContext | null>(null);
  const [deliveryBatches, setDeliveryBatches] = useState<DeliveryBatchOption[]>([]);
  const [selectedBatchId, setSelectedBatchId] = useState<string | null>(null);
  const [activePartnerTab, setActivePartnerTab] = useState<'new' | 'all_approved' | 'downloaded'>('new');
  const [markingSeen, setMarkingSeen] = useState(false);
  const [apiCounts, setApiCounts] = useState<{ newApproved: number; approved: number; downloaded: number } | null>(null);
  const [hideApproved, setHideApproved] = useState(false);
  const lastFetchedTokenRef = useRef<string | null>(null);
  const firstSeenInFlightRef = useRef<Set<string>>(new Set());
  const { identity, clearIdentity, requireIdentity } = useAuthorIdentity();

  const portalStats = useMemo(
    () => getPortalApprovalStats(sections, variants),
    [sections, variants]
  );
  const typeBreakdown = useMemo(
    () => formatPendingTypeBreakdown(portalStats.byVariant),
    [portalStats.byVariant]
  );

  const updateReviewUrl = useCallback(
    (updates: { filter?: AssetListFilter | null; variant?: string | null }) => {
      const params = new URLSearchParams(searchParams.toString());
      if (updates.filter === null) {
        params.delete('filter');
        params.delete('variant');
      } else if (updates.filter !== undefined) {
        params.set('filter', updates.filter);
        if (updates.filter === 'all' || updates.filter === 'pending') {
          // keep variant param unless explicitly cleared
        }
      }
      if (updates.variant === null) {
        params.delete('variant');
      } else if (updates.variant !== undefined) {
        params.set('variant', updates.variant);
      }
      const qs = params.toString();
      const href = qs ? `${pathname}?${qs}` : pathname;
      // Keep the click responsive; pending-queue remounts are expensive.
      startFilterTransition(() => {
        router.replace(href, { scroll: false });
      });
    },
    [router, pathname, searchParams, startFilterTransition]
  );

  const enterReviewQueue = useCallback(() => {
    // Scope to the campaign type the reviewer is already browsing so we don't
    // suddenly mount Prospecting + Retargeting (and their Mux posters) at once.
    // They can switch to "All" via the campaign-type chips.
    updateReviewUrl({ filter: 'pending', variant: activeVariant });
  }, [updateReviewUrl, activeVariant]);

  const setQueueFilter = useCallback(
    (filter: AssetListFilter) => {
      updateReviewUrl({ filter });
    },
    [updateReviewUrl]
  );

  const setChipVariant = useCallback(
    (variant: string | null) => {
      updateReviewUrl({ filter: assetListFilter, variant: variant ?? null });
    },
    [updateReviewUrl, assetListFilter]
  );

  const selectCampaignTypeCard = useCallback(
    (variant: string) => {
      setActiveVariant(variant);
      if (isQueueView) {
        updateReviewUrl({ filter: null, variant: null });
      }
    },
    [isQueueView, updateReviewUrl]
  );

  const updateAssetReviewState = useCallback(
    (variant: string, tactic: string, fileId: string, reviewState: ReviewState) => {
      const now = new Date().toISOString();
      setSections((prev) =>
        prev.map((sec) => {
          if (sec.variant !== variant || sec.tactic !== tactic) return sec;
          return {
            ...sec,
            assets: sec.assets.map((a) => {
              if (a.fileId !== fileId) return a;
              const next = { ...a, reviewState };
              if (reviewState === 'approved') {
                next.assetApprovedClient = true;
                next.firstSeenByClientAt = a.firstSeenByClientAt ?? now;
              }
              if (reviewState === 'seen') {
                next.firstSeenByClientAt = a.firstSeenByClientAt ?? now;
              }
              return next;
            }),
          };
        })
      );
    },
    []
  );

  const updateGroupApproval = useCallback(
    (variant: string, tactic: string, approvedAt: string, _approvedByName: string, _approvedByEmail: string) => {
      setSections((prev) =>
        prev.map((sec) => {
          if (sec.variant !== variant || sec.tactic !== tactic) return sec;
          return {
            ...sec,
            groupApprovalApprovedAt: approvedAt,
            groupApprovalApprovedByName: _approvedByName,
            newSinceApprovalCount: 0,
          };
        })
      );
    },
    []
  );

  const doRefresh = useCallback(
    (batchIdOverride?: string | null) => {
      setRefreshError(null);
      setIsRefreshing(true);
      const batchId = batchIdOverride ?? selectedBatchId;
      const url = `/api/review/assets?token=${encodeURIComponent(token)}${batchId ? `&batchId=${encodeURIComponent(batchId)}` : ''}`;
      fetch(url, { cache: 'no-store' })
        .then((res) => (res.ok ? res.json() : Promise.reject(new Error(res.statusText))))
        .then((data: {
          ok?: boolean;
          version?: string;
          sections?: TacticSectionData[];
          lastFetchedAt?: string;
          deliveryContext?: DeliveryContext;
          deliveryBatches?: DeliveryBatchOption[];
          selectedBatchId?: string | null;
          counts?: { newApproved: number; approved: number; downloaded: number };
        }) => {
          if (data.ok === true && (data.version === 'review-assets-v1' || data.version === 'review-assets-v2-airtable-first') && Array.isArray(data.sections)) {
            setSections((prev) => mergeReviewSections(prev, data.sections!));
            setRefreshError(null);
            if (Array.isArray(data.deliveryBatches)) {
              setDeliveryBatches(data.deliveryBatches);
            }
            if (data.selectedBatchId !== undefined) {
              setSelectedBatchId(data.selectedBatchId ?? null);
            }
            if (data.deliveryContext) {
              setDeliveryContext(data.deliveryContext);
            } else {
              setDeliveryContext(null);
            }
            if (data.counts && typeof data.counts.newApproved === 'number' && typeof data.counts.approved === 'number' && typeof data.counts.downloaded === 'number') {
              setApiCounts(data.counts);
            } else {
              setApiCounts(null);
            }
            if (typeof data.lastFetchedAt === 'string') {
              setLastRefreshedAt(data.lastFetchedAt);
            }
            // Fire-and-forget: mark unseen assets as "first seen" (in-flight guard prevents duplicate POSTs)
            const unseenFileIds = data.sections?.flatMap((s) =>
              s.assets.filter((a) => {
                const v = a.firstSeenByClientAt;
                const empty = v == null || (typeof v === 'string' && v.trim() === '');
                return empty;
              }).map((a) => a.fileId)
            ) ?? [];
            const toSend = unseenFileIds.filter((id) => !firstSeenInFlightRef.current.has(id));
            if (toSend.length > 0) {
              toSend.forEach((id) => firstSeenInFlightRef.current.add(id));
              fetch('/api/review/assets/first-seen', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ token, fileIds: toSend }),
              })
                .catch(() => { /* non-blocking */ })
                .finally(() => {
                  toSend.forEach((id) => firstSeenInFlightRef.current.delete(id));
                });
            }
          }
        })
        .catch((err) => {
          setRefreshError(err?.message ?? 'Request failed');
        })
        .finally(() => {
          setIsRefreshing(false);
        });
    },
    [token, selectedBatchId]
  );

  // Fetch asset list after short delay (reduces contention with server render). Abort on unmount/token change.
  useEffect(() => {
    if (lastFetchedTokenRef.current === token) return;
    lastFetchedTokenRef.current = token;
    const timeoutId = setTimeout(doRefresh, REFRESH_DELAY_MS);
    return () => clearTimeout(timeoutId);
  }, [token, doRefresh]);

  // Auto-dismiss toast
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 5000);
    return () => clearTimeout(t);
  }, [toast]);

  // Reset showEmptyTactics and clear selection when switching variants (single-type view only)
  useEffect(() => {
    if (isQueueView) return;
    setShowEmptyTactics(false);
    setSelectedFileIds(new Set());
  }, [activeVariant, isQueueView]);

  useEffect(() => {
    if (isQueueView) {
      setShowEmptyTactics(false);
      setSelectedFileIds(new Set());
    }
  }, [isQueueView, chipVariantFilter, assetListFilter]);

  // Partner tab filter: New = approved && !downloaded && (approved after lastSeen or lastSeen null); All Approved; Downloaded
  const partnerLastSeenAt = deliveryContext?.partnerLastSeenAt ?? null;
  const isNewlyApproved = useCallback(
    (a: ReviewAsset) =>
      !!(
        a.assetApprovedClient &&
        !a.partnerDownloadedAt &&
        (!partnerLastSeenAt || (a.approvedAt && new Date(a.approvedAt) > new Date(partnerLastSeenAt)))
      ),
    [partnerLastSeenAt]
  );
  const isPartnerDownloaded = useCallback((a: ReviewAsset) => !!a.partnerDownloadedAt, []);

  const partnerTabCountsFromSections = useMemo(() => {
    const allAssets = sections.flatMap((s) => s.assets);
    return {
      new: allAssets.filter(isNewlyApproved).length,
      allApproved: allAssets.filter((a) => a.assetApprovedClient).length,
      downloaded: allAssets.filter(isPartnerDownloaded).length,
    };
  }, [sections, isNewlyApproved, isPartnerDownloaded]);

  const partnerTabCounts = deliveryContext && apiCounts
    ? { new: apiCounts.newApproved, allApproved: apiCounts.approved, downloaded: apiCounts.downloaded }
    : partnerTabCountsFromSections;

  const partnerFilterSections = useCallback(
    (secs: TacticSectionData[], tab: 'new' | 'all_approved' | 'downloaded') => {
      return secs.map((sec) => {
        const matchesTab =
          tab === 'new'
            ? isNewlyApproved
            : tab === 'all_approved'
              ? (a: ReviewAsset) => a.assetApprovedClient === true
              : isPartnerDownloaded;
        const filtered = sec.assets.filter(
          (a) => reviewAssetIsDocumentFile(a.mimeType, a.name) || matchesTab(a),
        );
        return { ...sec, assets: filtered, fileCount: filtered.length };
      });
    },
    [isNewlyApproved, isPartnerDownloaded]
  );

  const chipStatsSections = useMemo(() => {
    if (deliveryContext == null) return sections;
    return partnerFilterSections(sections, activePartnerTab);
  }, [sections, deliveryContext, activePartnerTab, partnerFilterSections]);

  const scopedSectionsForQueue = useMemo(() => {
    let secs = sections;
    if (deliveryContext != null) {
      secs = partnerFilterSections(secs, activePartnerTab);
    }
    if (chipVariantFilter) {
      secs = secs.filter((s) => s.variant === chipVariantFilter);
    }
    return secs;
  }, [sections, deliveryContext, activePartnerTab, chipVariantFilter, partnerFilterSections]);

  const queuePendingCount = useMemo(
    () => scopedSectionsForQueue.flatMap((s) => s.assets).filter(isAssetPending).length,
    [scopedSectionsForQueue]
  );

  const queueTotalCount = useMemo(
    () => scopedSectionsForQueue.reduce((sum, s) => sum + s.fileCount, 0),
    [scopedSectionsForQueue]
  );

  const caughtUpStats = useMemo(
    () => getPortalApprovalStats(chipStatsSections, variants),
    [chipStatsSections, variants]
  );

  // Filter sections by view mode
  const baseSectionsForView = useMemo(() => {
    if (isQueueView) {
      return scopedSectionsForQueue;
    }
    let secs = sections.filter((s) => s.variant === activeVariant);
    if (deliveryContext != null) {
      secs = partnerFilterSections(secs, activePartnerTab);
    }
    return secs;
  }, [
    isQueueView,
    scopedSectionsForQueue,
    sections,
    activeVariant,
    deliveryContext,
    activePartnerTab,
    partnerFilterSections,
  ]);

  const chipVariantStats = useMemo(
    () => getPortalApprovalStats(chipStatsSections, variants).byVariant,
    [chipStatsSections, variants]
  );

  // Approval / pending filter for display
  const displaySections = useMemo(() => {
    const applyPendingFilter = isQueueView
      ? assetListFilter === 'pending'
      : hideApproved;
    if (!applyPendingFilter) return baseSectionsForView;
    return baseSectionsForView.map((sec) => {
      const filtered = sec.assets.filter(isAssetPending);
      return { ...sec, assets: filtered, fileCount: filtered.length };
    });
  }, [baseSectionsForView, isQueueView, assetListFilter, hideApproved]);

  const activeSections = isQueueView
    ? scopedSectionsForQueue
    : sections.filter((s) => s.variant === activeVariant);

  const totalFiles = displaySections.reduce((sum, s) => sum + s.fileCount, 0);
  const totalApprovedInVariant = activeSections.reduce(
    (sum, s) => sum + s.assets.filter((a) => a.assetApprovedClient).length,
    0
  );
  const totalInVariant = activeSections.reduce((sum, s) => sum + s.fileCount, 0);
  const showAllCaughtUp =
    isQueueView && assetListFilter === 'pending' && queuePendingCount === 0;
  const sectionsToRender =
    totalFiles === 0
      ? []
      : showEmptyTactics
        ? displaySections
        : displaySections.filter((s) => s.fileCount > 0);
  const selectedCount = selectedFileIds.size;

  const toggleSelection = useCallback((fileId: string) => {
    setSelectedFileIds((prev) => {
      const next = new Set(prev);
      if (next.has(fileId)) next.delete(fileId);
      else next.add(fileId);
      return next;
    });
  }, []);

  const clearSelection = useCallback(() => setSelectedFileIds(new Set()), []);

  /** Toggle: select all unapproved in section, or clear if already all selected. */
  const selectAllUnapprovedInSection = useCallback((unapprovedFileIds: string[]) => {
    setSelectedFileIds((prev) => {
      const allSelected =
        unapprovedFileIds.length > 0 &&
        unapprovedFileIds.every((id) => prev.has(id)) &&
        prev.size === unapprovedFileIds.length;
      return allSelected ? new Set() : new Set(unapprovedFileIds);
    });
  }, []);

  /** Select only the "new since last visit" assets in this section. */
  const selectNewInSection = useCallback((newFileIds: string[]) => {
    setSelectedFileIds(new Set(newFileIds));
  }, []);

  const handleSingleAssetApprovedResult = useCallback(
    (success: boolean, message?: string) => {
      setToast({
        message: message ?? (success ? 'Approved' : 'Failed to approve'),
        type: success ? 'success' : 'error',
      });
    },
    []
  );

  const handleApproveSelected = useCallback(() => {
    const fileIds = Array.from(selectedFileIds);
    if (fileIds.length === 0) return;
    
    requireIdentity((currentIdentity) => {
      const batchId = selectedBatchId ?? deliveryContext?.deliveryBatchId ?? undefined;
      const sectionsForApprove = sections
        .map((sec) => {
          const fileIdsInSection = sec.assets
            .filter((a) => selectedFileIds.has(a.fileId))
            .map((a) => a.fileId);
          if (fileIdsInSection.length === 0) return null;
          return { variant: sec.variant, tactic: sec.tactic, fileIds: fileIdsInSection };
        })
        .filter((s): s is { variant: string; tactic: string; fileIds: string[] } => s != null);
      setBulkApproving(true);
      setToast(null);
      
      // Optimistically update local state to show Approved badges immediately
      const approvedAt = new Date().toISOString();
      const approvedByName = currentIdentity.name;
      const approvedByEmail = currentIdentity.email;
      
      setSections((prev) =>
        prev.map((sec) => {
          const hasSelectedAssets = sec.assets.some((a) => selectedFileIds.has(a.fileId));
          if (!hasSelectedAssets) return sec;
          return {
            ...sec,
            assets: sec.assets.map((a) => {
              if (!selectedFileIds.has(a.fileId)) return a;
              // Mark as approved immediately
              return {
                ...a,
                assetApprovedClient: true,
                reviewState: 'approved' as ReviewState,
                approvedAt,
                approvedByName,
                approvedByEmail,
                firstSeenByClientAt: a.firstSeenByClientAt ?? approvedAt,
              };
            }),
          };
        })
      );
      
      fetch('/api/review/assets/bulk-approve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({
          token,
          fileIds,
          approvedAt,
          approvedByName,
          approvedByEmail,
          deliveryBatchId: batchId ?? undefined,
          sections: sectionsForApprove,
        }),
      })
        .then((res) => res.json())
        .then((data: { ok?: boolean; approved?: number; alreadyApproved?: number; error?: string; partial?: boolean }) => {
          if (data.ok === true) {
            const approved = data.approved ?? 0;
            const alreadyApproved = data.alreadyApproved ?? 0;
            setToast({
              message: `Approved ${approved} assets${alreadyApproved > 0 ? ` (${alreadyApproved} already approved)` : ''}.`,
              type: 'success',
            });
            setSelectedFileIds(new Set());
            // Refresh to get server state (in case of any discrepancies)
            doRefresh();
          } else {
            const approved = data.approved ?? 0;
            const partial = data.partial === true && approved > 0;
            setToast({
              message: partial
                ? `Error: ${data.error ?? 'Update failed'}. ${approved} approved before failure.`
                : (data.error ?? 'Bulk approve failed'),
              type: 'error',
            });
            // On error, refresh to revert optimistic update
            doRefresh();
          }
        })
        .catch((err) => {
          setToast({
            message: err?.message ?? 'Bulk approve failed',
            type: 'error',
          });
          // On error, refresh to revert optimistic update
          doRefresh();
        })
        .finally(() => {
          setBulkApproving(false);
        });
    });
  }, [token, selectedFileIds, sections, selectedBatchId, deliveryContext?.deliveryBatchId, doRefresh, requireIdentity]);

  const handleMarkSeen = useCallback(() => {
    const batchId = selectedBatchId ?? deliveryContext?.deliveryBatchId;
    if (!batchId) return;
    setMarkingSeen(true);
    fetch('/api/review/assets/mark-seen', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, batchId }),
    })
      .then((res) => res.ok ? res.json() : Promise.reject(new Error(res.statusText)))
      .then(() => {
        setToast({ message: 'Marked all as seen.', type: 'success' });
        doRefresh();
      })
      .catch((err) => {
        setToast({ message: err?.message ?? 'Failed to mark as seen', type: 'error' });
      })
      .finally(() => setMarkingSeen(false));
  }, [token, selectedBatchId, deliveryContext, doRefresh]);

  const handleMarkDownloaded = useCallback(
    (fileIds: string[]) => {
      if (fileIds.length === 0) return;
      fetch('/api/review/assets/mark-downloaded', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token,
          fileIds,
          deliveryBatchId: deliveryContext?.deliveryBatchId,
        }),
      })
        .then((res) => res.ok ? undefined : Promise.reject(new Error(res.statusText)))
        .then(() => doRefresh())
        .catch(() => { /* non-blocking */ });
    },
    [token, deliveryContext?.deliveryBatchId, doRefresh]
  );

  /** Partner view: get signed download URL, open in new tab, refresh list after delay. */
  const handleDownloadAsset = useCallback(
    async (assetId: string) => {
      try {
        const res = await fetch('/api/review/assets/download-link', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token, assetId }),
        });
        const data = await res.json();
        if (!data.ok || !data.url) {
          setToast({
            message: data.error ?? 'Could not get download link',
            type: 'error',
          });
          return;
        }
        window.open(data.url, '_blank');
        setTimeout(doRefresh, 3000);
      } catch (err) {
        setToast({
          message: err instanceof Error ? err.message : 'Download failed',
          type: 'error',
        });
      }
    },
    [token, doRefresh]
  );

  return (
    <main className="min-h-screen bg-[#111827] text-gray-100">
      <div className="mx-auto max-w-6xl px-4 py-5 sm:px-6 lg:px-8">
        {/* Header: logo inline with title, identity display */}
        <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-3">
            <HiveLogo className="h-6 w-auto shrink-0 opacity-90" />
            <h1 className="text-xl font-bold text-white sm:text-2xl">
              {projectName} &ndash; Creative Review
            </h1>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-3">
            {deliveryBatches.length > 0 && (partnerTabCounts.new > 0 || deliveryContext) && (
              <button
                type="button"
                onClick={handleMarkSeen}
                disabled={markingSeen || isRefreshing}
                className="rounded-md border border-gray-600 bg-gray-800 px-3 py-2 text-sm font-medium text-gray-200 hover:bg-gray-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {markingSeen ? 'Updating…' : 'Mark all as seen'}
              </button>
            )}
            {(isRefreshing || lastRefreshedAt || refreshError) && (
              <p className="text-xs text-gray-500" suppressHydrationWarning>
                {isRefreshing
                  ? 'Refreshing assets…'
                  : refreshError
                    ? `Asset refresh failed (${refreshError})`
                    : lastRefreshedAt
                      ? `Last refreshed: ${new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' }).format(new Date(lastRefreshedAt))}`
                      : null}
              </p>
            )}
            {identity && (
            <div className="flex items-center gap-3 rounded-lg bg-gray-800/50 px-3 py-2">
              <div className="text-right">
                <p className="text-sm font-medium text-gray-200">{identity.name}</p>
                <p className="text-xs text-gray-500">{identity.email}</p>
              </div>
              <button
                onClick={clearIdentity}
                className="rounded p-1 text-gray-500 hover:bg-gray-700 hover:text-gray-300"
                title="Change identity"
              >
                <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                </svg>
              </button>
            </div>
            )}
          </div>
        </div>

        {/* Batch selector when multiple batches (default = selectedBatchId from API) */}
        {deliveryBatches.length > 1 && (
          <div className="mb-4 flex items-center gap-2">
            <label htmlFor="review-batch-select" className="text-sm font-medium text-gray-300">
              Batch
            </label>
            <select
              id="review-batch-select"
              value={selectedBatchId ?? ''}
              onChange={(e) => {
                const next = e.target.value || null;
                setSelectedBatchId(next);
                doRefresh(next ?? undefined);
              }}
              disabled={isRefreshing}
              className="rounded-md border border-gray-600 bg-gray-800 px-3 py-2 text-sm text-gray-200 focus:border-amber-500 focus:outline-none focus:ring-1 focus:ring-amber-500 disabled:opacity-50"
            >
              {deliveryBatches.map((b) => (
                <option key={b.batchId} value={b.batchId}>
                  {b.batchId} {b.status ? `(${b.status})` : ''}
                </option>
              ))}
            </select>
          </div>
        )}

        {/* Partner view tabs: New, All Approved, Downloaded (when any batch exists) */}
        {deliveryBatches.length > 0 && (
          <div className="mb-4 flex gap-2 border-b border-gray-700">
            {(
              [
                { id: 'new' as const, label: 'New', count: partnerTabCounts.new },
                { id: 'all_approved' as const, label: 'All Approved', count: partnerTabCounts.allApproved },
                { id: 'downloaded' as const, label: 'Downloaded', count: partnerTabCounts.downloaded },
              ] as const
            ).map(({ id, label, count }) => (
              <button
                key={id}
                type="button"
                onClick={() => setActivePartnerTab(id)}
                className={`relative px-3 py-2 text-sm font-medium transition-colors ${
                  activePartnerTab === id ? 'text-amber-400' : 'text-gray-400 hover:text-gray-200'
                }`}
              >
                {label}
                <span className="ml-2 text-xs text-gray-500">({count})</span>
                {activePartnerTab === id && (
                  <span className="absolute bottom-0 left-0 right-0 h-0.5 bg-amber-400" />
                )}
              </button>
            ))}
          </div>
        )}

        {/* Pending review banner (landing view only) */}
        {!isQueueView && portalStats.totalPending > 0 && (
          <PendingReviewBanner
            totalPending={portalStats.totalPending}
            typeBreakdown={typeBreakdown}
            onReviewPending={enterReviewQueue}
          />
        )}

        {/* Campaign type picker or review queue filters */}
        {isQueueView ? (
          <div className="mb-8">
            <ReviewQueueFilterBar
              filter={assetListFilter}
              pendingCount={queuePendingCount}
              totalCount={queueTotalCount}
              onSetFilter={setQueueFilter}
            />
            <CampaignTypeFilterChips
              byVariant={chipVariantStats}
              activeVariant={chipVariantFilter}
              onSelectVariant={setChipVariant}
            />
          </div>
        ) : (
        <div className="mb-8">
          <p className="mb-3 text-sm font-medium uppercase tracking-wider text-gray-500">
            Select campaign type
          </p>
          <div className="flex flex-wrap gap-3">
            {variants.map((variant) => {
              const stats = portalStats.byVariant.find((v) => v.variant === variant) ?? {
                variant,
                total: 0,
                approved: 0,
                pending: 0,
              };
              const isActive = variant === activeVariant;

              return (
                <button
                  key={variant}
                  type="button"
                  onClick={() => selectCampaignTypeCard(variant)}
                  className={`group relative flex min-w-[min(100%,16rem)] flex-1 flex-col items-stretch rounded-xl px-5 py-4 text-left transition-all sm:max-w-md ${
                    isActive
                      ? 'bg-amber-500/20 ring-2 ring-amber-500 ring-offset-2 ring-offset-gray-900'
                      : 'bg-gray-800/80 hover:bg-gray-700/80 ring-1 ring-gray-700'
                  }`}
                >
                  <div className="flex items-center gap-3">
                    <div
                      className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-lg ${
                        isActive ? 'bg-amber-500/30' : 'bg-gray-700'
                      }`}
                    >
                      {variant === 'Prospecting' ? (
                        <svg className={`h-5 w-5 ${isActive ? 'text-amber-400' : 'text-gray-400'}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                        </svg>
                      ) : (
                        <svg className={`h-5 w-5 ${isActive ? 'text-amber-400' : 'text-gray-400'}`} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                        </svg>
                      )}
                    </div>
                    <p className={`min-w-0 flex-1 text-lg font-semibold ${isActive ? 'text-white' : 'text-gray-200'}`}>
                      {variant}
                    </p>
                    {isActive && (
                      <div className="absolute -right-1 -top-1 h-3 w-3 rounded-full bg-amber-500" />
                    )}
                  </div>
                  <CampaignTypeApprovalProgress
                    approved={stats.approved}
                    total={stats.total}
                    pending={stats.pending}
                  />
                </button>
              );
            })}
          </div>
        </div>
        )}

        {/* Action bar when 1+ selected */}
        {selectedCount > 0 && (
          <div className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3">
            <button
              type="button"
              onClick={handleApproveSelected}
              disabled={bulkApproving || isRefreshing}
              className="rounded-md bg-amber-600 px-3 py-2 text-sm font-medium text-white hover:bg-amber-500 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {bulkApproving ? 'Approving…' : `Approve selected (${selectedCount})`}
            </button>
            <button
              type="button"
              onClick={clearSelection}
              className="rounded-md border border-gray-600 bg-gray-800 px-3 py-2 text-sm font-medium text-gray-300 hover:bg-gray-700"
            >
              Clear
            </button>
          </div>
        )}

        {/* Filter: Needs Review toggle (single campaign type view only) */}
        {!isQueueView && totalInVariant > 0 && totalApprovedInVariant > 0 && (
          <div className="mb-4 flex items-center gap-3">
            <button
              type="button"
              onClick={() => setHideApproved((v) => !v)}
              className={`flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                hideApproved
                  ? 'bg-amber-500/20 text-amber-400 ring-1 ring-amber-500/50'
                  : 'bg-gray-800 text-gray-400 hover:bg-gray-700 hover:text-gray-200 ring-1 ring-gray-700'
              }`}
            >
              <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 4a1 1 0 011-1h16a1 1 0 011 1v2.586a1 1 0 01-.293.707l-6.414 6.414a1 1 0 00-.293.707V17l-4 4v-6.586a1 1 0 00-.293-.707L3.293 7.293A1 1 0 013 6.586V4z" />
              </svg>
              {hideApproved ? 'Needs Review' : 'Needs Review'}
            </button>
            {hideApproved && (
              <span className="text-xs text-gray-500">
                Showing {totalInVariant - totalApprovedInVariant} of {totalInVariant} assets ({totalApprovedInVariant} approved hidden)
              </span>
            )}
          </div>
        )}

        {/* Content: empty-state card or tactic sections */}
        {showAllCaughtUp ? (
          <AllCaughtUpEmptyState
            totalApproved={caughtUpStats.totalApproved}
            totalCount={caughtUpStats.totalCount}
            onViewAll={() => setQueueFilter('all')}
          />
        ) : totalFiles === 0 ? (
          <EmptyStateCard
            variant={isQueueView ? (chipVariantFilter ?? variants[0]) : activeVariant}
            token={token}
            initialComments={
              reviewData[`${isQueueView ? chipVariantFilter ?? variants[0] : activeVariant}:General`]?.comments ?? ''
            }
          />
        ) : (
          <>
            {sectionsToRender.map((section, sectionIndex) => {
              const feedbackKey = `${section.variant}:${section.tactic}`;
              return (
                <LazyMountSection key={feedbackKey} eager={sectionIndex < 2}>
                  <ReviewSection
                    variant={section.variant}
                    tactic={section.tactic}
                    assets={section.assets}
                    fileCount={section.fileCount}
                    token={token}
                    initialFeedback={
                      reviewData[feedbackKey] ?? { approved: false, comments: '' }
                    }
                    groupId={section.groupId}
                    onAssetStatusChange={updateAssetReviewState}
                    groupApprovalApprovedAt={section.groupApprovalApprovedAt}
                    groupApprovalApprovedByName={section.groupApprovalApprovedByName}
                    newSinceApprovalCount={section.newSinceApprovalCount}
                    onGroupApproved={updateGroupApproval}
                    selectedFileIds={selectedFileIds}
                    onToggleSelect={toggleSelection}
                    onSelectAllUnapprovedInSection={selectAllUnapprovedInSection}
                    onSelectNewInSection={selectNewInSection}
                    onSingleAssetApprovedResult={handleSingleAssetApprovedResult}
                    deliveryBatchId={deliveryContext?.deliveryBatchId}
                    onPartnerDownload={deliveryContext ? handleMarkDownloaded : undefined}
                    onDownloadAsset={deliveryContext ? handleDownloadAsset : undefined}
                  />
                </LazyMountSection>
              );
            })}

            {/* Show empty tactics toggle */}
            {displaySections.some((s) => s.fileCount === 0) && (
              <button
                type="button"
                onClick={() => setShowEmptyTactics(!showEmptyTactics)}
                className="mt-4 text-sm text-amber-400 hover:text-amber-300 hover:underline"
              >
                {showEmptyTactics ? 'Hide empty tactics' : 'Show empty tactics'}
              </button>
            )}
          </>
        )}

        {/* Toast (global so it shows for bulk approve / deliver from any view) */}
        {toast && (
          <div
            className={`fixed bottom-6 left-1/2 z-50 -translate-x-1/2 rounded-lg px-4 py-3 shadow-lg ${
              toast.type === 'success' ? 'bg-emerald-600 text-white' : 'bg-red-600 text-white'
            }`}
            role="alert"
          >
            <p className="text-sm font-medium">{toast.message}</p>
          </div>
        )}

      </div>
    </main>
  );
}

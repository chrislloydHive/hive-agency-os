'use client';

// AssetLightbox.tsx
// Modal/lightbox component for viewing assets at full size with navigation.
// Supports images, video, and audio. ESC to close, arrow keys to navigate.
// Includes per-asset commenting with required author identity.

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useAuthorIdentity, type AuthorIdentity } from './AuthorIdentityContext';
import {
  buildReviewFileProxyUrl,
  reviewAssetIsAudio,
  reviewAssetIsImage,
  reviewAssetIsVideo,
} from '@/lib/review/reviewMediaDisplay';
import DriveFileThumbnail from './DriveFileThumbnail';
import { ReviewAudioPlayer } from './ReviewAudioPlayer';
import { reviewFileDownloadHref } from './ReviewSection';
import { Html5AdFrame } from './Html5AdFrame';
import { html5DownloadUrl, parseHtml5PortalFileId } from '@/lib/review/html5PortalIds';
import type { ReviewState } from './ReviewPortalClient';
import { REVIEW_APPROVE_BUTTON_CLASS, REVIEW_APPROVED_INDICATOR_CLASS } from './reviewAssetUtils';
import MuxPlayer from '@mux/mux-player-react';
import {
  muxThumbnailImageUrl,
  parseMuxAspectDimensions,
  reviewTacticPrefersAnimatedMuxPreview,
} from '@/lib/review/muxThumbnail';

type MediaPhase = 'loading' | 'ready' | 'error';

const MEDIA_LOAD_TIMEOUT_MS = 20_000;

function MediaLoadingStatus({
  label,
  progress,
}: {
  label: string;
  progress: number | null;
}) {
  return (
    <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-gray-900/75 px-6 text-center">
      <div
        className="h-8 w-8 animate-spin rounded-full border-2 border-gray-600 border-t-amber-500"
        aria-hidden
      />
      <p className="text-sm text-gray-100">{label}</p>
      <div
        className="h-1.5 w-full max-w-xs overflow-hidden rounded bg-gray-700"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={progress == null ? undefined : Math.round(progress * 100)}
      >
        <div
          className="h-full bg-amber-500 transition-all duration-200"
          style={{ width: progress == null ? '35%' : `${Math.round(Math.min(1, Math.max(0, progress)) * 100)}%` }}
        />
      </div>
    </div>
  );
}

function MediaFailed({
  message,
  downloadHref,
  fileName,
}: {
  message: string;
  downloadHref: string;
  fileName: string;
}) {
  return (
    <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-4 bg-gray-900/90 px-6 text-center">
      <p className="max-w-md text-sm text-gray-200">{message}</p>
      <a
        href={downloadHref}
        className="rounded-lg bg-amber-500 px-4 py-2 text-sm font-medium text-gray-900 hover:bg-amber-400"
      >
        Download {fileName}
      </a>
    </div>
  );
}

function bufferedFraction(el: HTMLMediaElement): number | null {
  if (!Number.isFinite(el.duration) || el.duration <= 0 || el.buffered.length === 0) return null;
  return el.buffered.end(el.buffered.length - 1) / el.duration;
}

/** Fill the stage and letterbox — never use intrinsic height (that clips tall banners). */
const FIT_CONTAIN: CSSProperties = {
  display: 'block',
  width: '100%',
  height: '100%',
  maxWidth: '100%',
  maxHeight: '100%',
  minWidth: 0,
  minHeight: 0,
  objectFit: 'contain',
  objectPosition: 'center',
};

const MUX_FIT_CONTAIN: CSSProperties = {
  ...FIT_CONTAIN,
  aspectRatio: 'auto',
  ['--media-object-fit' as string]: 'contain',
  ['--media-object-position' as string]: 'center',
};

function MediaStage({ children }: { children: ReactNode }) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: '100%',
        height: '100%',
        minHeight: 0,
        minWidth: 0,
        overflow: 'hidden',
        padding: 12,
        containerType: 'size',
      }}
    >
      {children}
    </div>
  );
}

/** Box that keeps the creative aspect and fits entirely inside the stage. */
function FittedFrame({
  aspect,
  children,
}: {
  aspect?: string | null;
  children: ReactNode;
}) {
  const parsed = aspect?.trim() ? parseMuxAspectDimensions(aspect) : null;
  const frameStyle: CSSProperties = parsed
    ? {
        aspectRatio: parsed.cssRatio,
        width: `min(100cqw, calc(100cqh * ${parsed.widthNum} / ${parsed.heightNum}))`,
        height: 'auto',
        maxHeight: '100cqh',
        position: 'relative',
      }
    : {
        width: '100%',
        height: '100%',
        minHeight: 0,
        minWidth: 0,
        position: 'relative',
      };
  return (
    <div style={frameStyle}>
      <div style={{ position: 'absolute', inset: 0, overflow: 'hidden' }}>{children}</div>
    </div>
  );
}

/**
 * Full Mux HLS in the lightbox. Progressive MP4s 404 on these assets.
 * Display: muted looping banner — cached still until playback starts.
 * Social/Video: real player with controls so the clip is watchable.
 */
function LightboxMuxVideo({
  playbackId,
  alt,
  muxAspectRatio,
  variant,
}: {
  playbackId: string;
  alt: string;
  muxAspectRatio?: string | null;
  variant: 'display' | 'video';
}) {
  const isDisplay = variant === 'display';
  const poster = useMemo(
    () =>
      muxThumbnailImageUrl(playbackId, {
        logicalWidthPx: 960,
        fitMode: 'preserve',
        muxAspectRatio,
        timeSeconds: 1.5,
      }),
    [playbackId, muxAspectRatio],
  );
  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setPlaying(false);
    setFailed(false);
  }, [playbackId]);

  return (
    <MediaStage>
      <FittedFrame aspect={muxAspectRatio}>
        {isDisplay && !playing ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={poster} alt={alt} style={FIT_CONTAIN} />
        ) : null}
        {failed ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={poster} alt={alt} style={FIT_CONTAIN} />
        ) : (
        <MuxPlayer
          playbackId={playbackId}
          streamType="on-demand"
          autoPlay="muted"
          muted
          loop={isDisplay}
          playsInline
          nohotkeys={isDisplay}
          preload="auto"
          capRenditionToPlayerSize
          placeholder={poster}
          thumbnailTime={1.5}
          title={alt}
          onError={() => setFailed(true)}
          onPlaying={() => setPlaying(true)}
          style={{
            ...MUX_FIT_CONTAIN,
            ...(isDisplay ? { ['--controls' as string]: 'none' } : {}),
            ...(isDisplay && !playing
              ? { position: 'absolute', inset: 0, opacity: 0, pointerEvents: 'none' }
              : {}),
          }}
        />
        )}
        {!isDisplay && !playing && !failed ? <MediaLoadingStatus label="Loading video…" progress={null} /> : null}
      </FittedFrame>
    </MediaStage>
  );
}

function LightboxImage({
  src,
  alt,
  downloadHref,
  fileName,
}: {
  src: string;
  alt: string;
  downloadHref: string;
  fileName: string;
}) {
  const [phase, setPhase] = useState<MediaPhase>('loading');

  useEffect(() => {
    setPhase('loading');
    const timer = window.setTimeout(() => {
      setPhase((current) => (current === 'loading' ? 'error' : current));
    }, MEDIA_LOAD_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [src]);

  return (
    <MediaStage>
      <div className="relative h-full w-full">
        {phase === 'loading' ? <MediaLoadingStatus label="Loading image…" progress={null} /> : null}
        {phase === 'error' ? (
          <MediaFailed
            message="This image didn’t load."
            downloadHref={downloadHref}
            fileName={fileName}
          />
        ) : null}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={src}
          alt={alt}
          style={{ ...FIT_CONTAIN, visibility: phase === 'ready' ? 'visible' : 'hidden' }}
          onLoad={() => setPhase('ready')}
          onError={() => setPhase('error')}
        />
      </div>
    </MediaStage>
  );
}

function LightboxVideoPreview({
  src,
  fileName,
}: {
  src: string;
  fileName: string;
}) {
  const [phase, setPhase] = useState<MediaPhase>('loading');
  const [progress, setProgress] = useState<number | null>(null);
  const dl = reviewFileDownloadHref(src);

  useEffect(() => {
    setPhase('loading');
    setProgress(null);
    const timer = window.setTimeout(() => {
      setPhase((current) => (current === 'loading' ? 'error' : current));
    }, MEDIA_LOAD_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [src]);

  const noteProgress = (el: HTMLVideoElement) => {
    const fraction = bufferedFraction(el);
    if (fraction != null) setProgress(fraction);
  };

  return (
    <MediaStage>
      <div className="relative h-full w-full">
        {phase === 'loading' ? <MediaLoadingStatus label="Loading video…" progress={progress} /> : null}
        {phase === 'error' ? (
          <MediaFailed
            message="This video didn’t start. Download it and open it in QuickTime or VLC. You can still approve it here."
            downloadHref={dl}
            fileName={fileName}
          />
        ) : null}
        <video
          key={src}
          src={src}
          style={{ ...FIT_CONTAIN, visibility: phase === 'ready' ? 'visible' : 'hidden' }}
          controls
          playsInline
          preload="metadata"
          onLoadedData={(e) => {
            noteProgress(e.currentTarget);
            setPhase('ready');
          }}
          onCanPlay={(e) => {
            noteProgress(e.currentTarget);
            setPhase('ready');
          }}
          onProgress={(e) => noteProgress(e.currentTarget)}
          onError={() => setPhase('error')}
        />
      </div>
    </MediaStage>
  );
}

interface ReviewAsset {
  fileId: string;
  name: string;
  mimeType: string;
  clickThroughUrl?: string | null;
  assetApprovedClient?: boolean;
  delivered?: boolean;
  deliveredFileUrl?: string | null;
  deliveredFolderId?: string | null;
  approvedAt?: string | null;
  approvedByName?: string | null;
  approvedByEmail?: string | null;
  firstSeenAt?: string | null;
  lastSeenAt?: string | null;
  /** CRAS record id — file proxy auth when token+fileId index misses. */
  airtableRecordId?: string;
  muxPlaybackId?: string | null;
  muxStatus?: string | null;
  muxAspectRatio?: string | null;
}

interface AssetComment {
  id: string;
  comment: string;
  createdAt: string;
  authorName: string;
  authorEmail?: string;
}

interface AssetLightboxProps {
  assets: ReviewAsset[];
  currentIndex: number;
  variant: string;
  tactic: string;
  token: string;
  onClose: () => void;
  onNavigate: (index: number) => void;
  onAssetStatusChange?: (variant: string, tactic: string, fileId: string, reviewState: ReviewState) => void;
  /** Called after single-asset approve (success or error) to show toast. */
  onApprovedResult?: (success: boolean, message?: string) => void;
  /** Partner view: call when partner views an asset (record as downloaded). */
  onPartnerDownload?: (fileIds: string[]) => void;
  /** When set, written to CRAS Delivery Batch ID when user approves. */
  deliveryBatchId?: string | null;
}

export default function AssetLightbox({
  assets,
  currentIndex,
  variant,
  tactic,
  token,
  onClose,
  onNavigate,
  onAssetStatusChange,
  onApprovedResult,
  onPartnerDownload,
  deliveryBatchId,
}: AssetLightboxProps) {
  const overlayRef = useRef<HTMLDivElement>(null);
  const asset = assets[currentIndex];

  const { identity, requireIdentity } = useAuthorIdentity();

  // Comments state
  const [comments, setComments] = useState<AssetComment[]>([]);
  const [loadingComments, setLoadingComments] = useState(false);
  const [newComment, setNewComment] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [showComments, setShowComments] = useState(false);
  const [approving, setApproving] = useState(false);
  const seenSentRef = useRef<Set<string>>(new Set());
  const partnerDownloadSentRef = useRef<Set<string>>(new Set());

  // Partner view: record asset as downloaded when viewed in lightbox (once per asset)
  useEffect(() => {
    if (!asset || !onPartnerDownload) return;
    const key = `${token}::${asset.fileId}`;
    if (partnerDownloadSentRef.current.has(key)) return;
    partnerDownloadSentRef.current.add(key);
    onPartnerDownload([asset.fileId]);
  }, [asset?.fileId, token, onPartnerDownload]);

  // Mark asset as seen when lightbox opens (once per asset)
  useEffect(() => {
    if (!asset) return;
    const key = `${token}::${asset.fileId}`;
    if (seenSentRef.current.has(key)) return;
    seenSentRef.current.add(key);
    fetch('/api/review/assets/seen', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify({
        token,
        driveFileId: asset.fileId,
        filename: asset.name,
        tactic,
        variant,
        authorName: identity?.name,
        authorEmail: identity?.email,
      }),
    })
      .then((res) => {
        if (res.ok && onAssetStatusChange) onAssetStatusChange(variant, tactic, asset.fileId, 'seen');
      })
      .catch(() => {});
  }, [asset?.fileId, asset?.name, token, variant, tactic, identity?.name, identity?.email, onAssetStatusChange]);

  // Fetch comments for current asset
  useEffect(() => {
    if (!asset) return;

    const fetchComments = async () => {
      setLoadingComments(true);
      try {
        // API will resolve CRAS ID from fileId
        const params = new URLSearchParams({
          token,
          fileId: asset.fileId,
        });
        
        const res = await fetch(`/api/comments/asset?${params}`, {
          cache: 'no-store',
        });
        if (res.ok) {
          const data = await res.json();
          setComments((data.comments || []).map((c: any) => ({
            id: c.id,
            comment: c.body,
            createdAt: c.createdAt,
            authorName: c.author,
            authorEmail: c.authorEmail,
          })));
        } else {
          // Fallback to old API
          const oldParams = new URLSearchParams({
            token,
            variant,
            tactic,
            fileId: asset.fileId,
          });
          const oldRes = await fetch(`/api/review/comments?${oldParams}`);
          if (oldRes.ok) {
            const oldData = await oldRes.json();
            setComments(oldData.comments || []);
          }
        }
      } catch {
        // Silent fail
      } finally {
        setLoadingComments(false);
      }
    };

    fetchComments();
  }, [asset?.fileId, token, variant, tactic]);

  const submitComment = useCallback(async (currentIdentity: AuthorIdentity) => {
    if (!newComment.trim() || !asset || !currentIdentity) {
      console.warn('[AssetLightbox] Cannot submit comment:', {
        hasComment: !!newComment.trim(),
        hasAsset: !!asset,
        hasIdentity: !!currentIdentity,
      });
      return;
    }

    console.log('[AssetLightbox] Submitting asset comment:', {
      fileId: asset.fileId,
      fileIdType: typeof asset.fileId,
      tactic,
      variant,
      commentLength: newComment.trim().length,
      token: token ? 'present' : 'missing',
    });

    setSubmitting(true);
    try {
      // Use new API (will resolve CRAS ID from fileId)
      const payload: Record<string, unknown> = {
        body: newComment.trim(),
        authorName: currentIdentity.name,
        authorEmail: currentIdentity.email,
        tactic,
        variant,
        fileId: asset.fileId,
      };
      
      console.log('[AssetLightbox] Sending asset comment payload:', {
        ...payload,
        body: typeof payload.body === 'string' ? payload.body.substring(0, 50) + '...' : payload.body,
      });
      
      const res = await fetch(`/api/comments/asset?token=${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify(payload),
      });

      console.log('[AssetLightbox] Asset comment response:', {
        ok: res.ok,
        status: res.status,
        statusText: res.statusText,
      });

      if (res.ok) {
        const data = await res.json();
        console.log('[AssetLightbox] Asset comment created successfully:', {
          hasComment: !!data.comment,
          commentId: data.comment?.id,
        });
        setComments((prev) => [{
          id: data.comment.id,
          comment: data.comment.body,
          createdAt: data.comment.createdAt,
          authorName: data.comment.author,
          authorEmail: data.comment.authorEmail,
        }, ...prev]);
        setNewComment('');
      } else {
        const errorData = await res.json().catch(() => ({ error: 'Unknown error' }));
        console.error('[AssetLightbox] Failed to submit asset comment:', {
          status: res.status,
          statusText: res.statusText,
          error: errorData.error || errorData.message,
          errorData,
        });
        
        // Fallback to old API (for backward compatibility)
        console.warn('[AssetLightbox] Attempting fallback to old API...');
        try {
          const oldRes = await fetch(`/api/review/comments?token=${encodeURIComponent(token)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            cache: 'no-store',
            body: JSON.stringify({
              token,
              body: newComment.trim(),
              authorName: currentIdentity.name,
              authorEmail: currentIdentity.email,
              tactic,
              variantGroup: variant,
              concept: '',
              driveFileId: asset.fileId,
              filename: asset.name,
              variant,
              fileId: asset.fileId,
              fileName: asset.name,
              comment: newComment.trim(),
            }),
          });

          if (oldRes.ok) {
            const oldData = await oldRes.json();
            console.log('[AssetLightbox] Fallback API succeeded');
            setComments((prev) => [...prev, oldData.comment]);
            setNewComment('');
          } else {
            console.error('[AssetLightbox] Fallback API also failed:', {
              status: oldRes.status,
              statusText: oldRes.statusText,
            });
          }
        } catch (fallbackErr) {
          console.error('[AssetLightbox] Fallback API exception:', fallbackErr);
        }
      }
    } catch (err) {
      console.error('[AssetLightbox] Exception submitting asset comment:', {
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      });
    } finally {
      setSubmitting(false);
    }
  }, [newComment, asset, token, variant, tactic]);

  const handleSubmitComment = () => {
    if (!newComment.trim()) return;
    requireIdentity((currentIdentity) => {
      submitComment(currentIdentity);
    });
  };

  const handleApprove = useCallback(() => {
    if (!asset) return;
    requireIdentity(async (currentIdentity) => {
      setApproving(true);
      try {
        const res = await fetch('/api/review/assets/approve', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          cache: 'no-store',
          body: JSON.stringify({
            token,
            driveFileId: asset.fileId,
            approvedAt: new Date().toISOString(),
            approvedByName: currentIdentity.name,
            approvedByEmail: currentIdentity.email,
            deliveryBatchId: deliveryBatchId ?? undefined,
            tactic,
            variant,
            filename: asset.name,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok) {
          if (onAssetStatusChange) {
            onAssetStatusChange(variant, tactic, asset.fileId, 'approved');
          }
          const msg = data.alreadyApproved ? 'Already approved' : 'Approved';
          onApprovedResult?.(true, msg);
        } else {
          const msg =
            data?.error ?? (data?.airtableError != null ? 'Airtable error' : 'Failed to approve');
          onApprovedResult?.(false, msg);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to approve';
        onApprovedResult?.(false, msg);
      } finally {
        setApproving(false);
      }
    });
  }, [asset, identity, token, variant, tactic, requireIdentity, onAssetStatusChange, onApprovedResult]);

  const hasPrev = currentIndex > 0;
  const hasNext = currentIndex < assets.length - 1;

  const goToPrev = useCallback(() => {
    if (currentIndex > 0) onNavigate(currentIndex - 1);
  }, [currentIndex, onNavigate]);

  const goToNext = useCallback(() => {
    if (currentIndex < assets.length - 1) onNavigate(currentIndex + 1);
  }, [currentIndex, assets.length, onNavigate]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Don't navigate when typing in textarea/input
      if (e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement) {
        if (e.key === 'Escape') {
          (e.target as HTMLElement).blur();
        }
        return;
      }

      if (e.key === 'Escape') {
        onClose();
      } else if (e.key === 'ArrowLeft') {
        goToPrev();
      } else if (e.key === 'ArrowRight') {
        goToNext();
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onClose, goToPrev, goToNext]);

  if (!asset) return null;

  // All files (including animated GIFs / animated WebP) go through our file
  // proxy. The streaming proxy serves the correct Content-Type and browsers
  // animate GIFs natively. drive.google.com/uc?export=view (the previous
  // approach) requires public sharing and is rate-limited / deprecated.
  const src = buildReviewFileProxyUrl(asset.fileId, token, { crasRecordId: asset.airtableRecordId });
  const isImage = reviewAssetIsImage(asset.mimeType, asset.name);
  const isVideo = reviewAssetIsVideo(asset.mimeType, asset.name);
  const isAudio = reviewAssetIsAudio(asset.mimeType, asset.name);
  const html5 = parseHtml5PortalFileId(asset.fileId);
  const downloadHref =
    html5DownloadUrl(token, asset.fileId) ??
    `${buildReviewFileProxyUrl(asset.fileId, token, { crasRecordId: asset.airtableRecordId })}&dl=1`;

  // Close when clicking overlay (not content)
  const handleOverlayClick = (e: React.MouseEvent) => {
    if (e.target === overlayRef.current) {
      onClose();
    }
  };

  const formatDate = (dateStr: string) => {
    const date = new Date(dateStr);
    if (Number.isNaN(date.getTime())) return '';
    return new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone: 'UTC',
    }).format(date);
  };

  const overlay = (
    <div
      ref={overlayRef}
      onClick={handleOverlayClick}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9999,
        display: 'flex',
        flexDirection: 'column',
        background: 'rgba(0,0,0,0.92)',
      }}
      aria-label="Asset preview"
    >
      {/* Navigation: Previous (left arrow, decreases index) */}
      {hasPrev && (
        <button
          onClick={goToPrev}
          className="fixed left-4 top-1/2 z-10 -translate-y-1/2 rounded-full bg-gray-800/80 p-3 text-gray-300 transition-colors hover:bg-gray-700 hover:text-white"
          aria-label="Previous asset"
        >
          <svg className="h-6 w-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
          </svg>
        </button>
      )}

      {/* Navigation: Next (right arrow, increases index) */}
      {hasNext && (
        <button
          onClick={goToNext}
          className={`absolute top-1/2 z-10 -translate-y-1/2 rounded-full bg-gray-800/80 p-3 text-gray-300 transition-colors hover:bg-gray-700 hover:text-white ${
            showComments ? 'right-80 sm:right-96' : 'right-4'
          }`}
          aria-label="Next asset"
        >
          <svg className="h-6 w-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
          </svg>
        </button>
      )}

      <div
        className="flex shrink-0 items-center justify-end px-3 py-3"
        style={{ background: 'rgba(0,0,0,0.92)' }}
      >
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
            aria-label="Close preview"
            className="inline-flex items-center gap-1.5 rounded-full bg-amber-500 px-3 py-1.5 text-sm font-semibold text-gray-900 shadow-lg hover:bg-amber-400"
          >
            <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden>
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
            Close
          </button>
        </div>

        <div
          className={`relative min-h-0 min-w-0 w-full ${showComments ? 'pr-80 sm:pr-96' : ''}`}
          style={{
            flex: 1,
            display: 'flex',
            alignItems: 'stretch',
            justifyContent: 'center',
            overflow: 'hidden',
          }}
        >
          {html5 && (
            <MediaStage>
              <div className="relative h-full w-full">
                <Html5AdFrame token={token} fileId={asset.fileId} title={asset.name} interactive />
              </div>
            </MediaStage>
          )}
          {!html5 && isImage && (
            <LightboxImage
              src={src}
              alt={asset.name}
              downloadHref={`${src}&dl=1`}
              fileName={asset.name}
            />
          )}
          {!html5 && isVideo &&
            (() => {
              const ms = (asset.muxStatus ?? '').toLowerCase();
              const pid = asset.muxPlaybackId?.trim();
              if (pid && ms === 'ready') {
                return (
                  <LightboxMuxVideo
                    playbackId={pid}
                    alt={asset.name}
                    muxAspectRatio={asset.muxAspectRatio}
                    variant={reviewTacticPrefersAnimatedMuxPreview(tactic) ? 'display' : 'video'}
                  />
                );
              }
              if (ms === 'preparing') {
                return (
                  <MediaStage>
                    <div className="relative h-full w-full">
                      <MediaLoadingStatus
                        label="Preparing video… refresh in a minute if it is still working."
                        progress={null}
                      />
                    </div>
                  </MediaStage>
                );
              }
              return <LightboxVideoPreview src={src} fileName={asset.name} />;
            })()}
          {!html5 && isAudio && (
            <MediaStage>
              <div className="flex h-full w-full flex-col items-center justify-center gap-6 rounded-lg bg-gray-800 p-8">
                <div className="flex h-24 w-24 items-center justify-center rounded-full bg-gray-700">
                  <svg className="h-12 w-12 text-amber-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 19V6l12-3v13M9 19c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zm12-3c0 1.105-1.343 2-3 2s-3-.895-3-2 1.343-2 3-2 3 .895 3 2zM9 10l12-3" />
                  </svg>
                </div>
                <ReviewAudioPlayer src={src} fileName={asset.name} className="w-80" />
              </div>
            </MediaStage>
          )}
          {!html5 && !isImage && !isVideo && !isAudio && (
            <MediaStage>
              <div className="flex h-full w-full flex-col items-center justify-center gap-4 rounded-lg bg-gray-800 p-4">
                <DriveFileThumbnail
                  fileId={asset.fileId}
                  token={token}
                  crasRecordId={asset.airtableRecordId}
                  alt={asset.name}
                  className="max-h-[70vh] w-full object-contain"
                />
                <a
                  href={`${src}&dl=1`}
                  download
                  className="rounded-md bg-amber-500 px-4 py-2 text-sm font-medium text-gray-900 transition-colors hover:bg-amber-400"
                >
                  Download File
                </a>
              </div>
            </MediaStage>
          )}
        </div>

        {/* Footer: filename, details, counter, Approve, and comment toggle */}
        <div className="flex shrink-0 flex-col items-center gap-2 px-4 py-4">
          <p className="max-w-md truncate text-center text-sm text-gray-300" title={asset.name}>
            {asset.name}
          </p>
          {(asset.approvedAt || asset.approvedByName || asset.approvedByEmail || asset.firstSeenAt || asset.lastSeenAt) && (
            <div className="w-full max-w-md rounded-lg border border-gray-700 bg-gray-800/80 px-4 py-2 text-left text-xs text-gray-400">
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
                {asset.approvedAt && (
                  <>
                    <dt className="text-gray-500">Approved at</dt>
                    <dd>{formatDate(asset.approvedAt)}</dd>
                  </>
                )}
                {(asset.approvedByName || asset.approvedByEmail) && (
                  <>
                    <dt className="text-gray-500">Approved by</dt>
                    <dd>{[asset.approvedByName, asset.approvedByEmail].filter(Boolean).join(' · ') || '—'}</dd>
                  </>
                )}
                {asset.firstSeenAt && (
                  <>
                    <dt className="text-gray-500">First seen at</dt>
                    <dd>{formatDate(asset.firstSeenAt)}</dd>
                  </>
                )}
                {asset.lastSeenAt && (
                  <>
                    <dt className="text-gray-500">Last seen at</dt>
                    <dd>{formatDate(asset.lastSeenAt)}</dd>
                  </>
                )}
              </dl>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-center gap-3">
            <p className="text-xs text-gray-500">
              {currentIndex + 1} of {assets.length}
            </p>
            {asset.clickThroughUrl && (
              <a
                href={asset.clickThroughUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 rounded-md bg-gray-700 px-3 py-1.5 text-xs font-medium text-gray-200 transition-colors hover:bg-gray-600 hover:text-white"
              >
                Click-through
                <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                </svg>
              </a>
            )}
            {asset.assetApprovedClient ? (
              <span className={`${REVIEW_APPROVED_INDICATOR_CLASS} px-3 py-1.5 text-xs`}>
                <svg className="h-3.5 w-3.5 shrink-0" fill="currentColor" viewBox="0 0 20 20" aria-hidden>
                  <path fillRule="evenodd" d="M16.707 5.293a1 1 0 010 1.414l-8 8a1 1 0 01-1.414 0l-4-4a1 1 0 011.414-1.414L8 12.586l7.293-7.293a1 1 0 011.414 0z" clipRule="evenodd" />
                </svg>
                Approved
              </span>
            ) : (
              <button
                type="button"
                onClick={handleApprove}
                disabled={approving}
                className={`${REVIEW_APPROVE_BUTTON_CLASS} px-3 py-1.5 text-xs`}
              >
                {approving ? 'Approving…' : 'Approve'}
              </button>
            )}
            <a
              href={downloadHref}
              download={html5 ? undefined : asset.name}
              className="inline-flex items-center gap-1 rounded-md bg-gray-700 px-3 py-1.5 text-xs font-medium text-gray-200 transition-colors hover:bg-gray-600 hover:text-white"
            >
              <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v2a2 2 0 002 2h12a2 2 0 002-2v-2M7 10l5 5m0 0l5-5m-5 5V4" />
              </svg>
              Download
            </a>
            <button
              onClick={() => setShowComments(!showComments)}
              className={`flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium transition-colors ${
                showComments
                  ? 'bg-amber-500 text-gray-900'
                  : 'bg-gray-800 text-gray-300 hover:bg-gray-700'
              }`}
            >
              <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
              </svg>
              {comments.length > 0 ? `${comments.length} Comment${comments.length !== 1 ? 's' : ''}` : 'Add Comment'}
            </button>
          </div>
        </div>

      {/* Comments Panel */}
      {showComments && (
        <div
          data-lightbox-comments
          className="absolute right-0 top-0 z-20 flex h-full w-80 flex-col border-l border-gray-700 bg-gray-900 sm:w-96"
        >
          {/* Panel header */}
          <div className="flex items-center justify-between border-b border-gray-700 px-4 py-3">
            <h3 className="text-sm font-semibold text-gray-200">Comments</h3>
            <button
              onClick={() => setShowComments(false)}
              className="rounded p-1 text-gray-400 hover:bg-gray-800 hover:text-gray-200"
              aria-label="Close comments"
            >
              <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>

          {/* Comments list */}
          <div className="flex-1 overflow-y-auto p-4">
            {loadingComments ? (
              <p className="text-center text-sm text-gray-500">Loading comments...</p>
            ) : comments.length === 0 ? (
              <p className="text-center text-sm text-gray-500">No comments yet. Be the first to add one!</p>
            ) : (
              <div className="space-y-4">
                {comments.map((comment) => (
                  <div key={comment.id} className="rounded-lg bg-gray-800 p-3">
                    <p className="whitespace-pre-wrap text-sm text-gray-200">{comment.comment}</p>
                    <div className="mt-2 flex items-center gap-2 text-xs text-gray-500">
                      {comment.authorName && (
                        <>
                          <span className="font-medium text-gray-400">{comment.authorName}</span>
                          <span>·</span>
                        </>
                      )}
                      <span>{formatDate(comment.createdAt)}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Add comment form */}
          <div className="border-t border-gray-700 p-4">
            {identity && (
              <p className="mb-2 text-xs text-gray-500">
                Commenting as <span className="text-gray-400">{identity.name}</span>
              </p>
            )}
            <textarea
              value={newComment}
              onChange={(e) => setNewComment(e.target.value)}
              placeholder="Add a comment..."
              rows={3}
              className="w-full resize-none rounded-md border border-gray-700 bg-gray-800 px-3 py-2 text-sm text-gray-200 placeholder-gray-500 focus:border-amber-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
            />
            <button
              onClick={handleSubmitComment}
              disabled={!newComment.trim() || submitting}
              className="mt-2 w-full rounded-md bg-amber-500 px-4 py-2 text-sm font-medium text-gray-900 transition-colors hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitting ? 'Posting...' : 'Post Comment'}
            </button>
          </div>
        </div>
      )}
    </div>
  );

  if (typeof document === 'undefined') return overlay;
  return createPortal(overlay, document.body);
}

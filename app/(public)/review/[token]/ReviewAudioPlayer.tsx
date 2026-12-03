'use client';

import { useEffect, useState } from 'react';

type ReviewAudioPlayerProps = {
  src: string;
  fileName: string;
  className?: string;
};

const AUDIO_LOAD_TIMEOUT_MS = 20_000;

/**
 * Plays the review file proxy directly. The proxy honors Range, so the
 * browser can start an MP3 without downloading the whole file first.
 */
export function ReviewAudioPlayer({ src, fileName, className }: ReviewAudioPlayerProps) {
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading');
  const [progress, setProgress] = useState<number | null>(null);

  useEffect(() => {
    setPhase('loading');
    setProgress(null);
    const timer = window.setTimeout(() => {
      setPhase((current) => (current === 'loading' ? 'error' : current));
    }, AUDIO_LOAD_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [src]);

  const downloadHref = `${src}${src.includes('?') ? '&' : '?'}dl=1`;

  return (
    <div className="relative flex w-full min-w-0 flex-col items-center gap-3">
      {phase === 'loading' ? (
        <div className="flex w-full max-w-xs flex-col items-center gap-3 text-center">
          <div
            className="h-8 w-8 animate-spin rounded-full border-2 border-gray-600 border-t-amber-500"
            aria-hidden
          />
          <p className="text-sm text-gray-200">Loading audio…</p>
          <div
            className="h-1.5 w-full overflow-hidden rounded bg-gray-700"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progress == null ? undefined : Math.round(progress * 100)}
          >
            <div
              className="h-full bg-amber-500 transition-all duration-200"
              style={{ width: progress == null ? '35%' : `${Math.round(progress * 100)}%` }}
            />
          </div>
        </div>
      ) : null}
      {phase === 'error' ? (
        <div className="flex flex-col items-center gap-2 text-center">
          <p className="text-sm text-gray-200">This audio didn’t start. You can still download it.</p>
          <a href={downloadHref} className="text-sm font-medium text-amber-400 hover:text-amber-300">
            Download {fileName}
          </a>
        </div>
      ) : null}
      {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
      <audio
        key={src}
        src={src}
        controls
        preload="metadata"
        className={phase === 'ready' ? className : 'sr-only'}
        onLoadedMetadata={(e) => {
          const el = e.currentTarget;
          if (Number.isFinite(el.duration) && el.duration > 0 && el.buffered.length > 0) {
            setProgress(el.buffered.end(el.buffered.length - 1) / el.duration);
          }
          setPhase('ready');
        }}
        onCanPlay={() => setPhase('ready')}
        onProgress={(e) => {
          const el = e.currentTarget;
          if (!Number.isFinite(el.duration) || el.duration <= 0 || el.buffered.length === 0) return;
          setProgress(el.buffered.end(el.buffered.length - 1) / el.duration);
        }}
        onError={() => setPhase('error')}
      />
    </div>
  );
}

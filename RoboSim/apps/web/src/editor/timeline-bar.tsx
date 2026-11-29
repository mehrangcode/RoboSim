import { Button, cn } from '@robosim/ui';
import { useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useFormat } from '../lab/format.js';

/** A damage or finding moment of the run, drawn on the timeline by shape (never colour only). */
export interface TimelineMarker {
  readonly slice: number;
  readonly kind: 'damage' | 'finding';
}

/**
 * The time-travel scrubber under the toolbar (FR-SIM-17, US-SIM-13, TD §18.9). Standalone and fully
 * controlled: the parent owns the modes. Dragging the slider (or holding an arrow key) only previews
 * through the cheap frame history via `onPreview`; the release commits exactly one exact seek via
 * `onSeek`, so a gesture never produces duplicate commits. The ±step buttons seek directly, as the TD
 * specifies. "Resume from here" stays disabled until the exact state is shown (`mode: 'past'`), because
 * a fork from an approximate frame would not be bit-exact.
 */
export interface TimelineBarProps {
  /** End of the run so far, in slices (1 slice = 1 ms); the slider's maximum. */
  readonly liveSlice: number;
  /** The moment the views currently show. */
  readonly slice: number;
  /**
   * `live`: following the run; `preview`: cheap frame-history view while scrubbing;
   * `seeking`: exact seek being rebuilt in the worker; `past`: exact past state shown.
   */
  readonly mode: 'live' | 'preview' | 'seeking' | 'past';
  /** Keyframe positions (exact restore points), drawn as ticks. */
  readonly keyframes: readonly number[];
  /** Damage and finding events of the run, drawn as shape-coded markers. */
  readonly markers?: readonly TimelineMarker[] | undefined;
  /** Seek/rebuild progress; null or absent when idle or unknown. */
  readonly progress?: { readonly done: number; readonly total: number } | null | undefined;
  /** Estimated seconds of a slow replay seek, while the exact state is rebuilt. */
  readonly slowEstimateSeconds?: number | undefined;
  /** Cheap view update while scrubbing (frame history, instant). */
  readonly onPreview: (slice: number) => void;
  /** Commit an exact seek in the worker (release, key release, step buttons). */
  readonly onSeek: (slice: number) => void;
  /** Back to the end of the original (live) run. */
  readonly onGoLive: () => void;
  /** Resume from the viewed slice: make it the live run. Enabled only in `past` mode. */
  readonly onFork: () => void;
  /** Cancel an in-progress seek; falls back to `onGoLive` when absent. */
  readonly onCancel?: (() => void) | undefined;
}

/** Keyboard steps (TD §18.9): arrows 10 ms, with Shift 1 s; Up/Down 1 slice; Page keys 100 ms; Home/End the ends. */
const STEP_SLICES = 10;
const BIG_STEP_SLICES = 1000;
const PAGE_STEP_SLICES = 100;
const STEP_KEYS = new Set([
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'PageUp',
  'PageDown',
  'Home',
  'End',
]);

/** Compact step button; the full action is the accessible name, the visible text stays narrow and localized. */
function StepButton({ label, text, onStep }: { label: string; text: string; onStep: () => void }) {
  return (
    <Button
      size="sm"
      variant="ghost"
      aria-label={label}
      title={label}
      onClick={onStep}
      className="px-1.5 font-mono text-xs"
    >
      <span aria-hidden>{text}</span>
    </Button>
  );
}

export function TimelineBar({
  liveSlice,
  slice,
  mode,
  keyframes,
  markers,
  progress,
  slowEstimateSeconds,
  onPreview,
  onSeek,
  onGoLive,
  onFork,
  onCancel,
}: TimelineBarProps) {
  const { t } = useTranslation();
  const fmt = useFormat();
  /**
   * Active scrub gesture (pointer drag or held keys): its start and current position. The ref is the
   * synchronous truth inside handlers (key repeats arrive faster than re-renders); the state mirror
   * drives the slider and the status text, because a ref must not be read during render.
   */
  const scrub = useRef<{ start: number; pos: number } | null>(null);
  const [scrubbing, setScrubbing] = useState<{ pos: number } | null>(null);

  const max = Math.max(0, liveSlice);
  const clamp = (v: number) => Math.max(0, Math.min(max, Math.round(v)));
  const position = scrubbing?.pos ?? slice;

  const time = (s: number) => t('editor:timeline.seconds', { value: fmt(s / 1000, 3) });

  const beginScrub = () => {
    if (!scrub.current) {
      scrub.current = { start: slice, pos: slice };
      setScrubbing({ pos: slice });
    }
  };

  const previewTo = (target: number) => {
    const s = scrub.current;
    if (!s) return;
    const next = clamp(target);
    if (next === s.pos) return;
    s.pos = next;
    setScrubbing({ pos: next });
    onPreview(next);
  };

  /**
   * The one commit of a gesture: exactly one exact seek, and never for an unchanged position.
   * Called on pointer/key release, and also on blur or pointer cancel so a lost gesture never
   * leaves a preview without its exact state.
   */
  const commitScrub = () => {
    const s = scrub.current;
    if (!s) return;
    scrub.current = null;
    setScrubbing(null);
    if (s.pos !== s.start) onSeek(s.pos);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (!STEP_KEYS.has(e.key)) return;
    e.preventDefault();
    beginScrub();
    const pos = scrub.current?.pos ?? slice;
    const step = e.shiftKey ? BIG_STEP_SLICES : STEP_SLICES;
    if (e.key === 'Home') previewTo(0);
    else if (e.key === 'End') previewTo(max);
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') previewTo(pos + (e.key === 'ArrowUp' ? 1 : -1));
    else if (e.key === 'PageUp' || e.key === 'PageDown')
      previewTo(pos + (e.key === 'PageUp' ? PAGE_STEP_SLICES : -PAGE_STEP_SLICES));
    else if (e.key === 'ArrowRight') previewTo(pos + step);
    else previewTo(pos - step);
  };

  const onKeyUp = (e: KeyboardEvent<HTMLInputElement>) => {
    if (STEP_KEYS.has(e.key)) commitScrub();
  };

  /** A pointer released outside the slider fires no pointerup here; the next interaction commits it. */
  const onBlur = () => commitScrub();

  /** Step buttons go straight to the exact seek (TD: "with step buttons … the main thread sends seek"). */
  const seekBy = (delta: number) => {
    const next = clamp(slice + delta);
    if (next !== slice) onSeek(next);
  };

  const timeText = time(position);
  const percent = progress ? Math.round((100 * progress.done) / (progress.total || 1)) : null;
  const estimateDigits = slowEstimateSeconds !== undefined && Number.isInteger(slowEstimateSeconds) ? 0 : 1;
  const status =
    mode === 'live'
      ? t('editor:timeline.status.live')
      : mode === 'preview'
        ? t('editor:timeline.status.preview', { time: timeText })
        : mode === 'seeking'
          ? percent !== null
            ? t('editor:timeline.seekingProgress', { time: timeText, percent: fmt(percent) })
            : t('editor:timeline.status.seeking', { time: timeText })
          : t('editor:timeline.status.past', { time: timeText });

  const pct = (s: number) => `${(clamp(s) / (max || 1)) * 100}%`;

  const markerLabel = (m: TimelineMarker) =>
    m.kind === 'damage'
      ? t('editor:timeline.markerDamage', { time: time(m.slice) })
      : t('editor:timeline.markerFinding', { time: time(m.slice) });

  return (
    <div
      className="flex flex-wrap items-center gap-2 border-b border-line bg-surface-raised px-3 py-1 text-sm"
      data-testid="timeline-bar"
    >
      <div className="flex items-center gap-0.5" dir="ltr">
        <StepButton
          label={t('editor:timeline.stepBack1000')}
          text={t('editor:timeline.shortBack1000')}
          onStep={() => seekBy(-BIG_STEP_SLICES)}
        />
        <StepButton
          label={t('editor:timeline.stepBack10')}
          text={t('editor:timeline.shortBack10')}
          onStep={() => seekBy(-STEP_SLICES)}
        />
        <StepButton
          label={t('editor:timeline.stepBack1')}
          text={t('editor:timeline.shortBack1')}
          onStep={() => seekBy(-1)}
        />
      </div>
      {/* The time axis stays left-to-right in both languages; only the slider and its track are LTR. */}
      <div dir="ltr" className="relative min-w-32 flex-1">
        <input
          type="range"
          min={0}
          max={max}
          step={1}
          value={clamp(position)}
          aria-label={t('editor:timeline.label')}
          aria-valuetext={timeText}
          onKeyDown={onKeyDown}
          onKeyUp={onKeyUp}
          onBlur={onBlur}
          onPointerDown={beginScrub}
          onPointerUp={commitScrub}
          onPointerCancel={commitScrub}
          onChange={(e) => {
            // Only an active gesture previews: keyboard default actions are prevented, so a native
            // change means a pointer drag. Trailing events after the release must not reopen one.
            if (scrub.current) previewTo(Number(e.target.value));
          }}
          className="w-full"
        />
        <div className="pointer-events-none relative h-3">
          {keyframes.map((k) => (
            <span
              key={k}
              data-keyframe={k}
              aria-hidden="true"
              className="absolute top-0 h-1.5 w-px bg-ink-muted/50"
              style={{ left: pct(k) }}
            />
          ))}
          {markers?.map((m) => (
            <svg
              key={`${m.kind}:${m.slice}`}
              role="img"
              aria-label={markerLabel(m)}
              data-marker-kind={m.kind}
              viewBox="0 0 10 10"
              className={cn(
                'absolute top-0 h-2.5 w-2.5 -translate-x-1/2',
                m.kind === 'damage' ? 'text-danger' : 'text-amber-700 dark:text-amber-400',
              )}
              style={{ left: pct(m.slice) }}
            >
              {m.kind === 'damage' ? (
                <rect x="1.5" y="1.5" width="7" height="7" fill="currentColor" />
              ) : (
                <polygon points="5,1 9,9 1,9" fill="currentColor" />
              )}
            </svg>
          ))}
        </div>
      </div>
      <div className="flex items-center gap-0.5" dir="ltr">
        <StepButton
          label={t('editor:timeline.stepForward1')}
          text={t('editor:timeline.shortForward1')}
          onStep={() => seekBy(1)}
        />
        <StepButton
          label={t('editor:timeline.stepForward10')}
          text={t('editor:timeline.shortForward10')}
          onStep={() => seekBy(STEP_SLICES)}
        />
        <StepButton
          label={t('editor:timeline.stepForward1000')}
          text={t('editor:timeline.shortForward1000')}
          onStep={() => seekBy(BIG_STEP_SLICES)}
        />
      </div>
      <span role="status" aria-live="polite" className="text-ink-muted">
        {status}
        {mode === 'seeking' && slowEstimateSeconds !== undefined && (
          <>
            {' · '}
            {t('editor:timeline.slow', {
              estimate: t('editor:timeline.seconds', { value: fmt(slowEstimateSeconds, estimateDigits) }),
            })}
          </>
        )}
      </span>
      {mode === 'seeking' && (
        <>
          {progress && (
            <progress
              className="h-2 w-24"
              max={progress.total || 1}
              value={progress.done}
              aria-label={t('editor:timeline.progressLabel', { percent: fmt(percent ?? 0) })}
            />
          )}
          <Button size="sm" variant="ghost" onClick={onCancel ?? onGoLive}>
            {t('editor:timeline.cancel')}
          </Button>
        </>
      )}
      {mode !== 'live' && mode !== 'seeking' && (
        <Button size="sm" variant="secondary" onClick={onGoLive}>
          {t('editor:timeline.backToLive')}
        </Button>
      )}
      <Button size="sm" onClick={onFork} disabled={mode !== 'past'}>
        {t('editor:timeline.fork')}
      </Button>
    </div>
  );
}

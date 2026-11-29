import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { I18nextProvider } from 'react-i18next';
import { describe, expect, it, vi } from 'vitest';
import { initI18n } from '../lib/i18n.js';
import { TimelineBar, type TimelineBarProps } from './timeline-bar.js';

const BASE: Omit<TimelineBarProps, 'onPreview' | 'onSeek' | 'onGoLive' | 'onFork'> = {
  liveSlice: 12_000,
  slice: 12_000,
  mode: 'live',
  keyframes: [1000, 5000, 9000],
};

function makeHandlers() {
  return {
    onPreview: vi.fn<(slice: number) => void>(),
    onSeek: vi.fn<(slice: number) => void>(),
    onGoLive: vi.fn(),
    onFork: vi.fn(),
    onCancel: vi.fn(),
  };
}

/** Static harness: the parent never echoes, so every handler input is observable. `onCancel` is passed only when the props include it. */
async function show(lng: 'en' | 'fa', props: Partial<TimelineBarProps> = {}) {
  const i18n = await initI18n(lng);
  const handlers = makeHandlers();
  render(
    <I18nextProvider i18n={i18n}>
      <TimelineBar
        {...BASE}
        onPreview={handlers.onPreview}
        onSeek={handlers.onSeek}
        onGoLive={handlers.onGoLive}
        onFork={handlers.onFork}
        {...props}
        onCancel={props.onCancel === undefined ? undefined : handlers.onCancel}
      />
    </I18nextProvider>,
  );
  return { ...handlers, user: userEvent.setup() };
}

/** Echoing harness: `onPreview`/`onSeek` update the slice like the editor does. */
async function echoing(lng: 'en' | 'fa', props: Partial<TimelineBarProps> = {}) {
  const i18n = await initI18n(lng);
  const handlers = makeHandlers();
  function Harness() {
    const [slice, setSlice] = useState(props.slice ?? BASE.slice);
    return (
      <TimelineBar
        {...BASE}
        {...props}
        slice={slice}
        onPreview={(s) => {
          handlers.onPreview(s);
          setSlice(s);
        }}
        onSeek={(s) => {
          handlers.onSeek(s);
          setSlice(s);
        }}
        onGoLive={handlers.onGoLive}
        onFork={handlers.onFork}
        onCancel={props.onCancel === undefined ? undefined : handlers.onCancel}
      />
    );
  }
  render(
    <I18nextProvider i18n={i18n}>
      <Harness />
    </I18nextProvider>,
  );
  return { ...handlers, user: userEvent.setup() };
}

const slider = () => screen.getByRole('slider', { name: 'Run timeline' });

describe('TimelineBar keyboard (FR-SIM-17, US-SIM-13 AC4)', () => {
  it('Left/Right step 10 ms, Shift steps 1 s, Home/End jump to the ends', async () => {
    const { onPreview } = await show('en', { mode: 'past', slice: 5000 });
    const input = slider();
    input.focus();
    fireEvent.keyDown(input, { key: 'ArrowRight' });
    expect(onPreview).toHaveBeenLastCalledWith(5010);
    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    expect(onPreview).toHaveBeenLastCalledWith(5000);
    fireEvent.keyDown(input, { key: 'ArrowRight', shiftKey: true });
    expect(onPreview).toHaveBeenLastCalledWith(6000);
    fireEvent.keyDown(input, { key: 'ArrowLeft', shiftKey: true });
    expect(onPreview).toHaveBeenLastCalledWith(5000);
    fireEvent.keyDown(input, { key: 'Home' });
    expect(onPreview).toHaveBeenLastCalledWith(0);
    fireEvent.keyDown(input, { key: 'End' });
    expect(onPreview).toHaveBeenLastCalledWith(12_000);
  });

  it('a held key previews every step but commits exactly one seek on release', async () => {
    const { onPreview, onSeek } = await show('en', { mode: 'past', slice: 5000 });
    const input = slider();
    input.focus();
    fireEvent.keyDown(input, { key: 'ArrowRight' });
    fireEvent.keyDown(input, { key: 'ArrowRight' });
    fireEvent.keyDown(input, { key: 'ArrowRight' });
    expect(onPreview).toHaveBeenCalledTimes(3);
    expect(onSeek).not.toHaveBeenCalled();
    fireEvent.keyUp(input, { key: 'ArrowRight' });
    expect(onSeek).toHaveBeenCalledTimes(1);
    expect(onSeek).toHaveBeenCalledWith(5030);
    // The release is the only commit: no duplicate seek for the same target.
    fireEvent.keyUp(input, { key: 'ArrowRight' });
    expect(onSeek).toHaveBeenCalledTimes(1);
  });

  it('steps accumulate across key repeats even before the parent echoes', async () => {
    // Static props: slice never echoes back. The scrub position must still accumulate.
    const { onPreview } = await show('en', { mode: 'past', slice: 5000 });
    const input = slider();
    input.focus();
    fireEvent.keyDown(input, { key: 'ArrowLeft', shiftKey: true });
    fireEvent.keyDown(input, { key: 'ArrowLeft', shiftKey: true });
    expect(onPreview).toHaveBeenNthCalledWith(1, 4000);
    expect(onPreview).toHaveBeenNthCalledWith(2, 3000);
  });

  it('clamps the steps to the ends of the run and never commits a repeat', async () => {
    const { onPreview, onSeek } = await echoing('en', { mode: 'past', slice: 5 });
    const input = slider();
    input.focus();
    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    expect(onPreview).toHaveBeenLastCalledWith(0);
    fireEvent.keyUp(input, { key: 'ArrowLeft' });
    expect(onSeek).toHaveBeenCalledWith(0);
    onSeek.mockClear();
    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    fireEvent.keyUp(input, { key: 'ArrowLeft' });
    expect(onSeek).not.toHaveBeenCalled(); // already at the start: nothing to commit
  });
});

describe('TimelineBar pointer scrubbing (FR-SIM-17)', () => {
  it('dragging previews and the release commits exactly one seek', async () => {
    const { onPreview, onSeek } = await show('en', { mode: 'live' });
    const input = slider();
    fireEvent.pointerDown(input, { clientX: 100 });
    fireEvent.change(input, { target: { value: '4200' } });
    expect(onPreview).toHaveBeenCalledWith(4200);
    expect(onSeek).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '4300' } });
    expect(onPreview).toHaveBeenLastCalledWith(4300);
    fireEvent.pointerUp(input);
    expect(onSeek).toHaveBeenCalledTimes(1);
    expect(onSeek).toHaveBeenCalledWith(4300);
  });

  it('no commit without an active scrub', async () => {
    const { onSeek } = await show('en', { mode: 'live' });
    fireEvent.pointerUp(slider());
    expect(onSeek).not.toHaveBeenCalled();
  });

  it('a trailing native change after the release does not start or duplicate a commit', async () => {
    const { onPreview, onSeek } = await show('en', { mode: 'live' });
    const input = slider();
    fireEvent.pointerDown(input);
    fireEvent.change(input, { target: { value: '4200' } });
    fireEvent.pointerUp(input);
    expect(onSeek).toHaveBeenCalledTimes(1);
    fireEvent.change(input, { target: { value: '4300' } });
    expect(onPreview).toHaveBeenCalledTimes(1);
    expect(onPreview).toHaveBeenLastCalledWith(4200);
    fireEvent.blur(input);
    expect(onSeek).toHaveBeenCalledTimes(1);
  });

  it('losing the gesture (blur or pointer cancel) still commits the previewed position once', async () => {
    const { onSeek, onPreview } = await show('en', { mode: 'live' });
    const input = slider();
    fireEvent.pointerDown(input);
    fireEvent.change(input, { target: { value: '4300' } });
    expect(onPreview).toHaveBeenLastCalledWith(4300);
    fireEvent.blur(input);
    expect(onSeek).toHaveBeenCalledTimes(1);
    expect(onSeek).toHaveBeenCalledWith(4300);
    fireEvent.pointerCancel(input);
    expect(onSeek).toHaveBeenCalledTimes(1);
  });

  it('a dragged preview shows the previewed time in the status even when the parent does not echo', async () => {
    await show('en', { mode: 'live' });
    const input = slider();
    fireEvent.pointerDown(input);
    fireEvent.change(input, { target: { value: '4300' } });
    expect(input).toHaveValue('4300');
    expect(input).toHaveAttribute('aria-valuetext', '4.300 s');
  });
});

describe('TimelineBar step buttons and actions (FR-SIM-17)', () => {
  it('±1 slice / ±10 ms / ±1 s buttons seek directly', async () => {
    const { user, onSeek, onPreview } = await show('en', { mode: 'past', slice: 5000 });
    await user.click(screen.getByRole('button', { name: 'Forward 1 slice' }));
    expect(onSeek).toHaveBeenLastCalledWith(5001);
    await user.click(screen.getByRole('button', { name: 'Back 1 slice' }));
    expect(onSeek).toHaveBeenLastCalledWith(4999);
    await user.click(screen.getByRole('button', { name: 'Forward 10 ms' }));
    expect(onSeek).toHaveBeenLastCalledWith(5010);
    await user.click(screen.getByRole('button', { name: 'Back 10 ms' }));
    expect(onSeek).toHaveBeenLastCalledWith(4990);
    await user.click(screen.getByRole('button', { name: 'Forward 1 s' }));
    expect(onSeek).toHaveBeenLastCalledWith(6000);
    await user.click(screen.getByRole('button', { name: 'Back 1 s' }));
    expect(onSeek).toHaveBeenLastCalledWith(4000);
    expect(onPreview).not.toHaveBeenCalled();
  });

  it('step buttons clamp at the ends of the run', async () => {
    const { user, onSeek } = await echoing('en', { mode: 'past', slice: 11_999 });
    await user.click(screen.getByRole('button', { name: 'Forward 10 ms' }));
    expect(onSeek).toHaveBeenLastCalledWith(12_000);
    onSeek.mockClear();
    await user.click(screen.getByRole('button', { name: 'Forward 10 ms' }));
    expect(onSeek).not.toHaveBeenCalled();
  });

  it('Back to live returns to the end of the run', async () => {
    const { user, onGoLive } = await show('en', { mode: 'past', slice: 4200 });
    await user.click(screen.getByRole('button', { name: 'Back to live' }));
    expect(onGoLive).toHaveBeenCalled();
  });

  it.each(['live', 'preview', 'seeking'] as const)(
    'no fork until the state is exact: disabled in %s mode',
    async (mode) => {
      const { user, onFork } = await show('en', { mode, slice: 4200 });
      const fork = screen.getByRole('button', { name: 'Resume from here' });
      expect(fork).toBeDisabled();
      await user.click(fork);
      expect(onFork).not.toHaveBeenCalled();
    },
  );

  it('Resume from here forks once the exact past state is shown', async () => {
    const { user, onFork } = await show('en', { mode: 'past', slice: 4200 });
    await user.click(screen.getByRole('button', { name: 'Resume from here' }));
    expect(onFork).toHaveBeenCalledTimes(1);
  });
});

describe('TimelineBar status (FR-SIM-17, TD §18.9)', () => {
  it('live: the status says the run is live, announced politely', async () => {
    await show('en', { mode: 'live' });
    const status = screen.getByRole('status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveTextContent('Live');
    // No way back and nothing to fork while live.
    expect(screen.queryByRole('button', { name: 'Back to live' })).toBeNull();
  });

  it('preview: "Previewing 4.300 s" while the drag is uncommitted, Back to live offered', async () => {
    await show('en', { mode: 'preview', slice: 4300 });
    expect(screen.getByRole('status')).toHaveTextContent('Previewing 4.300 s');
    expect(screen.getByRole('button', { name: 'Back to live' })).toBeInTheDocument();
  });

  it('past: "Viewing the past (t = 4.200 s)" with the time label in digits', async () => {
    await show('en', { mode: 'past', slice: 4200 });
    expect(screen.getByRole('status')).toHaveTextContent('Viewing the past (t = 4.200 s)');
  });

  it('seeking: progress with a percent and a Cancel that uses onCancel', async () => {
    const { user, onCancel, onGoLive } = await show('en', {
      mode: 'seeking',
      slice: 4200,
      progress: { done: 250, total: 1000 },
      onCancel: () => undefined,
    });
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('25%');
    expect(screen.getByRole('progressbar')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalled();
    expect(onGoLive).not.toHaveBeenCalled();
  });

  it('Cancel falls back to onGoLive when onCancel is not given', async () => {
    const { user, onGoLive, onCancel } = await show('en', { mode: 'seeking', slice: 4200 });
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).not.toHaveBeenCalled();
    expect(onGoLive).toHaveBeenCalled();
  });

  it('shows the slow-seek estimate while rebuilding from the start', async () => {
    await show('en', { mode: 'seeking', slice: 4200, slowEstimateSeconds: 6 });
    expect(screen.getByRole('status')).toHaveTextContent(/Slow seek: about 6 s/);
  });

  it('the slider carries the time as its value text', async () => {
    await show('en', { mode: 'past', slice: 4200 });
    expect(slider()).toHaveAttribute('aria-valuetext', '4.200 s');
    expect(slider()).toHaveAttribute('max', '12000');
    expect(slider()).toHaveValue('4200');
  });
});

describe('TimelineBar markers and ticks (FR-SIM-17, US-SIM-12 AC4)', () => {
  it('damage and finding markers are labelled and differ by shape, not colour only', async () => {
    await show('en', {
      mode: 'past',
      slice: 6000,
      markers: [
        { slice: 4200, kind: 'damage' },
        { slice: 5000, kind: 'finding' },
      ],
    });
    const damage = screen.getByRole('img', { name: 'Damage at 4.200 s' });
    const finding = screen.getByRole('img', { name: 'Finding at 5.000 s' });
    expect(damage).toBeInTheDocument();
    expect(finding).toBeInTheDocument();
    expect(damage.querySelector('rect')).not.toBeNull();
    expect(finding.querySelector('polygon')).not.toBeNull();
  });

  it('keyframe ticks are drawn at their slices and hidden from screen readers', async () => {
    const { container } = render(
      <I18nextProvider i18n={await initI18n('en')}>
        <TimelineBar {...BASE} onPreview={vi.fn()} onSeek={vi.fn()} onGoLive={vi.fn()} onFork={vi.fn()} />
      </I18nextProvider>,
    );
    const ticks = container.querySelectorAll('[data-keyframe]');
    expect([...ticks].map((el) => el.getAttribute('data-keyframe'))).toEqual(['1000', '5000', '9000']);
    expect(ticks[0]).toHaveAttribute('aria-hidden', 'true');
  });
});

describe('TimelineBar in FA (FR-I18N-01, US-SIM-13)', () => {
  it('Persian digits, localized labels, and the time axis stays LTR', async () => {
    await show('fa', { mode: 'past', slice: 4200 });
    expect(screen.getByRole('status').textContent).toContain('۴٫۲۰۰ ثانیه');
    expect(screen.getByRole('button', { name: 'ادامه از همین‌جا' })).toBeEnabled();
    const input = screen.getByRole('slider', { name: 'خط زمان اجرا' });
    expect(input).toHaveAttribute('aria-valuetext', '۴٫۲۰۰ ثانیه');
    // Chronology is left-to-right in both languages (time axis), even on an RTL page.
    expect(input.closest('[dir="ltr"]')).not.toBeNull();
  });
});

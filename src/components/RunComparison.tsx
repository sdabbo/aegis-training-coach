import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { RunAnalysis, RunAnalysisResponse, RunRecording, StravaActivity } from '../types';
import { Badge, Spinner, cx } from './ui';

const VERDICTS: Record<RunAnalysis['verdict'], { label: string; tone: 'success' | 'warning' | 'neutral' } | null> = {
  on_target: { label: 'On target', tone: 'success' },
  harder: { label: 'Harder than planned', tone: 'warning' },
  easier: { label: 'Easier than planned', tone: 'neutral' },
  mixed: { label: 'Partly off plan', tone: 'warning' },
  unplanned: null,
};

const W = 1000;
const H = 140;

function clock(seconds: number): string {
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

const paceOf = (speed: number) => (speed > 0.5 ? clock(1000 / speed) : '–');

function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * p)))] ?? 0;
}

// Pace (faster is higher) and heart rate over moving time, with the hard parts of the session shaded
const RecordingChart: React.FC<{ recording: RunRecording; blocks?: RunAnalysis['blocks'] }> = ({ recording, blocks }) => {
  const [hover, setHover] = useState<number | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const { t, d, hr } = recording;
  const tMax = t[t.length - 1] || 1;

  // Rolling median, then mean, over 30 seconds: removes GPS spikes without blurring the reps
  const speed = useMemo(() => {
    const around = (values: number[], i: number) => values.slice(Math.max(0, i - 1), i + 2);
    const median = recording.v.map((_, i) => around(recording.v, i).sort((a, b) => a - b)[Math.floor(around(recording.v, i).length / 2)]);
    return median.map((_, i) => {
      const window = around(median, i);
      return window.reduce((a, b) => a + b, 0) / window.length;
    });
  }, [recording.v]);
  const vLow = Math.max(1.5, percentile(speed, 0.02)) * 0.95;
  const vHigh = percentile(speed, 0.99) * 1.03;
  const hrValues = hr?.filter(x => x > 0) ?? [];
  const hrLow = hrValues.length ? Math.min(...hrValues) - 5 : 0;
  const hrHigh = hrValues.length ? Math.max(...hrValues) + 5 : 1;

  const x = (sec: number) => (sec / tMax) * W;
  const ySpeed = (v: number) => H - ((Math.min(Math.max(v, vLow), vHigh) - vLow) / (vHigh - vLow || 1)) * H;
  const yHr = (b: number) => H - ((b - hrLow) / (hrHigh - hrLow || 1)) * H;
  const line = (values: number[], y: (v: number) => number) =>
    values.map((v, i) => (v > 0 ? `${i === 0 || !(values[i - 1] > 0) ? 'M' : 'L'}${x(t[i]).toFixed(1)},${y(v).toFixed(1)}` : '')).join('');

  const onPointer = (e: React.PointerEvent) => {
    const rect = ref.current?.getBoundingClientRect();
    if (!rect) return;
    const sec = ((e.clientX - rect.left) / rect.width) * tMax;
    let i = t.findIndex(v => v >= sec);
    if (i < 0) i = t.length - 1;
    setHover(i);
  };

  return (
    <div>
      <div
        ref={ref}
        className="relative h-36 touch-none"
        onPointerMove={onPointer}
        onPointerDown={onPointer}
        onPointerLeave={() => setHover(null)}
        role="img"
        aria-label="Pace and heart rate over the run"
      >
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="absolute inset-0 w-full h-full overflow-visible">
          {blocks?.map(b => (
            <rect key={b.start} x={x(b.start)} y={0} width={Math.max(2, x(b.end) - x(b.start))} height={H} className="fill-accent/12" />
          ))}
          {hr && <path d={line(hr, yHr)} fill="none" className="stroke-danger/70" strokeWidth={1.25} vectorEffect="non-scaling-stroke" />}
          <path d={line(speed, ySpeed)} fill="none" className="stroke-accent" strokeWidth={2} vectorEffect="non-scaling-stroke" />
          {hover !== null && (
            <line x1={x(t[hover])} x2={x(t[hover])} y1={0} y2={H} className="stroke-ink-2" strokeWidth={1} vectorEffect="non-scaling-stroke" />
          )}
        </svg>
        {hover !== null && (
          <div
            className={cx(
              'pointer-events-none absolute top-0 z-10 rounded-lg border border-line bg-surface px-3 py-2 text-xs shadow-md tabular-nums whitespace-nowrap',
              t[hover] > tMax / 2 ? '-translate-x-full -ml-2' : 'ml-2'
            )}
            style={{ left: `${(t[hover] / tMax) * 100}%` }}
          >
            <div className="font-medium text-ink">
              {clock(t[hover])} · {(d[hover] / 1000).toFixed(2)} km
            </div>
            <div className="text-ink-2">
              {paceOf(speed[hover])} /km{hr && hr[hover] > 0 ? ` · ${hr[hover]} bpm` : ''}
            </div>
          </div>
        )}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-3">
        <span className="flex items-center gap-1.5">
          <span className="w-4 h-0.5 rounded bg-accent" aria-hidden="true" /> Pace
        </span>
        {hr && (
          <span className="flex items-center gap-1.5">
            <span className="w-4 h-px bg-danger" aria-hidden="true" /> Heart rate
          </span>
        )}
        {blocks && blocks.length > 0 && (
          <span className="flex items-center gap-1.5">
            <span className="w-3 h-3 rounded-sm bg-accent/15" aria-hidden="true" /> Hard parts
          </span>
        )}
        <span className="ml-auto tabular-nums">{clock(tMax)} moving</span>
      </div>
    </div>
  );
};

const offTargetLabel = (sec: number) => (sec === 0 ? 'On target' : sec < 0 ? `${-sec} s faster` : `${sec} s slower`);

const BlocksTable: React.FC<{ blocks: NonNullable<RunAnalysis['blocks']> }> = ({ blocks }) => {
  // Hill reps have no target pace; their climb shows instead
  const hills = blocks.some(b => b.climbM !== undefined);
  return (
    <div className="overflow-x-auto -mx-1">
      <table className="w-full text-[13px] tabular-nums">
        <thead>
          <tr className="text-left text-xs text-ink-3">
            <th className="font-normal px-1 py-1.5">Part</th>
            <th className="font-normal px-1 py-1.5">Distance</th>
            <th className="font-normal px-1 py-1.5">Pace</th>
            <th className="font-normal px-1 py-1.5">{hills ? 'Climb' : 'Target'}</th>
            <th className="font-normal px-1 py-1.5 text-right">HR</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {blocks.map(b => (
            <tr key={b.start}>
              <td className="px-1 py-1.5 text-ink whitespace-nowrap">{b.label}</td>
              <td className="px-1 py-1.5 text-ink-2 whitespace-nowrap">
                {b.distanceKm.toFixed(2)} km<span className="hidden sm:inline"> · {clock(b.seconds)}</span>
              </td>
              <td className="px-1 py-1.5 whitespace-nowrap">
                <span className="text-ink font-medium">{b.pace}</span>{' '}
                {b.targetPace && (
                  <span className={cx('text-xs', b.offTargetSec < 0 ? 'text-warning' : b.offTargetSec > 0 ? 'text-ink-3' : 'text-success')}>
                    {offTargetLabel(b.offTargetSec)}
                  </span>
                )}
              </td>
              <td className="px-1 py-1.5 text-ink-2 whitespace-nowrap">
                {hills ? (b.climbM !== undefined ? `+${b.climbM} m` : '–') : b.targetPace ?? '–'}
              </td>
              <td className="px-1 py-1.5 text-ink-2 text-right">{b.hr ?? '–'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};

const Splits: React.FC<{ splits: RunAnalysis['splits'] }> = ({ splits }) => {
  const [open, setOpen] = useState(false);
  if (splits.length < 2) return null;
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        aria-expanded={open}
        className="flex items-center gap-1 text-[13px] text-ink-2 hover:text-ink"
      >
        Splits per km
        <ChevronDown className={cx('w-3.5 h-3.5 transition-transform', open && 'rotate-180')} aria-hidden="true" />
      </button>
      {open && (
        <div className="mt-2 grid grid-cols-[auto_1fr_auto] gap-x-4 gap-y-1 text-[13px] tabular-nums">
          {splits.map(s => (
            <React.Fragment key={s.km}>
              <span className="text-ink-3">{s.distanceKm < 0.95 ? `${s.distanceKm.toFixed(2)} km` : `km ${s.km}`}</span>
              <span className="text-ink">{s.pace} /km</span>
              <span className="text-ink-2 text-right">{s.hr ? `${s.hr} bpm` : ''}</span>
            </React.Fragment>
          ))}
        </div>
      )}
    </div>
  );
};

// The watch's laps (pressed by hand, or the structured workout's steps); the server leaves out laps per km
const Laps: React.FC<{ laps: NonNullable<RunAnalysis['laps']> }> = ({ laps }) => {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        aria-expanded={open}
        className="flex items-center gap-1 text-[13px] text-ink-2 hover:text-ink"
      >
        Splits per lap
        <ChevronDown className={cx('w-3.5 h-3.5 transition-transform', open && 'rotate-180')} aria-hidden="true" />
      </button>
      {open && (
        <table className="mt-2 w-full text-[13px] tabular-nums">
          <thead>
            <tr className="text-left text-xs text-ink-3">
              <th className="font-normal pr-3 py-1">Lap</th>
              <th className="font-normal pr-3 py-1">Distance</th>
              <th className="font-normal pr-3 py-1">Time</th>
              <th className="font-normal pr-3 py-1">Pace</th>
              <th className="font-normal py-1 text-right">HR</th>
            </tr>
          </thead>
          <tbody>
            {laps.map(l => (
              <tr key={l.lap}>
                <td className="pr-3 py-0.5 text-ink-3">{l.lap}</td>
                <td className="pr-3 py-0.5 text-ink-2 whitespace-nowrap">{l.distanceKm < 1 ? `${Math.round(l.distanceKm * 1000)} m` : `${l.distanceKm.toFixed(2)} km`}</td>
                <td className="pr-3 py-0.5 text-ink-2">{clock(l.seconds)}</td>
                <td className="pr-3 py-0.5 text-ink whitespace-nowrap">{l.pace} /km</td>
                <td className="py-0.5 text-ink-2 text-right whitespace-nowrap">{l.hr ? `${l.hr} bpm` : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
};

// How a run went against its planned workout, from its recording (loaded from Strava the first time)
export const RunComparison: React.FC<{
  activity: StravaActivity;
  apiFetch: (url: string, init?: RequestInit) => Promise<Response>;
}> = ({ activity, apiFetch }) => {
  const [data, setData] = useState<RunAnalysisResponse | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setData(null);
    setFailed(false);
    apiFetch(`/api/activities/${activity.id}/analysis`)
      .then(res => (res.ok ? res.json() : Promise.reject()))
      .then(json => !cancelled && setData(json))
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
    };
    // Reload when the activity is matched to a different workout
  }, [apiFetch, activity.id, activity.matchedWorkoutId]);

  if (failed) {
    return <p className="text-[13px] text-ink-3 border-t border-line pt-4">The recording could not be loaded from Strava.</p>;
  }
  if (!data) {
    return (
      <div className="flex items-center gap-2 text-[13px] text-ink-2 border-t border-line pt-4" role="status">
        <Spinner className="w-3.5 h-3.5" />
        Loading the recording…
      </div>
    );
  }
  if (data.status === 'unavailable') return <p className="text-[13px] text-ink-3 border-t border-line pt-4">{data.message}</p>;
  if (data.status !== 'ready') return null;

  const { analysis, recording } = data;
  // "2 of 3 reps on target" is close to plan rather than on target
  const verdict =
    analysis.verdict === 'on_target' && analysis.blocks?.some(b => b.offTargetSec !== 0)
      ? { label: 'Close to plan', tone: 'success' as const }
      : VERDICTS[analysis.verdict];
  return (
    <section className="border-t border-line pt-4 space-y-4" aria-labelledby="run-comparison-title">
      <div>
        <h3 id="run-comparison-title" className="text-xs text-ink-3">
          {analysis.workoutTitle ? `Compared with ${analysis.workoutTitle}` : 'How the run went'}
        </h3>
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <p className="text-sm font-medium text-ink">{analysis.headline}</p>
          {verdict && <Badge tone={verdict.tone}>{verdict.label}</Badge>}
        </div>
        {analysis.findings.length > 0 && (
          <ul className="mt-2 space-y-1 text-[13px] text-ink-2 list-disc pl-4">
            {analysis.findings.map(f => (
              <li key={f}>{f}</li>
            ))}
          </ul>
        )}
      </div>
      <RecordingChart recording={recording} blocks={analysis.blocks} />
      {analysis.blocks && analysis.blocks.length > 0 && <BlocksTable blocks={analysis.blocks} />}
      <Splits splits={analysis.splits} />
      {analysis.laps && <Laps laps={analysis.laps} />}
    </section>
  );
};

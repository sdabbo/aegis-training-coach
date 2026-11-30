// Sleep from the athlete's Garmin: how long and how deep each night was, when they slept, and the overnight
// numbers that go with it (HRV against their usual range, resting heart rate). Charts are drawn in SVG at the
// width they get, so text stays crisp; every value is also in the table below them.
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { HeartPulse, Moon } from 'lucide-react';
import { Readiness, RecoveryDay } from '../types';
import { Button, Card, EmptyState, PageHeader, SegmentedControl, Spinner, Stat, cx } from './ui';
import { formatDayMonth, formatWeekday, parseYMD } from '../lib/format';
import { READINESS_LABELS, sleepHours } from '../lib/recovery';

type ApiFetch = (url: string, init?: RequestInit) => Promise<Response>;
type Range = '7' | '14' | '30';

interface RecoveryData {
  connected: boolean;
  keyRejected?: boolean;
  lastSyncAt?: string;
  readiness?: Readiness | null;
  days: RecoveryDay[];
}

// ---------- Helpers ----------

const STAGES = [
  { key: 'deepSeconds', label: 'Deep', color: 'var(--sleep-deep)' },
  { key: 'lightSeconds', label: 'Light', color: 'var(--sleep-light)' },
  { key: 'remSeconds', label: 'REM', color: 'var(--sleep-rem)' },
  { key: 'awakeSeconds', label: 'Awake', color: 'var(--sleep-awake)' },
] as const;

const hasStages = (d: RecoveryDay) => STAGES.some(s => d[s.key] !== undefined);
// Time in bed: asleep plus awake
const inBedSeconds = (d: RecoveryDay) =>
  hasStages(d) ? STAGES.reduce((sum, s) => sum + (d[s.key] ?? 0), 0) : (d.sleepSeconds ?? 0) + (d.awakeSeconds ?? 0);

const nightLabel = (ymd: string) => `${formatWeekday(parseYMD(ymd))}, ${formatDayMonth(parseYMD(ymd))}`;

// "23:10" → minutes after the previous noon, so a night runs on without a jump at midnight
function clockMinutes(hhmm: string | undefined): number | undefined {
  const match = hhmm?.match(/^(\d{2}):(\d{2})$/);
  if (!match) return undefined;
  const minutes = Number(match[1]) * 60 + Number(match[2]);
  return minutes < 12 * 60 ? minutes + 12 * 60 : minutes - 12 * 60;
}
const clockText = (minutesAfterNoon: number) => {
  const m = Math.round(minutesAfterNoon + 12 * 60) % (24 * 60);
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

const average = (values: (number | undefined)[]) => {
  const known = values.filter((v): v is number => v !== undefined);
  return known.length ? known.reduce((a, b) => a + b, 0) / known.length : undefined;
};

// Clean ticks from a value range: 3-5 round steps
function niceTicks(min: number, max: number, count = 4): number[] {
  const span = Math.max(max - min, 1);
  const raw = span / count;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map(f => f * magnitude).find(s => s >= raw) ?? raw;
  const ticks: number[] = [];
  for (let v = Math.floor(min / step) * step; v <= max + step * 0.001; v += step) ticks.push(Math.round(v * 100) / 100);
  if (ticks[ticks.length - 1] < max) ticks.push(ticks[ticks.length - 1] + step);
  return ticks;
}

// ---------- Chart frame ----------

const PLOT_H = 140;
const M = { top: 10, right: 6, bottom: 24, left: 40 };

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const observer = new ResizeObserver(() => setWidth(el.clientWidth));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

// Nights along x, a y-scale, the hairline grid, the date labels and the hover layer. Children draw the marks.
const NightChart: React.FC<{
  days: RecoveryDay[];
  label: string;
  yTicks: number[];
  yFormat: (v: number) => string;
  // Top of the plot is the first tick (times of day run downward)
  inverted?: boolean;
  tooltip: (day: RecoveryDay) => React.ReactNode;
  crosshair?: boolean;
  children: (scale: { x: (i: number) => number; y: (v: number) => number; band: number; hover: number | null }) => React.ReactNode;
}> = ({ days, label, yTicks, yFormat, inverted, tooltip, crosshair, children }) => {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const n = days.length;
  // Another range puts other nights under the same positions
  useEffect(() => setHover(null), [n]);
  const plotW = Math.max(0, width - M.left - M.right);
  const band = n > 0 ? plotW / n : 0;
  const lo = yTicks[0];
  const hi = yTicks[yTicks.length - 1];
  const x = (i: number) => M.left + band * i + band / 2;
  const y = (v: number) => {
    const t = (v - lo) / (hi - lo || 1);
    return M.top + (inverted ? t : 1 - t) * PLOT_H;
  };
  // A few dates, always the last night
  const step = n <= 7 ? 1 : Math.ceil(n / 5);
  const labelled = new Set(Array.from({ length: n }, (_, i) => n - 1 - i).filter(i => (n - 1 - i) % step === 0));

  const pick = (e: React.PointerEvent<SVGRectElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const i = Math.floor(((e.clientX - rect.left) / rect.width) * n);
    setHover(Math.min(n - 1, Math.max(0, i)));
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowLeft') setHover(h => Math.max(0, (h ?? n) - 1));
    else if (e.key === 'ArrowRight') setHover(h => Math.min(n - 1, (h ?? -1) + 1));
    else if (e.key === 'Escape') setHover(null);
    else return;
    e.preventDefault();
  };

  const tipLeft = hover !== null ? x(hover) : 0;
  return (
    <div ref={ref} className="relative" onKeyDown={onKey} tabIndex={0} role="group" aria-label={`${label}. Use the arrow keys for each night.`}>
      {width > 0 && (
        <svg width={width} height={PLOT_H + M.top + M.bottom} role="img" aria-label={label} className="block overflow-visible">
          {yTicks.map(t => (
            <g key={t}>
              <line x1={M.left} x2={width - M.right} y1={y(t)} y2={y(t)} style={{ stroke: 'var(--line)' }} strokeWidth={1} />
              <text x={M.left - 6} y={y(t)} dy="0.32em" textAnchor="end" className="fill-ink-3 text-[11px] tabular-nums">
                {yFormat(t)}
              </text>
            </g>
          ))}
          {days.map((d, i) =>
            labelled.has(i) ? (
              <text key={d.date} x={x(i)} y={M.top + PLOT_H + 16} textAnchor="middle" className="fill-ink-3 text-[11px]">
                {n <= 7 ? formatWeekday(parseYMD(d.date)) : formatDayMonth(parseYMD(d.date))}
              </text>
            ) : null
          )}
          {crosshair && hover !== null && (
            <line x1={x(hover)} x2={x(hover)} y1={M.top} y2={M.top + PLOT_H} style={{ stroke: 'var(--ink-3)' }} strokeWidth={1} />
          )}
          {children({ x, y, band, hover })}
          {/* The whole plot is the hit area: the nearest night, never a pixel-perfect mark */}
          <rect
            x={M.left}
            y={M.top}
            width={plotW}
            height={PLOT_H}
            fill="transparent"
            onPointerMove={pick}
            onPointerDown={pick}
            onPointerLeave={e => e.pointerType === 'mouse' && setHover(null)}
          />
        </svg>
      )}
      {hover !== null && days[hover] && (
        <div
          className="pointer-events-none absolute top-0 z-10 rounded-lg border border-line bg-surface px-3 py-2 text-xs shadow-md whitespace-nowrap"
          style={{ left: Math.min(Math.max(tipLeft, 70), width - 70), transform: 'translateX(-50%)' }}
          role="status"
        >
          <div className="text-ink-3 mb-1">{nightLabel(days[hover].date)}</div>
          {tooltip(days[hover])}
        </div>
      )}
    </div>
  );
};

// A tooltip row: the value first, then what it is, keyed by a short mark of the series color
const TipRow: React.FC<{ color?: string; value: string; label: string; line?: boolean }> = ({ color, value, label, line }) => (
  <div className="flex items-center gap-2 tabular-nums">
    {color && <span className={line ? 'w-3 h-0.5 rounded' : 'w-2.5 h-2.5 rounded-sm'} style={{ background: color }} aria-hidden="true" />}
    <span className="font-semibold text-ink">{value}</span>
    <span className="text-ink-2">{label}</span>
  </div>
);

// A column from y0 down to the baseline, rounded only at its data end
function columnPath(x: number, w: number, yTop: number, yBottom: number, roundTop: boolean, roundBottom = false): string {
  const h = yBottom - yTop;
  const r = Math.min(4, w / 2, h / 2);
  const rt = roundTop ? r : 0;
  const rb = roundBottom ? r : 0;
  return [
    `M${x},${yBottom - rb}`,
    `V${yTop + rt}`,
    rt ? `Q${x},${yTop} ${x + rt},${yTop}` : '',
    `H${x + w - rt}`,
    rt ? `Q${x + w},${yTop} ${x + w},${yTop + rt}` : '',
    `V${yBottom - rb}`,
    rb ? `Q${x + w},${yBottom} ${x + w - rb},${yBottom}` : '',
    `H${x + rb}`,
    rb ? `Q${x},${yBottom} ${x},${yBottom - rb}` : '',
    'Z',
  ].join('');
}

const columnWidth = (band: number) => Math.max(3, Math.min(24, band * 0.62));

// ---------- Charts ----------

// Hours per night, stacked by stage from deep at the bottom; nights without stages show their total
const StagesChart: React.FC<{ days: RecoveryDay[] }> = ({ days }) => {
  const maxHours = Math.max(9, ...days.map(d => inBedSeconds(d) / 3600));
  const ticks = niceTicks(0, maxHours, 3);
  return (
    <NightChart
      days={days}
      label="Hours of sleep per night by stage"
      yTicks={ticks}
      yFormat={v => `${v} h`}
      tooltip={d => (
        <>
          <TipRow value={d.sleepSeconds !== undefined ? sleepHours(d.sleepSeconds) : '–'} label={`asleep${d.sleepScore !== undefined ? ` · score ${d.sleepScore}` : ''}`} />
          {STAGES.map(s => d[s.key] !== undefined && <TipRow key={s.key} color={s.color} value={sleepHours(d[s.key]!)} label={s.label} />)}
        </>
      )}
    >
      {({ x, y, band, hover }) =>
        days.map((d, i) => {
          const w = columnWidth(band);
          const left = x(i) - w / 2;
          const opacity = hover === null || hover === i ? 1 : 0.55;
          if (!hasStages(d)) {
            if (!d.sleepSeconds) return null;
            return <path key={d.date} d={columnPath(left, w, y(d.sleepSeconds / 3600), y(0), true)} style={{ fill: 'var(--sleep-light)', opacity }} />;
          }
          const parts = STAGES.filter(s => (d[s.key] ?? 0) > 0);
          let base = 0;
          return (
            <g key={d.date} style={{ opacity }}>
              {parts.map((s, k) => {
                const top = base + d[s.key]! / 3600;
                const yBottom = y(base) - (k > 0 ? 2 : 0); // 2px surface gap between segments
                const yTop = y(top);
                base = top;
                if (yBottom - yTop < 1) return null;
                return <path key={s.key} d={columnPath(left, w, yTop, yBottom, k === parts.length - 1)} style={{ fill: s.color }} />;
              })}
            </g>
          );
        })
      }
    </NightChart>
  );
};

// One measure per night as a line, broken where a night is missing, with an optional band behind it
const LineChart: React.FC<{
  days: RecoveryDay[];
  label: string;
  // What the value is, in the tooltip
  name: string;
  value: (d: RecoveryDay) => number | undefined;
  format: (v: number) => string;
  unit: string;
  band?: (d: RecoveryDay) => [number, number] | undefined;
  bandLabel?: string;
  fixedDomain?: [number, number];
}> = ({ days, label, name, value, format, unit, band, bandLabel, fixedDomain }) => {
  const values = days.map(value);
  const bands = band ? days.map(band) : [];
  const known = [...values, ...bands.flatMap(b => b ?? [])].filter((v): v is number => v !== undefined);
  const domain = fixedDomain ?? [Math.min(...known), Math.max(...known)];
  const pad = fixedDomain ? 0 : Math.max(2, (domain[1] - domain[0]) * 0.15);
  const ticks = niceTicks(domain[0] - pad, domain[1] + pad, 3);
  return (
    <NightChart
      days={days}
      label={label}
      yTicks={ticks}
      yFormat={format}
      crosshair
      tooltip={d => {
        const v = value(d);
        const b = band?.(d);
        return (
          <>
            <TipRow color="var(--chart-1)" line value={v === undefined ? 'No data' : unit ? `${format(v)} ${unit}` : format(v)} label={name} />
            {b && bandLabel && <TipRow value={`${format(b[0])}–${format(b[1])}`} label={bandLabel} />}
          </>
        );
      }}
    >
      {({ x, y, hover }) => {
        // Runs of consecutive nights with a value
        const runs: number[][] = [];
        values.forEach((v, i) => {
          if (v === undefined) return;
          const run = runs[runs.length - 1];
          if (run && run[run.length - 1] === i - 1) run.push(i);
          else runs.push([i]);
        });
        const bandRuns: number[][] = [];
        bands.forEach((b, i) => {
          if (!b) return;
          const run = bandRuns[bandRuns.length - 1];
          if (run && run[run.length - 1] === i - 1) run.push(i);
          else bandRuns.push([i]);
        });
        const last = values.map((v, i) => (v !== undefined ? i : -1)).filter(i => i >= 0).pop();
        const dots = [last, hover].filter((i): i is number => i !== undefined && i !== null && values[i] !== undefined);
        return (
          <>
            {bandRuns.map(run => (
              <path
                key={`band-${run[0]}`}
                d={`${run.map((i, k) => `${k ? 'L' : 'M'}${x(i)},${y(bands[i]![1])}`).join('')}${[...run].reverse().map(i => `L${x(i)},${y(bands[i]![0])}`).join('')}Z`}
                style={{ fill: 'var(--chart-1)', opacity: 0.1 }}
              />
            ))}
            {runs.map(run =>
              run.length === 1 ? null : (
                <path
                  key={`line-${run[0]}`}
                  d={run.map((i, k) => `${k ? 'L' : 'M'}${x(i)},${y(values[i]!)}`).join('')}
                  fill="none"
                  style={{ stroke: 'var(--chart-1)' }}
                  strokeWidth={2}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
              )
            )}
            {/* Single nights between gaps still show */}
            {runs.filter(run => run.length === 1).map(([i]) => (
              <circle key={`single-${i}`} cx={x(i)} cy={y(values[i]!)} r={2.5} style={{ fill: 'var(--chart-1)' }} />
            ))}
            {[...new Set(dots)].map(i => (
              <circle key={`dot-${i}`} cx={x(i)} cy={y(values[i]!)} r={4} style={{ fill: 'var(--chart-1)', stroke: 'var(--surface)' }} strokeWidth={2} />
            ))}
          </>
        );
      }}
    </NightChart>
  );
};

// When sleep started and ended each night, as columns running down the clock
const ScheduleChart: React.FC<{ days: RecoveryDay[] }> = ({ days }) => {
  const times = days.map(d => ({ bed: clockMinutes(d.bedtime), wake: clockMinutes(d.wakeTime) }));
  const known = times.flatMap(t => [t.bed, t.wake]).filter((v): v is number => v !== undefined);
  const start = Math.floor((Math.min(...known) - 15) / 60) * 60;
  const end = start + Math.ceil((Math.max(...known) + 15 - start) / 120) * 120;
  const ticks: number[] = [];
  for (let t = start; t <= end; t += 120) ticks.push(t);
  return (
    <NightChart
      days={days}
      label="Time asleep each night, from falling asleep to waking"
      yTicks={ticks}
      yFormat={clockText}
      inverted
      tooltip={d => <TipRow value={d.bedtime && d.wakeTime ? `${d.bedtime} – ${d.wakeTime}` : 'No data'} label="asleep" />}
    >
      {({ x, y, band, hover }) =>
        times.map((t, i) => {
          if (t.bed === undefined || t.wake === undefined || t.wake <= t.bed) return null;
          const w = columnWidth(band);
          return (
            <path
              key={days[i].date}
              d={columnPath(x(i) - w / 2, w, y(t.bed), y(t.wake), true, true)}
              style={{ fill: 'var(--chart-1)', opacity: hover === null || hover === i ? 1 : 0.55 }}
            />
          );
        })
      }
    </NightChart>
  );
};

// ---------- Page ----------

const ChartCard: React.FC<{ title: string; description?: string; legend?: React.ReactNode; children: React.ReactNode }> = ({
  title,
  description,
  legend,
  children,
}) => (
  <Card className="p-4 sm:p-5">
    <h2 className="text-[15px] font-semibold text-ink">{title}</h2>
    {description && <p className="text-[13px] text-ink-2 mt-0.5">{description}</p>}
    {legend && <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-ink-2">{legend}</div>}
    <div className="mt-3">{children}</div>
  </Card>
);

const LegendItem: React.FC<{ color: string; label: string; line?: boolean; wash?: boolean }> = ({ color, label, line, wash }) => (
  <span className="flex items-center gap-1.5">
    <span
      className={line ? 'w-4 h-0.5 rounded' : 'w-3 h-3 rounded-sm'}
      style={{ background: color, opacity: wash ? 0.25 : 1 }}
      aria-hidden="true"
    />
    {label}
  </span>
);

const NightsTable: React.FC<{ days: RecoveryDay[] }> = ({ days }) => (
  <details className="group">
    <summary className="cursor-pointer text-[13px] text-ink-2 hover:text-ink">All nights as a table</summary>
    <div className="mt-3 overflow-x-auto -mx-4 px-4">
      <table className="w-full text-[13px] tabular-nums whitespace-nowrap">
        <thead>
          <tr className="text-left text-xs text-ink-3">
            {['Night', 'Asleep', 'Score', 'Deep', 'Light', 'REM', 'Awake', 'Slept', 'HRV', 'Resting HR', 'Body Battery'].map(h => (
              <th key={h} className="font-normal pr-4 py-1.5">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {[...days].reverse().map(d => (
            <tr key={d.date}>
              <td className="pr-4 py-1.5 text-ink">{nightLabel(d.date)}</td>
              <td className="pr-4 py-1.5 text-ink">{d.sleepSeconds !== undefined ? sleepHours(d.sleepSeconds) : '–'}</td>
              <td className="pr-4 py-1.5 text-ink-2">{d.sleepScore ?? '–'}</td>
              {STAGES.map(s => (
                <td key={s.key} className="pr-4 py-1.5 text-ink-2">
                  {d[s.key] !== undefined ? sleepHours(d[s.key]!) : '–'}
                </td>
              ))}
              <td className="pr-4 py-1.5 text-ink-2">{d.bedtime && d.wakeTime ? `${d.bedtime}–${d.wakeTime}` : '–'}</td>
              <td className="pr-4 py-1.5 text-ink-2">{d.hrv !== undefined ? `${Math.round(d.hrv)} ms` : '–'}</td>
              <td className="pr-4 py-1.5 text-ink-2">{d.restingHr ?? '–'}</td>
              <td className="pr-4 py-1.5 text-ink-2">{d.bodyBattery ?? '–'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  </details>
);

export const SleepView: React.FC<{ apiFetch: ApiFetch; onOpenSettings: () => void }> = ({ apiFetch, onOpenSettings }) => {
  const [data, setData] = useState<RecoveryData | null>(null);
  const [failed, setFailed] = useState(false);
  const [range, setRange] = useState<Range>('14');

  useEffect(() => {
    apiFetch('/api/garmin/recovery')
      .then(res => (res.ok ? res.json() : Promise.reject()))
      .then(setData)
      .catch(() => setFailed(true));
  }, [apiFetch]);

  // The chosen number of nights up to today, with empty nights where Garmin has none
  const days = useMemo(() => {
    if (!data?.days.length) return [];
    const byDate = new Map(data.days.map(d => [d.date, d]));
    const last = data.days[data.days.length - 1].date;
    return Array.from({ length: Number(range) }, (_, i) => {
      const d = parseYMD(last);
      d.setDate(d.getDate() - (Number(range) - 1 - i));
      const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      return byDate.get(ymd) ?? { date: ymd };
    });
  }, [data, range]);

  const header = <PageHeader title="Sleep" description="From your Garmin: each night's sleep, and the overnight numbers that show how you recover." />;

  if (failed) return <>{header}<p className="text-sm text-ink-2">Your sleep data could not be loaded.</p></>;
  if (!data) {
    return (
      <>
        {header}
        <div className="flex items-center gap-2 text-sm text-ink-2" role="status">
          <Spinner /> Loading…
        </div>
      </>
    );
  }
  if (!data.connected || data.days.every(d => d.sleepSeconds === undefined && d.hrv === undefined)) {
    return (
      <>
        {header}
        <Card>
          <EmptyState
            icon={<Moon className="w-5 h-5" />}
            title={data.connected ? 'No sleep data yet' : 'Connect Garmin to see your sleep'}
            description={
              data.connected
                ? 'Aegis reads Garmin when you open the app and every morning; your nights show up here after the next read.'
                : 'Sleep, HRV and resting heart rate come from your Garmin. Connect it with a personal API key in Settings.'
            }
            action={!data.connected && <Button onClick={onOpenSettings}>Open Settings</Button>}
          />
        </Card>
      </>
    );
  }

  const withSleep = days.filter(d => d.sleepSeconds !== undefined);
  const lastNight = [...days].reverse().find(d => d.sleepSeconds !== undefined);
  const avgSleep = average(withSleep.map(d => d.sleepSeconds));
  const avgScore = average(withSleep.map(d => d.sleepScore));
  const avgBed = average(days.map(d => clockMinutes(d.bedtime)));
  const avgWake = average(days.map(d => clockMinutes(d.wakeTime)));
  const latestHrv = [...days].reverse().find(d => d.hrv !== undefined);
  const hasSchedule = days.some(d => d.bedtime && d.wakeTime);
  const hasHrv = days.some(d => d.hrv !== undefined);
  const hasRhr = days.some(d => d.restingHr !== undefined);
  const hasScore = days.some(d => d.sleepScore !== undefined);
  const readiness = data.readiness;

  return (
    <>
      {header}
      <div className="space-y-4">
        <SegmentedControl
          ariaLabel="Nights shown"
          value={range}
          onChange={setRange}
          options={[
            { value: '7', label: '7 nights' },
            { value: '14', label: '14 nights' },
            { value: '30', label: '30 nights' },
          ]}
        />

        {readiness && (
          <div
            className={cx('flex items-start gap-2.5 rounded-lg px-3.5 py-3 text-sm', readiness.level === 'low' ? 'bg-warning/10' : 'bg-surface border border-line')}
            role="status"
          >
            <HeartPulse className={cx('w-4 h-4 mt-0.5 shrink-0', readiness.level === 'good' ? 'text-success' : 'text-warning')} aria-hidden="true" />
            <p className="text-ink">
              <span className="font-medium">{READINESS_LABELS[readiness.level]}</span>
              {readiness.notes.length > 0 && <span className="text-ink-2">: {readiness.notes.join(', ')}</span>}
            </p>
          </div>
        )}

        <Card className="p-4 sm:p-5 grid grid-cols-2 sm:grid-cols-4 gap-x-6 gap-y-4">
          <Stat
            label="Last night"
            value={lastNight?.sleepSeconds !== undefined ? sleepHours(lastNight.sleepSeconds) : '–'}
            hint={lastNight?.sleepScore !== undefined ? `Score ${lastNight.sleepScore}` : undefined}
          />
          <Stat label={`Average, ${range} nights`} value={avgSleep !== undefined ? sleepHours(avgSleep) : '–'} hint={avgScore !== undefined ? `Score ${Math.round(avgScore)}` : undefined} />
          <Stat label="Usual sleep" value={avgBed !== undefined ? clockText(avgBed) : '–'} hint={avgWake !== undefined ? `Waking ${clockText(avgWake)}` : undefined} />
          <Stat
            label="HRV"
            value={latestHrv?.hrv !== undefined ? `${Math.round(latestHrv.hrv)} ms` : '–'}
            hint={latestHrv?.hrvBaseline ? `Usual ${Math.round(latestHrv.hrvBaseline[0])}–${Math.round(latestHrv.hrvBaseline[1])}` : undefined}
          />
        </Card>

        <ChartCard
          title="Sleep per night"
          description="Hours by stage. Deep and REM sleep do most of the recovering."
          legend={STAGES.map(s => <LegendItem key={s.key} color={s.color} label={s.label} />)}
        >
          <StagesChart days={days} />
        </ChartCard>

        {hasScore && (
          <ChartCard title="Sleep score" description="Garmin's 0–100 rating of each night.">
            <LineChart days={days} label="Sleep score per night" name="score" value={d => d.sleepScore} format={v => String(Math.round(v))} unit="" fixedDomain={[0, 100]} />
          </ChartCard>
        )}

        {hasSchedule && (
          <ChartCard title="When you slept" description="From falling asleep to waking. A steady rhythm helps recovery.">
            <ScheduleChart days={days} />
          </ChartCard>
        )}

        {hasHrv && (
          <ChartCard
            title="Overnight HRV"
            description="Heart rate variability while you sleep. Below your usual range means your body is still recovering."
            legend={
              <>
                <LegendItem color="var(--chart-1)" label="HRV" line />
                <LegendItem color="var(--chart-1)" label="Your usual range" wash />
              </>
            }
          >
            <LineChart days={days} label="Overnight HRV per night" name="HRV" value={d => d.hrv} format={v => String(Math.round(v))} unit="ms" band={d => d.hrvBaseline} bandLabel="usual" />
          </ChartCard>
        )}

        {hasRhr && (
          <ChartCard title="Resting heart rate" description="A few beats above your usual can mean fatigue, illness or a short night.">
            <LineChart days={days} label="Resting heart rate per day" name="resting" value={d => d.restingHr} format={v => String(Math.round(v))} unit="bpm" />
          </ChartCard>
        )}

        <Card className="p-4 sm:p-5">
          <NightsTable days={days} />
        </Card>
      </div>
    </>
  );
};

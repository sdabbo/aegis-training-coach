import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Card, SectionTitle, Spinner, Stat, cx } from './ui';
import { formatDayMonth, parseYMD, toYMD } from '../lib/format';

interface LoadPoint {
  date: string;
  load: number;
  ctl: number;
  atl: number;
  tsb: number;
  planned?: boolean;
}

interface FitnessData {
  history: LoadPoint[];
  projection: LoadPoint[];
  summary: { fitness: number; fatigue: number; form: number; fitnessChange7d: number; load7d: number; heartRateCoverage: number };
  raceDay: { date: string; title: string; fitness: number; form: number } | null;
}

// How to read form (fitness minus fatigue)
export function formLabel(form: number): string {
  if (form > 25) return 'Very fresh, fitness fading';
  if (form >= 5) return 'Fresh';
  if (form >= -10) return 'Neutral';
  if (form >= -30) return 'Building fitness';
  return 'Overreaching';
}

const signed = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(Math.round(n))}`;

const SHOWN_HISTORY_DAYS = 90;
const W = 1000;
const H = 160;

// Fitness (42-day load average), fatigue (7-day) and form, with the plan's projection as dashed lines
export const FitnessSection: React.FC<{
  apiFetch: (url: string, init?: RequestInit) => Promise<Response>;
  // Changes whenever the plan does, so the projection reloads
  planKey: string;
}> = ({ apiFetch, planKey }) => {
  const [data, setData] = useState<FitnessData | null>(null);
  const [failed, setFailed] = useState(false);
  const [hover, setHover] = useState<number | null>(null);
  const [showHelp, setShowHelp] = useState(false);
  const chartRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    apiFetch('/api/fitness')
      .then(res => (res.ok ? res.json() : Promise.reject()))
      .then(json => !cancelled && setData(json))
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
    };
  }, [apiFetch, planKey]);

  const today = toYMD(new Date());
  const points = useMemo(() => {
    if (!data) return [];
    const past = data.history.slice(-SHOWN_HISTORY_DAYS);
    return [...past, ...data.projection.filter(p => p.date > today)];
  }, [data, today]);

  if (failed) return null;
  if (!data) {
    return (
      <section>
        <SectionTitle>Fitness</SectionTitle>
        <Card className="flex justify-center py-10">
          <Spinner />
        </Card>
      </section>
    );
  }

  const todayIndex = points.findIndex(p => p.date === today);
  const max = Math.max(10, ...points.map(p => Math.max(p.ctl, p.atl))) * 1.1;
  const x = (i: number) => (i / Math.max(1, points.length - 1)) * W;
  const y = (v: number) => H - (v / max) * H;
  const path = (key: 'ctl' | 'atl', from: number, to: number) =>
    points
      .slice(from, to + 1)
      .map((p, i) => `${i === 0 ? 'M' : 'L'}${x(from + i).toFixed(1)},${y(p[key]).toFixed(1)}`)
      .join('');
  const split = todayIndex >= 0 ? todayIndex : points.length - 1;
  const raceIndex = data.raceDay ? points.findIndex(p => p.date === data.raceDay!.date) : -1;

  // Month labels along the bottom
  const months = points
    .map((p, i) => ({ p, i }))
    .filter(({ p, i }) => p.date.endsWith('-01') && i > 3 && i < points.length - 4)
    .map(({ p, i }) => ({ left: (i / (points.length - 1)) * 100, label: parseYMD(p.date).toLocaleDateString('en-US', { month: 'short' }) }));

  const onPointer = (e: React.PointerEvent) => {
    const rect = chartRef.current?.getBoundingClientRect();
    if (!rect) return;
    const i = Math.round(((e.clientX - rect.left) / rect.width) * (points.length - 1));
    setHover(Math.max(0, Math.min(points.length - 1, i)));
  };
  const hovered = hover !== null ? points[hover] : null;
  const { summary } = data;

  return (
    <section>
      <SectionTitle
        aside={
          <button type="button" onClick={() => setShowHelp(v => !v)} className="text-[13px] text-ink-3 hover:text-ink">
            {showHelp ? 'Hide explanation' : 'What do these mean?'}
          </button>
        }
      >
        Fitness
      </SectionTitle>
      <Card className="p-4 sm:p-5">
        {showHelp && (
          <p className="mb-4 text-[13px] text-ink-2 leading-relaxed">
            Every activity gets a load score from its duration and heart rate (an hour at threshold scores 100).{' '}
            <span className="text-ink">Fitness</span> is your average daily load over 6 weeks,{' '}
            <span className="text-ink">fatigue</span> over the last week. <span className="text-ink">Form</span> is fitness minus
            fatigue: negative while you build, positive when you are fresh. For a race, aim for form around +5 to +25.
          </p>
        )}

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-x-6 gap-y-3">
          <Stat
            label="Fitness"
            value={Math.round(summary.fitness)}
            hint={`${signed(summary.fitnessChange7d)} in 7 days`}
          />
          <Stat label="Fatigue" value={Math.round(summary.fatigue)} hint={`Load ${summary.load7d} this week`} />
          <Stat label="Form" value={signed(summary.form)} hint={formLabel(summary.form)} />
          {data.raceDay && (
            <Stat
              label="Race day"
              value={`${signed(data.raceDay.form)} form`}
              hint={`Fitness ${Math.round(data.raceDay.fitness)} if you follow the plan`}
            />
          )}
        </div>

        <div className="mt-5">
          <div
            ref={chartRef}
            className="relative h-40 touch-none"
            onPointerMove={onPointer}
            onPointerDown={onPointer}
            onPointerLeave={() => setHover(null)}
            role="img"
            aria-label={`Fitness ${Math.round(summary.fitness)}, fatigue ${Math.round(summary.fatigue)}, form ${signed(summary.form)}${
              data.raceDay ? `; projected form on race day ${signed(data.raceDay.form)}` : ''
            }`}
          >
            <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="absolute inset-0 w-full h-full overflow-visible">
              {todayIndex >= 0 && (
                <line x1={x(todayIndex)} x2={x(todayIndex)} y1={0} y2={H} className="stroke-line-strong" strokeWidth={1} vectorEffect="non-scaling-stroke" />
              )}
              {raceIndex >= 0 && (
                <line x1={x(raceIndex)} x2={x(raceIndex)} y1={0} y2={H} className="stroke-accent" strokeWidth={1} strokeDasharray="2 3" vectorEffect="non-scaling-stroke" />
              )}
              <path d={path('atl', 0, split)} fill="none" className="stroke-ink-3" strokeWidth={1.25} vectorEffect="non-scaling-stroke" />
              <path d={path('ctl', 0, split)} fill="none" className="stroke-accent" strokeWidth={2.25} vectorEffect="non-scaling-stroke" />
              {split < points.length - 1 && (
                <>
                  <path d={path('atl', split, points.length - 1)} fill="none" className="stroke-ink-3" strokeWidth={1.25} strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />
                  <path d={path('ctl', split, points.length - 1)} fill="none" className="stroke-accent" strokeWidth={2.25} strokeDasharray="5 4" vectorEffect="non-scaling-stroke" />
                </>
              )}
              {hover !== null && (
                <line x1={x(hover)} x2={x(hover)} y1={0} y2={H} className="stroke-ink-2" strokeWidth={1} vectorEffect="non-scaling-stroke" />
              )}
            </svg>

            {hovered && (
              <div
                className={cx(
                  'pointer-events-none absolute top-0 z-10 rounded-lg border border-line bg-surface px-3 py-2 text-xs shadow-md tabular-nums',
                  hover! > points.length / 2 ? '-translate-x-full -ml-2' : 'ml-2'
                )}
                style={{ left: `${(hover! / (points.length - 1)) * 100}%` }}
              >
                <div className="font-medium text-ink">
                  {formatDayMonth(parseYMD(hovered.date))}
                  {hovered.planned ? ' · planned' : ''}
                </div>
                <div className="text-ink-2">Fitness {Math.round(hovered.ctl)} · Fatigue {Math.round(hovered.atl)}</div>
                <div className="text-ink-2">Form {signed(hovered.tsb)} · Load {hovered.load}</div>
              </div>
            )}
          </div>

          <div className="relative h-5 mt-1 text-[11px] text-ink-3">
            {months.map(m => (
              <span key={m.left} className="absolute -translate-x-1/2" style={{ left: `${m.left}%` }}>
                {m.label}
              </span>
            ))}
          </div>

          <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-3">
            <span className="flex items-center gap-1.5">
              <span className="w-4 h-0.5 rounded bg-accent" aria-hidden="true" /> Fitness
            </span>
            <span className="flex items-center gap-1.5">
              <span className="w-4 h-px bg-ink-3" aria-hidden="true" /> Fatigue
            </span>
            {split < points.length - 1 && <span>Dashed: if you follow the plan</span>}
            {summary.heartRateCoverage < 0.5 && <span>Few recent activities have heart rate, so load is partly estimated</span>}
          </div>
        </div>
      </Card>
    </section>
  );
};

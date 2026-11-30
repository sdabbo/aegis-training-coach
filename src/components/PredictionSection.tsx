import React, { useEffect, useState } from 'react';
import { Badge, Button, Card, SectionTitle, Spinner, Stat } from './ui';
import { formatDayMonth, parseYMD } from '../lib/format';

interface GoalPrediction {
  goalId: string;
  title: string;
  distanceKm: number;
  predictedSeconds: number;
  targetSeconds?: number;
  goalVdot?: number;
  status?: 'ahead' | 'on_track' | 'behind';
  enduranceNote?: string;
}

export interface PredictionData {
  current: {
    vdot: number;
    basis: 'race' | 'heart_rate';
    confidence: 'low' | 'medium' | 'high';
    runsUsed: number;
    race?: { name: string; date: string; activityId: number };
  } | null;
  thresholdPace?: string;
  thresholdSetting: string;
  equivalents: { label: string; seconds: number }[];
  goals: GoalPrediction[];
  trend: { weekEnd: string; vdot: number | null }[];
}

export function formatRaceTime(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.round(seconds % 60);
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

const paceSeconds = (pace: string) => {
  const m = pace.match(/(\d{1,2}):(\d{2})/);
  return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
};

export const STATUS: Record<NonNullable<GoalPrediction['status']>, { label: string; tone: 'success' | 'warning' }> = {
  ahead: { label: 'Ahead of goal', tone: 'success' },
  on_track: { label: 'On track', tone: 'success' },
  behind: { label: 'Behind goal', tone: 'warning' },
};

const W = 1000;
const H = 100;

// Running fitness week by week, against the fitness the goal time needs
const TrendChart: React.FC<{ trend: PredictionData['trend']; goalVdot?: number; goalLabel?: string }> = ({ trend, goalVdot, goalLabel }) => {
  const values = trend.map(t => t.vdot).filter((v): v is number => v !== null);
  if (values.length < 2) return null;
  const low = Math.min(...values, goalVdot ?? Infinity) - 1.5;
  const high = Math.max(...values, goalVdot ?? -Infinity) + 1.5;
  const x = (i: number) => (i / (trend.length - 1)) * W;
  const y = (v: number) => H - ((v - low) / (high - low)) * H;
  const path = trend
    .map((t, i) => (t.vdot === null ? '' : `${i === 0 || trend[i - 1].vdot === null ? 'M' : 'L'}${x(i).toFixed(1)},${y(t.vdot).toFixed(1)}`))
    .join('');
  const first = trend.find(t => t.vdot !== null)!;
  return (
    <div className="mt-5">
      <div className="relative h-24" role="img" aria-label={`Running fitness from ${first.vdot} to ${values[values.length - 1]} over ${trend.length} weeks`}>
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="absolute inset-0 w-full h-full overflow-visible">
          {goalVdot !== undefined && (
            <line x1={0} x2={W} y1={y(goalVdot)} y2={y(goalVdot)} className="stroke-ink-3" strokeWidth={1} strokeDasharray="4 4" vectorEffect="non-scaling-stroke" />
          )}
          <path d={path} fill="none" className="stroke-accent" strokeWidth={2.25} vectorEffect="non-scaling-stroke" />
          {trend.map((t, i) =>
            t.vdot === null ? null : (
              <circle key={t.weekEnd} cx={x(i)} cy={y(t.vdot)} r={2.5} className="fill-accent" vectorEffect="non-scaling-stroke">
                <title>{`Week to ${formatDayMonth(parseYMD(t.weekEnd))}: ${t.vdot}`}</title>
              </circle>
            )
          )}
        </svg>
      </div>
      <div className="mt-1 flex justify-between text-[11px] text-ink-3">
        <span>{formatDayMonth(parseYMD(trend[0].weekEnd))}</span>
        <span>Now</span>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-ink-3">
        <span className="flex items-center gap-1.5">
          <span className="w-4 h-0.5 rounded bg-accent" aria-hidden="true" /> Running fitness (VDOT)
        </span>
        {goalVdot !== undefined && <span>Dashed: needed for {goalLabel}</span>}
      </div>
    </div>
  );
};

// Race time the current fitness supports, for the plan's goal, with the trend and equivalent times
export const PredictionSection: React.FC<{
  apiFetch: (url: string, init?: RequestInit) => Promise<Response>;
  goalId?: string;
  // Changes when activities or the profile change, so the prediction reloads
  reloadKey: string;
  onUseThreshold?: (pace: string) => Promise<void>;
}> = ({ apiFetch, goalId, reloadKey, onUseThreshold }) => {
  const [data, setData] = useState<PredictionData | null>(null);
  const [failed, setFailed] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    apiFetch('/api/prediction')
      .then(res => (res.ok ? res.json() : Promise.reject()))
      .then(json => !cancelled && setData(json))
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
    };
  }, [apiFetch, reloadKey]);

  if (failed) return null;
  const title = (
    <SectionTitle
      aside={
        <button type="button" onClick={() => setShowHelp(v => !v)} className="text-[13px] text-ink-3 hover:text-ink">
          {showHelp ? 'Hide explanation' : 'How is this predicted?'}
        </button>
      }
    >
      Race prediction
    </SectionTitle>
  );
  if (!data) {
    return (
      <section>
        {title}
        <Card className="flex justify-center py-10">
          <Spinner />
        </Card>
      </section>
    );
  }

  const help = showHelp && (
    <p className="mb-4 text-[13px] text-ink-2 leading-relaxed">
      Each steady road run with heart rate gives an estimate of your running fitness (VDOT, from Jack Daniels' tables):
      how fast you ran against how hard your heart worked. A run tagged as a race on Strava counts directly. The
      prediction uses the last 6 weeks and says what your fitness supports today, not what you will run after the plan.
    </p>
  );

  const { current } = data;
  if (!current) {
    return (
      <section>
        {title}
        <Card className="p-4 sm:p-5">
          {help}
          <p className="text-sm text-ink-2">
            Not enough recent runs for a prediction yet. It appears after two road runs with heart rate in the last 6 weeks,
            or one run tagged as a race on Strava. Very easy jogs don't count: they say too little about your fitness.
          </p>
        </Card>
      </section>
    );
  }

  const goal = data.goals.find(g => g.goalId === goalId) ?? data.goals[0];
  const status = goal?.status ? STATUS[goal.status] : undefined;
  const gap = goal?.targetSeconds ? goal.predictedSeconds - goal.targetSeconds : 0;
  const values = data.trend.map(t => t.vdot);
  const fourWeeksAgo = values[values.length - 5];
  const change = fourWeeksAgo != null ? Math.round((current.vdot - fourWeeksAgo) * 10) / 10 : null;
  const thresholdGap = data.thresholdPace ? paceSeconds(data.thresholdSetting) - paceSeconds(data.thresholdPace) : 0;
  const basis =
    current.basis === 'race' && current.race
      ? `Race: ${current.race.name}`
      : `${current.runsUsed} ${current.runsUsed === 1 ? 'run' : 'runs'} with heart rate`;

  const useThreshold = async () => {
    if (!onUseThreshold || !data.thresholdPace) return;
    if (!confirm(`Set your threshold pace to ${data.thresholdPace} /km? Your upcoming workouts get target paces from it.`)) return;
    setSaving(true);
    try {
      await onUseThreshold(data.thresholdPace);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section>
      {title}
      <Card className="p-4 sm:p-5">
        {help}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-x-6 gap-y-3">
          {goal ? (
            <Stat
              label={goal.title}
              value={formatRaceTime(goal.predictedSeconds)}
              hint={goal.targetSeconds ? `Goal ${formatRaceTime(goal.targetSeconds)}` : 'No target time set'}
            />
          ) : (
            <Stat label="Marathon" value={formatRaceTime(data.equivalents[3].seconds)} hint="At today's fitness" />
          )}
          {status && (
            <Stat
              label="Status"
              value={<Badge tone={status.tone}>{status.label}</Badge>}
              hint={gap > 0 ? `${formatRaceTime(gap)} slower than goal` : `${formatRaceTime(-gap)} faster than goal`}
            />
          )}
          <Stat
            label="Running fitness"
            value={current.vdot}
            hint={change === null ? 'VDOT' : `${change > 0 ? '+' : change < 0 ? '−' : '±'}${Math.abs(change)} in 4 weeks`}
          />
          <Stat
            label="Based on"
            value={<span className="text-sm font-medium">{basis}</span>}
            hint={`${current.confidence[0].toUpperCase()}${current.confidence.slice(1)} confidence · last 6 weeks`}
          />
        </div>

        <TrendChart trend={data.trend} goalVdot={goal?.goalVdot} goalLabel={goal?.targetSeconds ? formatRaceTime(goal.targetSeconds) : undefined} />

        <p className="mt-4 text-[13px] text-ink-2">
          At this fitness:{' '}
          <span className="tabular-nums text-ink">
            {data.equivalents.map(e => `${e.label} ${formatRaceTime(e.seconds)}`).join(' · ')}
          </span>
        </p>
        {goal?.enduranceNote && <p className="mt-2 text-[13px] text-ink-3">{goal.enduranceNote}</p>}

        {data.thresholdPace && Math.abs(thresholdGap) >= 10 && (
          <div className="mt-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-lg bg-surface-2 px-3.5 py-3">
            <p className="text-[13px] text-ink-2">
              This fitness means a threshold pace of about <span className="text-ink font-medium tabular-nums">{data.thresholdPace} /km</span>.
              Your profile says {data.thresholdSetting}, so your workout paces are{' '}
              {thresholdGap > 0 ? 'probably too easy' : 'probably too fast'}.
              {current.confidence === 'low' && ' Based on few runs, so check it after a few more.'}
            </p>
            {onUseThreshold && current.confidence !== 'low' && (
              <Button variant="secondary" size="sm" loading={saving} onClick={useThreshold} className="shrink-0">
                Use {data.thresholdPace}
              </Button>
            )}
          </div>
        )}
      </Card>
    </section>
  );
};

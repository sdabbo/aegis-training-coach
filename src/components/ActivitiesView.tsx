import React, { useMemo, useState } from 'react';
import { Activity, CircleCheck, RefreshCw, Search } from 'lucide-react';
import { AppStatus, StravaActivity } from '../types';
import { Button, Card, EmptyState, PageHeader, Spinner, Stat, cx, inputClass } from './ui';
import { SportFilter, SportTabs, buildSportTabs, matchesSport, sportName } from './SportTabs';
import { activityLocalDate, activityYMD, formatDuration, formatPace, formatWeekday, startOfWeek, toYMD } from '../lib/format';
import { RecordsSection } from './RecordsSection';

interface ActivitiesViewProps {
  activities: StravaActivity[];
  status: AppStatus | null;
  isSyncing: boolean;
  onSync: (fullSync?: boolean) => Promise<void>;
  onSelectActivity: (activity: StravaActivity) => void;
  onOpenSettings: () => void;
  apiFetch: (url: string, init?: RequestInit) => Promise<Response>;
}

const PAGE_SIZE = 50;

// ---------- Local helpers ----------

const sportType = (a: StravaActivity) => a.sport_type || a.type || 'Activity';
const sportKey = (a: StravaActivity) => sportType(a).toLowerCase();

const sportLabel = (a: StravaActivity) => sportName(sportType(a));

// Pace for runs, walks and hikes; per 100 m for swims; km/h for everything else
function speedLabel(a: StravaActivity): string {
  if (!a.distance || !a.average_speed) return '';
  const s = sportKey(a);
  if (s.includes('run') || s === 'walk' || s === 'hike') return formatPace(a.average_speed);
  if (s.includes('swim')) {
    const sec = Math.round(100 / a.average_speed);
    return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')} /100 m`;
  }
  return `${(a.average_speed * 3.6).toFixed(1)} km/h`;
}

const distanceLabel = (a: StravaActivity) => (a.distance ? `${(a.distance / 1000).toFixed(1)} km` : '');

const heartRateLabel = (a: StravaActivity) => (a.average_heartrate ? `${Math.round(a.average_heartrate)} bpm` : '');

// Totals: one decimal for small numbers, whole kilometers with separators once they get large
function totalKmLabel(meters: number): string {
  const km = meters / 1000;
  if (km >= 100) return `${Math.round(km).toLocaleString('en-US')} km`;
  return `${km.toFixed(km === 0 ? 0 : 1)} km`;
}

const activityCount = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'activity' : 'activities'}`;

interface MonthGroup {
  key: string;
  label: string;
  items: StravaActivity[];
  meters: number;
}

// ---------- Rows ----------

const MatchedMark: React.FC = () => (
  <span title="Matched to a planned workout" className="inline-flex shrink-0">
    <CircleCheck className="w-4 h-4 text-success" aria-hidden="true" />
    <span className="sr-only">Matched to a planned workout</span>
  </span>
);

const ActivityRow: React.FC<{ activity: StravaActivity; onSelect: () => void }> = ({ activity, onSelect }) => {
  const date = activityLocalDate(activity);
  const dateLabel = `${formatWeekday(date)} ${date.getDate()}`;
  const sport = sportLabel(activity);
  const distance = distanceLabel(activity);
  const time = formatDuration(activity.moving_time);
  const speed = speedLabel(activity);
  const hr = heartRateLabel(activity);
  const matched = Boolean(activity.matchedWorkoutId);

  return (
    <button
      type="button"
      onClick={onSelect}
      className="w-full text-left px-4 py-3 lg:py-2.5 hover:bg-surface-2 transition-colors focus-visible:-outline-offset-2"
    >
      {/* Phone and tablet: two lines */}
      <div className="lg:hidden">
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink">{activity.name}</span>
          {matched && <MatchedMark />}
          <span className="shrink-0 text-[13px] text-ink-3 tabular-nums">{dateLabel}</span>
        </div>
        <div className="mt-0.5 truncate text-[13px] text-ink-2 tabular-nums">
          {[sport, distance, time, speed, hr].filter(Boolean).join(' · ')}
        </div>
      </div>

      {/* Desktop: aligned columns */}
      <div className="hidden lg:grid grid-cols-[4rem_minmax(0,1fr)_8rem_5rem_4.5rem_6.5rem_4.5rem_1rem] items-center gap-4 text-sm tabular-nums">
        <span className="text-ink-2">{dateLabel}</span>
        <span className="truncate font-medium text-ink">{activity.name}</span>
        <span className="truncate text-ink-2">{sport}</span>
        <span className="text-right text-ink">{distance}</span>
        <span className="text-right text-ink-2">{time}</span>
        <span className="text-right text-ink-2">{speed}</span>
        <span className="text-right text-ink-2">{hr}</span>
        <span className="flex justify-end">{matched && <MatchedMark />}</span>
      </div>
    </button>
  );
};

// ---------- View ----------

export const ActivitiesView: React.FC<ActivitiesViewProps> = ({
  activities,
  status,
  isSyncing,
  onSync,
  onSelectActivity,
  onOpenSettings,
  apiFetch,
}) => {
  const [search, setSearch] = useState('');
  const [sport, setSport] = useState<SportFilter>('all');
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  const isConnected = Boolean(status?.strava?.isConnected);
  const totalCount = Math.max(status?.activitiesCount ?? 0, activities.length);

  // Newest first
  const sorted = useMemo(
    () => [...activities].sort((a, b) => b.start_date_local.localeCompare(a.start_date_local)),
    [activities]
  );

  const { tabs: sportTabs, frequent } = useMemo(() => buildSportTabs(activities.map(sportType)), [activities]);
  // Falls back to all when the selected sport is no longer in the list
  const activeSport = sportTabs.some(t => t.value === sport) ? sport : 'all';

  const bySport = useMemo(
    () => (activeSport === 'all' ? sorted : sorted.filter(a => matchesSport(sportType(a), activeSport, frequent))),
    [sorted, activeSport, frequent]
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return bySport;
    return bySport.filter(a => a.name.toLowerCase().includes(q) || sportLabel(a).toLowerCase().includes(q));
  }, [bySport, search]);

  // Week, month and year totals follow the sport filter (not the search)
  const summary = useMemo(() => {
    const today = toYMD(new Date());
    const weekStart = toYMD(startOfWeek(new Date()));
    const month = today.slice(0, 7);
    const year = today.slice(0, 4);
    const totals = { week: { m: 0, n: 0 }, month: { m: 0, n: 0 }, year: { m: 0, n: 0 } };
    for (const a of bySport) {
      const ymd = activityYMD(a);
      if (ymd > today) continue;
      if (ymd >= weekStart) {
        totals.week.m += a.distance;
        totals.week.n++;
      }
      if (ymd.slice(0, 7) === month) {
        totals.month.m += a.distance;
        totals.month.n++;
      }
      if (ymd.slice(0, 4) === year) {
        totals.year.m += a.distance;
        totals.year.n++;
      }
    }
    return totals;
  }, [bySport]);

  const groups = useMemo(() => {
    const map = new Map<string, MonthGroup>();
    for (const a of filtered) {
      const key = activityYMD(a).slice(0, 7);
      let group = map.get(key);
      if (!group) {
        const d = activityLocalDate(a);
        group = {
          key,
          label: new Date(d.getFullYear(), d.getMonth(), 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' }),
          items: [],
          meters: 0,
        };
        map.set(key, group);
      }
      group.items.push(a);
      group.meters += a.distance;
    }
    return [...map.values()];
  }, [filtered]);

  // Only render the first `visibleCount` rows across all month groups
  const visibleGroups = useMemo(() => {
    let remaining = visibleCount;
    const out: (MonthGroup & { shown: StravaActivity[] })[] = [];
    for (const g of groups) {
      if (remaining <= 0) break;
      const shown = g.items.slice(0, remaining);
      remaining -= shown.length;
      out.push({ ...g, shown });
    }
    return out;
  }, [groups, visibleCount]);

  const changeSearch = (value: string) => {
    setSearch(value);
    setVisibleCount(PAGE_SIZE);
  };
  const changeSport = (value: SportFilter) => {
    setSport(value);
    setVisibleCount(PAGE_SIZE);
  };
  const clearFilters = () => {
    setSearch('');
    setSport('all');
    setVisibleCount(PAGE_SIZE);
  };

  const syncButton = isConnected ? (
    <Button
      variant="secondary"
      icon={<RefreshCw className={cx('w-4 h-4', isSyncing && 'animate-spin')} />}
      disabled={isSyncing}
      onClick={() => onSync(false)}
    >
      {isSyncing ? 'Syncing…' : 'Sync'}
    </Button>
  ) : undefined;

  const header = (
    <PageHeader
      title="Activities"
      description={totalCount > 0 ? `${activityCount(totalCount)} from Strava` : 'From Strava'}
      actions={syncButton}
    />
  );

  // ---------- Empty and loading states ----------

  if (activities.length === 0) {
    let body: React.ReactNode;
    if (!status) {
      body = (
        <div className="flex justify-center py-16">
          <Spinner className="w-5 h-5" />
        </div>
      );
    } else if (isSyncing) {
      body = (
        <EmptyState
          icon={<Spinner />}
          title="Importing activities from Strava…"
          description="A long history can take a minute. They show up here as soon as the import is done."
        />
      );
    } else if (!isConnected) {
      body = (
        <EmptyState
          icon={<Activity className="w-5 h-5" />}
          title="Connect Strava"
          description="Your runs and rides appear here and are matched to your plan automatically."
          action={
            <Button variant="strava" onClick={onOpenSettings}>
              Connect Strava
            </Button>
          }
        />
      );
    } else {
      body = (
        <EmptyState
          icon={<Activity className="w-5 h-5" />}
          title="No activities yet"
          description="Import your Strava history to see your training here and match it to your plan."
          action={
            <Button variant="primary" onClick={() => onSync(true)}>
              Import history
            </Button>
          }
        />
      );
    }
    return (
      <div>
        {header}
        <Card>{body}</Card>
      </div>
    );
  }

  // ---------- List ----------

  const shownCount = Math.min(visibleCount, filtered.length);
  const summaryCells: { label: string; value: string; hint?: string }[] = [
    { label: 'This week', value: totalKmLabel(summary.week.m), hint: activityCount(summary.week.n) },
    { label: 'This month', value: totalKmLabel(summary.month.m), hint: activityCount(summary.month.n) },
    { label: 'This year', value: totalKmLabel(summary.year.m), hint: activityCount(summary.year.n) },
    {
      label: activeSport === 'all' ? 'Activities' : sportTabs.find(t => t.value === activeSport)!.label,
      value: (activeSport === 'all' ? totalCount : bySport.length).toLocaleString('en-US'),
      hint: activeSport === 'all' ? undefined : (bySport.length === 1 ? 'activity' : 'activities'),
    },
  ];
  const cellBorders = [
    'border-r border-b sm:border-b-0',
    'border-b sm:border-b-0 sm:border-r',
    'border-r',
    '',
  ];

  return (
    <div className="space-y-6">
      {header}

      {isSyncing && (
        <div role="status" className="flex items-center gap-2 text-[13px] text-ink-2 -mt-2">
          <Spinner />
          Importing activities from Strava…
        </div>
      )}

      {!isConnected && status && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-xl border border-line bg-surface px-4 py-3">
          <p className="text-sm text-ink-2">Strava is not connected, so new activities are not imported.</p>
          <Button variant="secondary" size="sm" onClick={onOpenSettings} className="self-start sm:self-auto">
            Connect Strava
          </Button>
        </div>
      )}

      <Card className="grid grid-cols-2 sm:grid-cols-4">
        {summaryCells.map((cell, i) => (
          <Stat key={cell.label} label={cell.label} value={cell.value} hint={cell.hint} className={cx('px-4 py-3 border-line', cellBorders[i])} />
        ))}
      </Card>

      {isConnected && <RecordsSection apiFetch={apiFetch} activities={activities} onSelectActivity={onSelectActivity} />}

      <div className="space-y-3">
        <div className="relative sm:max-w-xs w-full">
          <Search className="w-4 h-4 text-ink-3 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true" />
          <input
            type="search"
            value={search}
            onChange={e => changeSearch(e.target.value)}
            placeholder="Search activities"
            aria-label="Search activities"
            className={inputClass.replace('px-3', 'pl-9 pr-3')}
          />
        </div>
        <SportTabs tabs={sportTabs} value={activeSport} onChange={changeSport} />
      </div>

      {filtered.length === 0 ? (
        <div className="py-10 text-center text-sm text-ink-2">
          No activities match your filters.{' '}
          <button type="button" onClick={clearFilters} className="font-medium text-accent hover:underline">
            Clear filters
          </button>
        </div>
      ) : (
        <div className="space-y-6">
          {visibleGroups.map(group => (
            <section key={group.key} aria-label={group.label}>
              <h3 className="mb-2 px-1 text-[13px] tabular-nums">
                <span className="font-medium text-ink">{group.label}</span>
                <span className="text-ink-3">
                  {' · '}
                  {activityCount(group.items.length)}
                  {group.meters > 0 && ` · ${totalKmLabel(group.meters)}`}
                </span>
              </h3>
              <Card className="overflow-hidden">
                <ul className="divide-y divide-line">
                  {group.shown.map(activity => (
                    <li key={activity.id}>
                      <ActivityRow activity={activity} onSelect={() => onSelectActivity(activity)} />
                    </li>
                  ))}
                </ul>
              </Card>
            </section>
          ))}

          <div className="flex flex-col items-center gap-3 pt-2">
            {shownCount < filtered.length && (
              <Button variant="secondary" onClick={() => setVisibleCount(c => c + PAGE_SIZE)}>
                Show more
              </Button>
            )}
            <p className="text-xs text-ink-3 tabular-nums text-center">
              Showing {shownCount.toLocaleString('en-US')} of {filtered.length.toLocaleString('en-US')}
              {activities.length < totalCount && ` from your ${activities.length.toLocaleString('en-US')} most recent activities`}
            </p>
          </div>
        </div>
      )}
    </div>
  );
};

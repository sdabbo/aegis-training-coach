import React from 'react';
import { cx } from './ui';

// 'all', 'other' (sport types used only once) or a Strava sport type such as 'NordicSki'
export type SportFilter = string;

export interface SportTab {
  value: SportFilter;
  label: string;
  count: number;
}

const SPORT_NAMES: Record<string, string> = {
  nordicski: 'Cross-country ski',
  standuppaddling: 'Stand-up paddling',
  ebikeride: 'E-bike ride',
  emountainbikeride: 'E-mountain bike ride',
};

// "TrailRun" -> "Trail run"
export function sportName(type: string): string {
  if (SPORT_NAMES[type.toLowerCase()]) return SPORT_NAMES[type.toLowerCase()];
  const words = type.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// One tab per sport used at least twice, most used first; sports used once share an "Other" tab
export function buildSportTabs(sportTypes: string[]): { tabs: SportTab[]; frequent: Set<string> } {
  const counts = new Map<string, number>();
  for (const type of sportTypes) counts.set(type, (counts.get(type) ?? 0) + 1);
  const frequent = [...counts]
    .filter(([, n]) => n >= 2)
    .sort((a, b) => b[1] - a[1] || sportName(a[0]).localeCompare(sportName(b[0])));
  const otherCount = sportTypes.length - frequent.reduce((sum, [, n]) => sum + n, 0);
  return {
    tabs: [
      { value: 'all', label: 'All', count: sportTypes.length },
      ...frequent.map(([type, count]) => ({ value: type, label: sportName(type), count })),
      ...(otherCount > 0 ? [{ value: 'other', label: 'Other', count: otherCount }] : []),
    ],
    frequent: new Set(frequent.map(([type]) => type)),
  };
}

export function matchesSport(type: string, filter: SportFilter, frequent: Set<string>): boolean {
  if (filter === 'all') return true;
  if (filter === 'other') return !frequent.has(type);
  return type === filter;
}

// Wraps on wider screens and scrolls sideways on phones, so any number of sports fits
export const SportTabs: React.FC<{ tabs: SportTab[]; value: SportFilter; onChange: (value: SportFilter) => void }> = ({
  tabs,
  value,
  onChange,
}) => (
  <div
    role="radiogroup"
    aria-label="Sport"
    className="flex gap-1.5 overflow-x-auto sm:flex-wrap sm:overflow-visible -mx-4 px-4 sm:mx-0 sm:px-0 pb-1 sm:pb-0 [scrollbar-width:none]"
  >
    {tabs.map(tab => {
      const selected = tab.value === value;
      return (
        <button
          key={tab.value}
          type="button"
          role="radio"
          aria-checked={selected}
          onClick={() => onChange(tab.value)}
          className={cx(
            'shrink-0 inline-flex items-center gap-1.5 h-8 px-3 rounded-full border text-[13px] font-medium transition-colors',
            selected
              ? 'bg-primary text-primary-fg border-primary'
              : 'bg-surface text-ink-2 border-line hover:text-ink hover:border-line-strong'
          )}
        >
          {tab.label}
          <span className={cx('tabular-nums', selected ? 'opacity-70' : 'text-ink-3')}>{tab.count.toLocaleString('en-US')}</span>
        </button>
      );
    })}
  </div>
);

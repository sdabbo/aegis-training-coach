import React from 'react';
import { PlanSettings, PlanSuggestion } from '../types';
import { Field, SegmentedControl, cx, inputClass } from './ui';

export const WEEKDAYS_SHORT = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export const WEEKDAYS_LONG = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

const RUN_DAY_OPTIONS = ['3', '4', '5', '6', '7'].map(value => ({ value, label: value }));
const DAY_OPTIONS = WEEKDAYS_SHORT.map((label, i) => ({ value: String(i), label }));

// "5 runs a week · long run on Sunday · peak 75 km"
export function settingsSummary(settings: PlanSettings): string {
  const parts = [`${settings.runDays} runs a week`, `long run on ${WEEKDAYS_LONG[settings.longRunDay]}`];
  if (settings.noRunDays.length) parts.push(`no running on ${settings.noRunDays.map(d => WEEKDAYS_LONG[d]).join(' and ')}`);
  parts.push(`peak ${settings.peakWeeklyKm} km a week`);
  return parts.join(' · ');
}

// How the athlete wants to train: runs a week, long-run day, days they can't run and the peak volume,
// with the engine's suggestion from their history next to the peak
export const PlanSettingsFields: React.FC<{
  value: PlanSettings;
  onChange: (next: PlanSettings, changed: keyof PlanSettings) => void;
  suggestion?: PlanSuggestion | null;
}> = ({ value, onChange, suggestion }) => {
  const set = <K extends keyof PlanSettings>(key: K, next: PlanSettings[K]) => onChange({ ...value, [key]: next }, key);
  const toggleNoRunDay = (day: number) =>
    set('noRunDays', value.noRunDays.includes(day) ? value.noRunDays.filter(d => d !== day) : [...value.noRunDays, day].sort());
  const maxRunDays = 7 - value.noRunDays.length;

  let peakHint = 'The plan builds to this and holds it for the last weeks before the taper.';
  if (suggestion?.suggestedPeakKm) {
    peakHint = `Suggested ${suggestion.suggestedPeakKm} km for your goal and ${value.runDays} runs a week. You run about ${Math.round(suggestion.recentWeeklyKm ?? 0)} km a week now.`;
  }

  return (
    <div className="space-y-4">
      <div>
        <p className="text-[13px] font-medium text-ink mb-1.5">Runs a week</p>
        <SegmentedControl
          options={RUN_DAY_OPTIONS.filter(o => Number(o.value) <= maxRunDays)}
          value={String(Math.min(value.runDays, maxRunDays))}
          onChange={v => set('runDays', Number(v))}
          ariaLabel="Runs a week"
        />
      </div>

      <div>
        <p className="text-[13px] font-medium text-ink mb-1.5">Long run on</p>
        <div className="overflow-x-auto [scrollbar-width:none]">
          <SegmentedControl
            options={DAY_OPTIONS}
            value={String(value.longRunDay)}
            onChange={v => {
              const day = Number(v);
              onChange({ ...value, longRunDay: day, noRunDays: value.noRunDays.filter(d => d !== day) }, 'longRunDay');
            }}
            ariaLabel="Long-run day"
          />
        </div>
      </div>

      <fieldset>
        <legend className="block text-[13px] font-medium text-ink mb-1.5">Days you can't run</legend>
        <div className="flex flex-wrap gap-1.5">
          {WEEKDAYS_SHORT.map((label, day) => {
            const active = value.noRunDays.includes(day);
            const disabled = day === value.longRunDay;
            return (
              <button
                key={label}
                type="button"
                aria-pressed={active}
                disabled={disabled}
                onClick={() => toggleNoRunDay(day)}
                className={cx(
                  'h-8 min-w-11 px-2.5 rounded-full border text-[13px] font-medium transition-colors disabled:opacity-40',
                  active ? 'border-ink bg-primary text-primary-fg' : 'border-line bg-surface text-ink-2 hover:text-ink'
                )}
              >
                {label}
              </button>
            );
          })}
        </div>
        <p className="text-xs text-ink-3 mt-1">Regular days off. Single dates (travel, a ski week) go into the plan's days off.</p>
      </fieldset>

      <Field label="Peak weekly volume (km)" hint={peakHint}>
        <input
          type="number"
          inputMode="numeric"
          min={10}
          max={250}
          value={value.peakWeeklyKm || ''}
          onChange={e => set('peakWeeklyKm', Number(e.target.value))}
          className={cx(inputClass, 'w-28 tabular-nums')}
        />
      </Field>
      {suggestion?.reachable === false && (
        <p className="text-[13px] text-warning">
          That's more than you can build up to safely from your current running before race day. The plan will stop lower.
        </p>
      )}
    </div>
  );
};

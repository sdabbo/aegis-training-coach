import React, { useState } from 'react';
import { CalendarOff, Settings2, X } from 'lucide-react';
import { FixedPeriod, PlanSettings, SportType, TrainingPlan } from '../types';
import { parseYMD } from '../lib/format';
import { Button, Card, IconButton, SectionTitle, cx, inputClass } from './ui';
import { PlanSettingsFields, settingsSummary } from './PlanSettingsFields';

type ApiFetch = (url: string, init?: RequestInit) => Promise<Response>;

export const FIXED_SPORTS: { value: SportType; label: string }[] = [
  { value: 'Rest', label: 'Away or no training' },
  { value: 'NordicSki', label: 'Cross-country skiing' },
  { value: 'Hike', label: 'Hiking' },
  { value: 'Ride', label: 'Cycling' },
  { value: 'Swim', label: 'Swimming' },
  { value: 'Walk', label: 'Walking' },
  { value: 'Workout', label: 'Other workout' },
  { value: 'Run', label: 'Running' },
];

export const fixedSportLabel = (sport: SportType) => FIXED_SPORTS.find(s => s.value === sport)?.label ?? sport;

// "23 Dec – 31 Dec 2026", or a single day
export function periodLabel(p: FixedPeriod): string {
  const fmt = (ymd: string, year: boolean) =>
    parseYMD(ymd).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', ...(year ? { year: 'numeric' } : {}) });
  return p.startDate === p.endDate ? fmt(p.startDate, true) : `${fmt(p.startDate, false)} – ${fmt(p.endDate, true)}`;
}

async function send(apiFetch: ApiFetch, url: string, method: string, body: unknown): Promise<void> {
  const res = await apiFetch(url, { method, body: JSON.stringify(body) });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'That did not work. Please try again.');
  }
}

// How the athlete trains (plans built in code); changes apply from this week on
export const PlanSettingsCard: React.FC<{ plan: TrainingPlan; apiFetch: ApiFetch; onChanged: () => void }> = ({ plan, apiFetch, onChanged }) => {
  const settings = plan.blueprint?.settings;
  const [draft, setDraft] = useState<PlanSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  if (!settings) return null;

  const save = async () => {
    if (!draft) return;
    setSaving(true);
    setError('');
    try {
      await send(apiFetch, '/api/plan/settings', 'PUT', draft);
      setDraft(null);
      onChanged();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section>
      <SectionTitle
        aside={
          !draft && (
            <button type="button" onClick={() => setDraft(settings)} className="text-[13px] text-ink-3 hover:text-ink">
              Change
            </button>
          )
        }
      >
        How you train
      </SectionTitle>
      <Card className="px-4 py-3 sm:px-5">
        {!draft ? (
          <p className="flex items-start gap-2.5 text-sm text-ink-2">
            <Settings2 className="w-4 h-4 mt-0.5 shrink-0 text-ink-3" aria-hidden="true" />
            {settingsSummary(settings)}
          </p>
        ) : (
          <div className="space-y-4 py-1">
            <PlanSettingsFields value={draft} onChange={next => setDraft(next)} />
            <p className="text-xs text-ink-3">The plan is re-planned from this week on. Finished days stay as they are.</p>
            {error && (
              <p role="alert" className="text-[13px] text-danger">
                {error}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setDraft(null)}>
                Cancel
              </Button>
              <Button variant="primary" onClick={save} loading={saving}>
                Update plan
              </Button>
            </div>
          </div>
        )}
      </Card>
    </section>
  );
};

// Days away or in another sport, added or removed at any time; the weeks around them adapt right away
export const BlockedDaysCard: React.FC<{ plan: TrainingPlan; apiFetch: ApiFetch; onChanged: () => void }> = ({ plan, apiFetch, onChanged }) => {
  const periods = [...(plan.preferences?.fixedPeriods ?? [])].sort((a, b) => a.startDate.localeCompare(b.startDate));
  const [draft, setDraft] = useState<FixedPeriod>({ sport: 'Rest', startDate: '', endDate: '', note: '' });
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const complete = Boolean(draft.startDate && draft.endDate && draft.endDate >= draft.startDate);
  const adapts = Boolean(plan.blueprint);

  const run = async (key: string, action: () => Promise<void>) => {
    setBusy(key);
    setError('');
    try {
      await action();
      onChanged();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(null);
    }
  };

  const add = () =>
    run('add', async () => {
      await send(apiFetch, '/api/plan/blocks', 'POST', { ...draft, note: draft.note?.trim() || undefined });
      setDraft(d => ({ ...d, startDate: '', endDate: '', note: '' }));
    });

  return (
    <section>
      <SectionTitle>Days off and other sports</SectionTitle>
      <Card className="px-4 py-3 sm:px-5 space-y-3">
        {periods.length > 0 ? (
          <ul className="space-y-1.5">
            {periods.map(p => (
              <li key={`${p.startDate}-${p.endDate}-${p.sport}`} className="flex items-center gap-2 rounded-lg border border-line bg-surface-2 pl-3 pr-1 py-0.5 text-[13px]">
                <span className="min-w-0 flex-1 truncate text-ink">
                  {fixedSportLabel(p.sport)}
                  <span className="text-ink-2 tabular-nums"> · {periodLabel(p)}</span>
                  {p.note && <span className="text-ink-3"> · {p.note}</span>}
                </span>
                <IconButton
                  label={`Remove ${fixedSportLabel(p.sport)} ${periodLabel(p)}`}
                  size="sm"
                  disabled={busy !== null}
                  onClick={() => run(p.startDate, () => send(apiFetch, '/api/plan/blocks', 'DELETE', { startDate: p.startDate, endDate: p.endDate }))}
                >
                  <X className="w-4 h-4" />
                </IconButton>
              </li>
            ))}
          </ul>
        ) : (
          <p className="flex items-start gap-2.5 text-sm text-ink-2">
            <CalendarOff className="w-4 h-4 mt-0.5 shrink-0 text-ink-3" aria-hidden="true" />
            Travel, a ski week or days you know you can't run.{' '}
            {adapts ? 'The weeks around them are re-planned right away.' : 'Those days are set; the rest of the week stays.'}
          </p>
        )}

        <div className="grid grid-cols-2 gap-2">
          <select
            aria-label="What you do on these days"
            value={draft.sport}
            onChange={e => setDraft(d => ({ ...d, sport: e.target.value as SportType }))}
            className={cx(inputClass, 'col-span-2')}
          >
            {FIXED_SPORTS.map(sport => (
              <option key={sport.value} value={sport.value}>
                {sport.label}
              </option>
            ))}
          </select>
          <input
            type="date"
            aria-label="First day"
            value={draft.startDate}
            min={plan.startDate}
            max={plan.endDate}
            onChange={e => setDraft(d => ({ ...d, startDate: e.target.value, endDate: !d.endDate || d.endDate < e.target.value ? e.target.value : d.endDate }))}
            className={inputClass}
          />
          <input
            type="date"
            aria-label="Last day"
            value={draft.endDate}
            min={draft.startDate || plan.startDate}
            max={plan.endDate}
            onChange={e => setDraft(d => ({ ...d, endDate: e.target.value }))}
            className={inputClass}
          />
          <input
            type="text"
            aria-label="Note"
            placeholder="Note, e.g. ski holiday (optional)"
            value={draft.note ?? ''}
            onChange={e => setDraft(d => ({ ...d, note: e.target.value }))}
            className={cx(inputClass, 'col-span-2 sm:col-span-1')}
          />
          <Button variant="secondary" onClick={add} disabled={!complete || busy !== null} loading={busy === 'add'} className="col-span-2 sm:col-span-1">
            Add days
          </Button>
        </div>
        {error && (
          <p role="alert" className="text-[13px] text-danger">
            {error}
          </p>
        )}
        <p className="text-xs text-ink-3">Or tell the coach, e.g. "I'm skiing from 23 to 27 December".</p>
      </Card>
    </section>
  );
};

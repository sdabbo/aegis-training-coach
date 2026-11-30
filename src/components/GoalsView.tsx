import React, { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { Flag, Plus, Trash2, TriangleAlert, X } from 'lucide-react';
import { FixedPeriod, Goal, PlanBuildStatus, PlanSettings, PlanSuggestion, SportType, TrainingPlan } from '../types';
import { PlanSettingsFields } from './PlanSettingsFields';
import { FIXED_SPORTS, fixedSportLabel, periodLabel } from './PlanSetup';
import { daysUntil, parseYMD } from '../lib/format';
import { Badge, Button, Card, EmptyState, Field, IconButton, Modal, PageHeader, Spinner, cx, inputClass, textareaClass } from './ui';
import { PredictionData, STATUS, formatRaceTime } from './PredictionSection';

// Typical finish times, used to prefill the target until the athlete enters their own
const DEFAULT_TARGET_TIMES: Partial<Record<Goal['eventType'], string>> = {
  marathon: '03:30:00',
  half_marathon: '01:45:00',
  '10k': '00:50:00',
  '5k': '00:25:00',
  triathlon_70_3: '05:30:00',
  gran_fondo: '05:00:00',
  ultra: '06:00:00',
};

const EVENT_LABELS: Record<Goal['eventType'], string> = {
  marathon: 'Marathon',
  half_marathon: 'Half marathon',
  '10k': '10K',
  '5k': '5K',
  triathlon_70_3: '70.3 triathlon',
  gran_fondo: 'Gran fondo',
  ultra: 'Ultra',
  custom: 'Custom',
};

const PRIORITY_LABELS: Record<Goal['priority'], string> = {
  A: 'Main race',
  B: 'Tune-up',
  C: 'Training race',
};

const LEVEL_LABELS: Record<Goal['currentFitnessLevel'], string> = {
  beginner: 'Beginner (15–30 km/week)',
  intermediate: 'Intermediate (35–60 km/week)',
  advanced: 'Advanced (60–90 km/week)',
  elite: 'Elite (90+ km/week)',
};

const PLAN_LENGTHS = [6, 8, 12, 16];

// Goals the plan engine builds plans for; the rest are written by the AI
const ENGINE_EVENTS: Goal['eventType'][] = ['5k', '10k', 'half_marathon', 'marathon'];

export interface PlanRequest {
  customWeeks?: number;
  focusNote?: string;
  fixedPeriods?: FixedPeriod[];
  settings?: PlanSettings;
}

function shortDate(ymd: string): string {
  return parseYMD(ymd).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}


// ---------- Local helpers ----------

// Days until race day, or null when the stored date can't be read
function raceDaysAway(ymd: string): number | null {
  const days = daysUntil(ymd.slice(0, 10));
  return Number.isFinite(days) ? days : null;
}

function formatRaceDate(ymd: string): string {
  const date = parseYMD(ymd.slice(0, 10));
  if (Number.isNaN(date.getTime())) return ymd;
  return date.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
}

function countdownLabel(days: number): string {
  if (days < 0) return 'passed';
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  if (days < 14) return `in ${days} days`;
  return `in ${Math.round(days / 7)} weeks`;
}

// "03:30:00" -> "3:30:00", "00:25:00" -> "25:00"; anything else is shown as entered
function formatTargetTime(value: string): string {
  const match = value.trim().match(/^(\d{1,2}):(\d{2}):(\d{2})$/);
  if (!match) return value.trim();
  const [, h, m, s] = match;
  return Number(h) > 0 ? `${Number(h)}:${m}:${s}` : `${Number(m)}:${s}`;
}

// Upcoming races soonest first, then past races most recent first
function sortGoals(goals: Goal[]): Goal[] {
  return [...goals].sort((a, b) => {
    const da = raceDaysAway(a.targetDate) ?? Infinity;
    const db = raceDaysAway(b.targetDate) ?? Infinity;
    const pastA = da < 0;
    const pastB = db < 0;
    if (pastA !== pastB) return pastA ? 1 : -1;
    if (da === db) return 0;
    return pastA ? db - da : da - db;
  });
}

const Detail: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <div className="min-w-0">
    <dt className="text-xs text-ink-3">{label}</dt>
    <dd className="text-sm font-medium text-ink tabular-nums mt-0.5">{children}</dd>
  </div>
);

const BuildingStatus: React.FC<{ build: PlanBuildStatus; className?: string }> = ({ build, className }) => (
  <div role="status" className={className}>
    <Spinner className="shrink-0" />
    <span>Building your {build.weeks}-week plan · {build.step}</span>
  </div>
);

// ---------- Screen ----------

interface GoalsViewProps {
  goals: Goal[];
  activePlan: TrainingPlan | null;
  // Resolves with the saved goal, or null when it could not be saved
  onAddGoal: (goal: Partial<Goal>) => Promise<Goal | null>;
  onDeleteGoal: (id: string) => Promise<void>;
  onGeneratePlan: (goalId: string, request: PlanRequest) => Promise<void>;
  planBuild?: PlanBuildStatus;
  // False while heart-rate and pace zones are still the defaults
  profileIsSet: boolean;
  onOpenSettings: () => void;
  // For race predictions per goal
  apiFetch?: (url: string, init?: RequestInit) => Promise<Response>;
  activitiesCount?: number;
}

export const GoalsView: React.FC<GoalsViewProps> = ({
  goals,
  activePlan,
  onAddGoal,
  onDeleteGoal,
  onGeneratePlan,
  planBuild,
  profileIsSet,
  onOpenSettings,
  apiFetch,
  activitiesCount,
}) => {
  const goalFormId = useId();
  const [predictions, setPredictions] = useState<PredictionData | null>(null);
  useEffect(() => {
    if (!apiFetch) return;
    let cancelled = false;
    apiFetch('/api/prediction')
      .then(res => (res.ok ? res.json() : null))
      .then(json => !cancelled && setPredictions(json))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [apiFetch, activitiesCount, goals]);
  const planFormId = useId();

  const [showAddModal, setShowAddModal] = useState(false);
  const [planGoalId, setPlanGoalId] = useState<string | null>(null);
  const [deletingGoalId, setDeletingGoalId] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  // New goal form
  const [title, setTitle] = useState('');
  const [eventType, setEventType] = useState<Goal['eventType']>('marathon');
  const [targetDate, setTargetDate] = useState('');
  const [targetTime, setTargetTime] = useState(DEFAULT_TARGET_TIMES.marathon!);
  const [targetTimeEdited, setTargetTimeEdited] = useState(false);
  const [priority, setPriority] = useState<Goal['priority']>('A');
  const [notes, setNotes] = useState('');

  // Build plan form
  // 0 = plan right up to race week
  const [customWeeks, setCustomWeeks] = useState(0);
  const [focusNote, setFocusNote] = useState('');
  const [fixedPeriods, setFixedPeriods] = useState<FixedPeriod[]>([]);
  const [draftPeriod, setDraftPeriod] = useState<FixedPeriod>({ sport: 'NordicSki', startDate: '', endDate: '' });
  const draftComplete = Boolean(draftPeriod.startDate && draftPeriod.endDate && draftPeriod.endDate >= draftPeriod.startDate);
  // Plan engine: suggestion from the athlete's history, and the settings chosen from it
  const [suggestion, setSuggestion] = useState<PlanSuggestion | null>(null);
  const [planSettings, setPlanSettings] = useState<PlanSettings | null>(null);
  const [peakEdited, setPeakEdited] = useState(false);

  // Stable callbacks: Modal re-runs its focus handling whenever onClose changes
  const openAddModal = useCallback(() => setShowAddModal(true), []);
  const closeAddModal = useCallback(() => setShowAddModal(false), []);
  const closePlanModal = useCallback(() => setPlanGoalId(null), []);

  const loadSuggestion = useCallback(
    async (goalId: string, settings?: Partial<PlanSettings>) => {
      if (!apiFetch) return null;
      const query = settings ? `&settings=${encodeURIComponent(JSON.stringify(settings))}` : '';
      const res = await apiFetch(`/api/plan/suggestion?goalId=${encodeURIComponent(goalId)}${query}`);
      return res.ok ? ((await res.json()) as PlanSuggestion) : null;
    },
    [apiFetch]
  );

  // Rebuilding starts from what the current plan was built with
  const openPlanModal = (goal: Goal) => {
    const preferences = activePlan?.goalId === goal.id ? activePlan.preferences : undefined;
    setFocusNote(preferences?.note ?? '');
    setFixedPeriods(preferences?.fixedPeriods ?? []);
    setDraftPeriod({ sport: 'NordicSki', startDate: '', endDate: '' });
    setSuggestion(null);
    setPlanSettings(null);
    setPeakEdited(Boolean(preferences?.settings?.peakWeeklyKm));
    setPlanGoalId(goal.id);
    if (ENGINE_EVENTS.includes(goal.eventType)) {
      loadSuggestion(goal.id, preferences?.settings).then(result => {
        setSuggestion(result);
        if (result?.settings) setPlanSettings(result.settings);
      });
    }
  };

  // Fewer or more run days change the suggested peak; follow it until the athlete sets their own
  const changePlanSettings = (next: PlanSettings, changed: keyof PlanSettings) => {
    setPlanSettings(next);
    if (changed === 'peakWeeklyKm') {
      setPeakEdited(true);
      return;
    }
    if (!planGoalId) return;
    const { peakWeeklyKm, ...withoutPeak } = next;
    loadSuggestion(planGoalId, peakEdited ? next : withoutPeak).then(result => {
      if (!result) return;
      setSuggestion(result);
      if (!peakEdited && result.settings) setPlanSettings(current => (current ? { ...current, peakWeeklyKm: result.settings!.peakWeeklyKm } : current));
    });
  };

  const addDraftPeriod = () => {
    if (!draftComplete) return;
    setFixedPeriods(periods => [...periods, draftPeriod]);
    setDraftPeriod(d => ({ ...d, startDate: '', endDate: '' }));
  };

  const sortedGoals = useMemo(() => sortGoals(goals), [goals]);
  const planGoal = planGoalId ? goals.find(g => g.id === planGoalId) ?? null : null;
  // Builds run on the server, so progress shows even after leaving and coming back
  const isGeneratingPlan = planBuild?.status === 'running';
  const buildingGoalId = isGeneratingPlan ? planBuild!.goalId : null;
  const buildingKnownGoal = !!buildingGoalId && goals.some(g => g.id === buildingGoalId);

  const handleEventTypeChange = (next: Goal['eventType']) => {
    setEventType(next);
    const defaultTime = DEFAULT_TARGET_TIMES[next];
    if (!targetTimeEdited && defaultTime) setTargetTime(defaultTime);
  };

  const handleCreateGoal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !targetDate) return;

    setIsSaving(true);
    try {
      const saved = await onAddGoal({
        title: title.trim(),
        eventType,
        targetDate,
        targetTime,
        currentFitnessLevel: 'intermediate',
        targetWeeklyVolumeKm: 0,
        priority,
        notes,
      });
      if (!saved) return;

      setShowAddModal(false);
      // Straight on to the plan for the main race
      if (saved.priority === 'A' && !isGeneratingPlan) openPlanModal(saved);
      setTitle('');
      setTargetDate('');
      setNotes('');
      setTargetTimeEdited(false);
      const defaultTime = DEFAULT_TARGET_TIMES[eventType];
      if (defaultTime) setTargetTime(defaultTime);
    } finally {
      setIsSaving(false);
    }
  };

  const handleDeleteGoal = async (goal: Goal) => {
    if (!confirm(`Delete "${goal.title}"?`)) return;
    setDeletingGoalId(goal.id);
    try {
      await onDeleteGoal(goal.id);
    } finally {
      setDeletingGoalId(null);
    }
  };

  const handleBuildPlan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!planGoalId || isGeneratingPlan) return;

    const goalId = planGoalId;
    setPlanGoalId(null);
    if (planUsesEngine) {
      // Days off stay as they are; they're managed on the Plan tab
      await onGeneratePlan(goalId, { focusNote, settings: planSettings ?? undefined });
      return;
    }
    // Dates filled in but not added yet still count
    const periods = draftComplete ? [...fixedPeriods, draftPeriod] : fixedPeriods;
    await onGeneratePlan(goalId, { customWeeks: customWeeks || undefined, focusNote, fixedPeriods: periods });
  };

  const planGoalDays = planGoal ? raceDaysAway(planGoal.targetDate) : null;
  const planUsesEngine = !!planGoal && ENGINE_EVENTS.includes(planGoal.eventType);
  const planGoalHasCurrentPlan = !!planGoal && activePlan?.goalId === planGoal.id;

  return (
    <div>
      <PageHeader
        title="Goals"
        description="Races you're training for. Your plan is built around one of them."
        actions={
          goals.length > 0 ? (
            <Button variant="primary" icon={<Plus className="w-4 h-4" />} onClick={openAddModal}>
              New goal
            </Button>
          ) : undefined
        }
      />

      {goals.length === 0 ? (
        <Card>
          <EmptyState
            icon={<Flag className="w-[18px] h-[18px]" />}
            title="No goals yet"
            description="Add your next race and get a training plan built around it."
            action={
              <Button variant="primary" icon={<Plus className="w-4 h-4" />} onClick={openAddModal}>
                Add a goal
              </Button>
            }
          />
        </Card>
      ) : (
        <Card className="overflow-hidden">
          {isGeneratingPlan && !buildingKnownGoal && (
            <BuildingStatus build={planBuild!} className="flex items-center gap-2 px-4 sm:px-5 py-3 border-b border-line bg-surface-2 text-[13px] text-ink-2" />
          )}

          <ul className="divide-y divide-line">
            {sortedGoals.map(goal => {
              const days = raceDaysAway(goal.targetDate);
              const isPast = days !== null && days < 0;
              const isCurrentPlan = activePlan?.goalId === goal.id;
              const isBuilding = buildingGoalId === goal.id;
              const targetTimeText = goal.targetTime ? formatTargetTime(goal.targetTime) : '';

              return (
                <li key={goal.id} className="p-4 sm:p-5">
                  <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between sm:gap-6">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <h3 className="text-[15px] font-semibold text-ink break-words min-w-0">{goal.title}</h3>
                        {isCurrentPlan && <Badge tone="accent">Current plan</Badge>}
                        <Badge>{PRIORITY_LABELS[goal.priority] ?? goal.priority}</Badge>
                      </div>
                      <p className="text-[13px] text-ink-2 mt-0.5">{EVENT_LABELS[goal.eventType] ?? goal.eventType}</p>

                      <dl className="mt-3 flex flex-wrap gap-x-8 gap-y-3">
                        <Detail label="Race day">
                          <span className={isPast ? 'text-ink-2' : undefined}>{formatRaceDate(goal.targetDate)}</span>
                          {days !== null && (
                            <span className={isPast ? 'font-normal text-ink-3' : 'font-normal text-ink-2'}>
                              {' · '}
                              {countdownLabel(days)}
                            </span>
                          )}
                        </Detail>
                        <Detail label="Target time">
                          {targetTimeText || <span className="font-normal text-ink-3">Not set</span>}
                        </Detail>
                        {(() => {
                          const prediction = predictions?.goals.find(p => p.goalId === goal.id);
                          if (!prediction) return null;
                          const status = prediction.status ? STATUS[prediction.status] : undefined;
                          return (
                            <Detail label="Predicted today">
                              <span className="inline-flex items-center gap-1.5">
                                {formatRaceTime(prediction.predictedSeconds)}
                                {status && <Badge tone={status.tone}>{status.label}</Badge>}
                              </span>
                            </Detail>
                          );
                        })()}
                        <Detail label="Peak volume">
                          {activePlan?.goalId === goal.id && activePlan.blueprint ? (
                            `${activePlan.blueprint.settings.peakWeeklyKm} km/week`
                          ) : goal.targetWeeklyVolumeKm > 0 ? (
                            `~${goal.targetWeeklyVolumeKm} km/week`
                          ) : (
                            <span className="font-normal text-ink-3">Set with the plan</span>
                          )}
                        </Detail>
                      </dl>

                      {goal.notes && (
                        <p className="mt-3 text-[13px] text-ink-2 truncate" title={goal.notes}>
                          {goal.notes}
                        </p>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <Button
                        variant={isCurrentPlan ? 'secondary' : 'primary'}
                        size="sm"
                        disabled={isGeneratingPlan}
                        onClick={() => openPlanModal(goal)}
                      >
                        {isCurrentPlan ? 'Rebuild plan' : 'Build plan'}
                      </Button>
                      <IconButton
                        label={`Delete ${goal.title}`}
                        size="sm"
                        disabled={isBuilding || deletingGoalId === goal.id}
                        onClick={() => handleDeleteGoal(goal)}
                      >
                        <Trash2 className="w-4 h-4" />
                      </IconButton>
                    </div>
                  </div>

                  {isBuilding && (
                    <BuildingStatus build={planBuild!} className="mt-4 flex items-center gap-2 rounded-lg bg-surface-2 px-3 py-2.5 text-[13px] text-ink-2" />
                  )}
                </li>
              );
            })}
          </ul>
        </Card>
      )}

      {/* New goal */}
      <Modal
        open={showAddModal}
        onClose={closeAddModal}
        title="New goal"
        footer={
          <>
            <Button variant="secondary" onClick={closeAddModal}>
              Cancel
            </Button>
            <Button variant="primary" type="submit" form={goalFormId} loading={isSaving}>
              {priority === 'A' ? 'Save and set up plan' : 'Save goal'}
            </Button>
          </>
        }
      >
        <form id={goalFormId} onSubmit={handleCreateGoal} className="grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-4">
          <Field label="Name" className="sm:col-span-2">
            <input
              type="text"
              required
              data-autofocus
              value={title}
              onChange={e => setTitle(e.target.value)}
              placeholder="e.g. Berlin Marathon"
              className={inputClass}
            />
          </Field>

          <Field label="Event">
            <select
              value={eventType}
              onChange={e => handleEventTypeChange(e.target.value as Goal['eventType'])}
              className={inputClass}
            >
              {(Object.keys(EVENT_LABELS) as Goal['eventType'][]).map(type => (
                <option key={type} value={type}>
                  {EVENT_LABELS[type]}
                </option>
              ))}
            </select>
          </Field>

          <Field label="Race date">
            <input
              type="date"
              required
              value={targetDate}
              onChange={e => setTargetDate(e.target.value)}
              className={inputClass}
            />
          </Field>

          <Field label="Target time" hint="hh:mm:ss">
            <input
              type="text"
              inputMode="numeric"
              value={targetTime}
              onChange={e => {
                setTargetTime(e.target.value);
                setTargetTimeEdited(true);
              }}
              placeholder={DEFAULT_TARGET_TIMES[eventType] ?? 'hh:mm:ss'}
              className={`${inputClass} tabular-nums`}
            />
          </Field>

          <Field label="Priority">
            <select value={priority} onChange={e => setPriority(e.target.value as Goal['priority'])} className={inputClass}>
              {(Object.keys(PRIORITY_LABELS) as Goal['priority'][]).map(p => (
                <option key={p} value={p}>
                  {PRIORITY_LABELS[p]}
                </option>
              ))}
            </select>
          </Field>

          <Field label="Notes" className="sm:col-span-2">
            <textarea
              rows={3}
              value={notes}
              onChange={e => setNotes(e.target.value)}
              placeholder="e.g. long runs on Saturday, recovering from a calf strain"
              className={textareaClass}
            />
          </Field>
        </form>
      </Modal>

      {/* Build plan */}
      <Modal
        open={!!planGoal}
        onClose={closePlanModal}
        title={planGoal ? `Plan for ${planGoal.title}` : 'Build a plan'}
        description={
          planUsesEngine
            ? suggestion?.totalWeeks && suggestion.startDate
              ? `${suggestion.totalWeeks} weeks, from ${shortDate(suggestion.startDate)} to race day on ${shortDate(planGoal!.targetDate)}. Built from your recent Strava running.`
              : 'A week-by-week plan to race day, built from your recent Strava running.'
            : 'The coach builds a week-by-week plan from your goal and recent Strava activities. It takes under a minute, and you can keep using the app meanwhile.'
        }
        footer={
          <>
            <Button variant="secondary" onClick={closePlanModal}>
              Cancel
            </Button>
            <Button
              variant="primary"
              type="submit"
              form={planFormId}
              loading={isGeneratingPlan}
              disabled={planUsesEngine && (!planSettings || suggestion?.racePassed)}
            >
              Build plan
            </Button>
          </>
        }
      >
        <form id={planFormId} onSubmit={handleBuildPlan} className="space-y-4">
          {planUsesEngine ? (
            suggestion?.racePassed ? (
              <p className="text-sm text-danger">The race date has passed. Change the goal's race date first.</p>
            ) : planSettings ? (
              <>
                <PlanSettingsFields value={planSettings} onChange={changePlanSettings} suggestion={suggestion} />
                <Field label="Anything else for the coach">
                  <textarea
                    rows={2}
                    value={focusNote}
                    onChange={e => setFocusNote(e.target.value)}
                    placeholder="e.g. a calf that gets tight on hills"
                    className={textareaClass}
                  />
                </Field>
                <p className="text-xs text-ink-3">Days off, travel or a ski week: add them on the Plan tab at any time, or tell the coach.</p>
              </>
            ) : (
              <div className="flex justify-center py-6">
                <Spinner />
              </div>
            )
          ) : (
          <>
          <Field
            label="Length"
            hint={planGoalDays !== null && planGoalDays >= 0 ? `Race day is ${countdownLabel(planGoalDays)}.` : undefined}
          >
            <select value={customWeeks} onChange={e => setCustomWeeks(Number(e.target.value))} className={inputClass}>
              <option value={0}>Until race day</option>
              {PLAN_LENGTHS.map(weeks => (
                <option key={weeks} value={weeks}>
                  {weeks} weeks
                </option>
              ))}
            </select>
          </Field>

          <Field label="Preferences">
            <textarea
              rows={3}
              value={focusNote}
              onChange={e => setFocusNote(e.target.value)}
              placeholder="e.g. 4 runs a week, rest on Mondays and Fridays"
              className={textareaClass}
            />
          </Field>

          <fieldset>
            <legend className="block text-[13px] font-medium text-ink mb-1.5">Fixed days</legend>
            {fixedPeriods.length > 0 && (
              <ul className="mb-2 space-y-1.5">
                {fixedPeriods.map((period, index) => (
                  <li
                    key={`${period.startDate}-${period.sport}-${index}`}
                    className="flex items-center gap-2 rounded-lg border border-line bg-surface-2 pl-3 pr-1 py-0.5 text-[13px]"
                  >
                    <span className="min-w-0 flex-1 truncate text-ink">
                      {fixedSportLabel(period.sport)}
                      <span className="text-ink-2 tabular-nums"> · {periodLabel(period)}</span>
                    </span>
                    <IconButton
                      label={`Remove ${fixedSportLabel(period.sport)} ${periodLabel(period)}`}
                      size="sm"
                      onClick={() => setFixedPeriods(periods => periods.filter((_, i) => i !== index))}
                    >
                      <X className="w-4 h-4" />
                    </IconButton>
                  </li>
                ))}
              </ul>
            )}
            <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] gap-2">
              <select
                aria-label="Sport on these days"
                value={draftPeriod.sport}
                onChange={e => setDraftPeriod(d => ({ ...d, sport: e.target.value as SportType }))}
                className={cx(inputClass, 'col-span-3')}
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
                value={draftPeriod.startDate}
                onChange={e =>
                  setDraftPeriod(d => ({
                    ...d,
                    startDate: e.target.value,
                    endDate: !d.endDate || d.endDate < e.target.value ? e.target.value : d.endDate,
                  }))
                }
                className={inputClass}
              />
              <input
                type="date"
                aria-label="Last day"
                value={draftPeriod.endDate}
                min={draftPeriod.startDate || undefined}
                onChange={e => setDraftPeriod(d => ({ ...d, endDate: e.target.value }))}
                className={inputClass}
              />
              <Button variant="secondary" onClick={addDraftPeriod} disabled={!draftComplete}>
                Add
              </Button>
            </div>
            <p className="text-xs text-ink-3 mt-1">Dates you've already planned, like a ski holiday. Each day gets that sport.</p>
          </fieldset>
          </>
          )}

          {!profileIsSet && (
            <p className="text-[13px] text-ink-2">
              Paces and heart rates use default zones.{' '}
              <button
                type="button"
                className="text-accent hover:underline"
                onClick={() => {
                  closePlanModal();
                  onOpenSettings();
                }}
              >
                Set your heart rate and threshold pace
              </button>{' '}
              for targets that fit you.
            </p>
          )}

          {activePlan && (
            <p className="flex items-start gap-2 text-[13px] text-ink-2">
              <TriangleAlert className="w-4 h-4 shrink-0 mt-px text-warning" />
              {planGoalHasCurrentPlan || !activePlan.goalTitle
                ? 'This replaces your current plan.'
                : `This replaces your current plan for ${activePlan.goalTitle}.`}
            </p>
          )}
        </form>
      </Modal>
    </div>
  );
};

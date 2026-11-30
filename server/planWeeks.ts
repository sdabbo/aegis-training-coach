// A plan's weeks run Monday to Sunday from week 1. An athlete can start a plan early: runs added in the week
// before week 1 (from today on) form a lead-in week numbered 0, which a plan's blueprint doesn't cover.
import type { TrainingPlan, TrainingWeek } from './types.js';

export const LEAD_IN_WEEK = 0;

// Week 1 onwards: the weeks the plan was built with
export const numberedWeeks = (plan: TrainingPlan): TrainingWeek[] => plan.weeks.filter(w => w.weekNumber >= 1);

// Monday of week 1, where the plan's week arithmetic starts
export const weekOneStart = (plan: TrainingPlan): string => numberedWeeks(plan)[0]?.startDate ?? plan.startDate;

export const weekByNumber = (plan: TrainingPlan, n: number): TrainingWeek | undefined => plan.weeks.find(w => w.weekNumber === n);

// Limits that protect the Gemini bill: per-user daily limits on coach messages and plan builds, and a
// daily budget for all Gemini calls together. Every limit can be changed in .env.
import { DatabaseSchema } from './types.js';
import { loadDailyUsage, saveDailyUsage } from './db.js';

const num = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= 0 && process.env[name] !== '' ? value : fallback;
};

export const LIMITS = {
  chatPerDay: { user: num('LIMIT_CHAT_PER_DAY', 100), guest: num('LIMIT_GUEST_CHAT_PER_DAY', 20) },
  planBuildsPerDay: { user: num('LIMIT_PLAN_BUILDS_PER_DAY', 5), guest: num('LIMIT_GUEST_PLAN_BUILDS_PER_DAY', 1) },
  // All users together. With Gemini 2.5 Flash, 2M tokens are roughly 1-3 USD depending on the input/output mix.
  geminiRequestsPerDay: num('GEMINI_DAILY_REQUEST_LIMIT', 1000),
  geminiTokensPerDay: num('GEMINI_DAILY_TOKEN_LIMIT', 2_000_000),
  maxMessageChars: 2000,
};

export class LimitError extends Error {}

// Days are counted in UTC, so all limits reset at midnight UTC
const today = () => new Date().toISOString().slice(0, 10);
export const isGuest = (userId: string) => userId.startsWith('guest-');

// ---------- Per user ----------

type Kind = 'chat' | 'planBuild';

function counts(db: DatabaseSchema) {
  if (db.usage?.date !== today()) db.usage = { date: today(), chatMessages: 0, planBuilds: 0 };
  return db.usage;
}

const limitFor = (kind: Kind, userId: string) =>
  (kind === 'chat' ? LIMITS.chatPerDay : LIMITS.planBuildsPerDay)[isGuest(userId) ? 'guest' : 'user'];

// Counts one use, or throws a LimitError when the athlete has used up today's allowance
export function useAllowance(db: DatabaseSchema, userId: string, kind: Kind): void {
  const usage = counts(db);
  const used = kind === 'chat' ? usage.chatMessages : usage.planBuilds;
  const limit = limitFor(kind, userId);
  if (used >= limit) {
    const what = kind === 'chat' ? `${limit} coach messages` : `${limit} plan ${limit === 1 ? 'build' : 'builds'}`;
    const signIn = isGuest(userId) ? ' Sign in with Google for a higher limit.' : '';
    throw new LimitError(`You've used today's ${what}. The limit resets at midnight UTC.${signIn}`);
  }
  if (kind === 'chat') usage.chatMessages++;
  else usage.planBuilds++;
}

// Gives back an allowance that was counted for something that never ran
export function refundAllowance(db: DatabaseSchema, kind: Kind): void {
  const usage = counts(db);
  if (kind === 'chat') usage.chatMessages = Math.max(0, usage.chatMessages - 1);
  else usage.planBuilds = Math.max(0, usage.planBuilds - 1);
}

export function usageSummary(db: DatabaseSchema, userId: string) {
  const usage = counts(db);
  return {
    chatMessages: { used: usage.chatMessages, limit: limitFor('chat', userId) },
    planBuilds: { used: usage.planBuilds, limit: limitFor('planBuild', userId) },
  };
}

// ---------- Whole app ----------

let daily: { date: string; requests: number; tokens: number } | null = null;
let loadingDaily: Promise<void> | null = null;

async function dailyTotals() {
  const date = today();
  if (daily?.date !== date) {
    loadingDaily ??= loadDailyUsage(date)
      .then(stored => {
        daily = { date, requests: stored?.requests ?? 0, tokens: stored?.tokens ?? 0 };
      })
      .finally(() => {
        loadingDaily = null;
      });
    await loadingDaily;
  }
  return daily!;
}

// Called before every Gemini request
export async function assertGeminiBudget(): Promise<void> {
  const totals = await dailyTotals();
  if (totals.requests >= LIMITS.geminiRequestsPerDay || totals.tokens >= LIMITS.geminiTokensPerDay) {
    throw new LimitError("The AI coach has used today's budget for the whole app. It's available again after midnight UTC.");
  }
  totals.requests++;
}

// Called after every Gemini response
export async function recordGeminiTokens(tokens: number | undefined): Promise<void> {
  const totals = await dailyTotals();
  totals.tokens += tokens ?? 0;
  saveDailyUsage(totals.date, { requests: totals.requests, tokens: totals.tokens });
}

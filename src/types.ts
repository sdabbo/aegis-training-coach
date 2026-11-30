export type SportType = 'Run' | 'Ride' | 'Swim' | 'Walk' | 'Hike' | 'NordicSki' | 'Workout' | 'Rest';

export type WorkoutIntensity = 'recovery' | 'easy' | 'aerobic' | 'tempo' | 'threshold' | 'intervals' | 'long_run' | 'race_pace' | 'rest' | 'cross';

export interface AthleteProfile {
  id: string;
  stravaAthleteId?: number;
  firstname: string;
  lastname: string;
  profileMedium?: string;
  city?: string;
  country?: string;
  restingHeartRate: number;
  maxHeartRate: number;
  thresholdPaceMinKm: string;
  profileUpdatedAt?: string; // set once the athlete has saved their own values
  preferredUnits: 'km' | 'mi';
  autoSyncDaily: boolean;
  lastSyncedAt?: string;
}

export interface StravaAuthConfig {
  clientId?: string;
  clientSecret?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  isConnected: boolean;
  connectedAt?: string;
}

export interface StravaActivity {
  id: number;
  name: string;
  type: string;
  sport_type?: string;
  distance: number; // in meters
  moving_time: number; // in seconds
  elapsed_time: number;
  total_elevation_gain: number;
  start_date: string;
  start_date_local: string;
  timezone?: string;
  average_speed: number; // m/s
  max_speed: number;
  average_heartrate?: number;
  max_heartrate?: number;
  average_cadence?: number;
  suffer_score?: number;
  matchedWorkoutId?: string;
  // The athlete chose the workout (or none) themselves
  matchLocked?: boolean;
  // What the athlete's Garmin recorded for the same activity
  garmin?: GarminActivityData;
  description?: string;
  // Strava's simplified route (encoded polyline); '' for activities without GPS, missing until fetched
  summary_polyline?: string;
  // The athlete's own rating after the session
  feedback?: ActivityFeedback;
  // Strava's tag: for runs 1 = race, 2 = long run, 3 = workout
  workout_type?: number | null;
}

// How a run compared with its planned workout (server/runAnalysis.ts)
export interface RunAnalysis {
  verdict: 'on_target' | 'harder' | 'easier' | 'mixed' | 'unplanned';
  headline: string;
  findings: string[];
  workoutTitle?: string;
  blocks?: {
    label: string;
    start: number;
    end: number;
    distanceKm: number;
    seconds: number;
    pace: string;
    targetPace?: string;
    hr?: number;
    targetHr?: string;
    offTargetSec: number;
    climbM?: number; // hill reps: metres climbed
  }[];
  drift?: { percent: number; firstHr: number; secondHr: number; firstPace: string; secondPace: string };
  aboveCeiling?: { hr: number; minutes: number; share: number };
  splits: { km: number; distanceKm: number; pace: string; hr?: number }[];
  // The watch's laps, when they are something other than the automatic laps per km
  laps?: { lap: number; distanceKm: number; seconds: number; pace: string; hr?: number }[];
}

// The thinned recording: one point per 10 s of moving time (seconds, meters, m/s, bpm)
export interface RunRecording {
  t: number[];
  d: number[];
  v: number[];
  hr?: number[];
}

export type RunAnalysisResponse =
  | { status: 'ready'; analysis: RunAnalysis; recording: RunRecording }
  | { status: 'not_a_run' | 'not_connected' | 'no_recording' }
  | { status: 'unavailable'; message: string };

export type Feeling = 'great' | 'good' | 'ok' | 'tired' | 'exhausted';

export interface ActivityFeedback {
  effort?: number; // perceived exertion, 1 (very easy) to 10 (maximal)
  feeling?: Feeling;
  note?: string;
  updatedAt: string;
}

export interface Goal {
  id: string;
  title: string;
  eventType: 'marathon' | 'half_marathon' | '10k' | '5k' | 'triathlon_70_3' | 'gran_fondo' | 'ultra' | 'custom';
  targetDate: string;
  targetTime: string;
  currentFitnessLevel: 'beginner' | 'intermediate' | 'advanced' | 'elite';
  targetWeeklyVolumeKm: number;
  priority: 'A' | 'B' | 'C';
  notes?: string;
  createdAt: string;
}

export interface PlannedWorkout {
  id: string;
  date: string; // YYYY-MM-DD
  title: string;
  sport: SportType;
  workoutType: WorkoutIntensity;
  targetDistanceKm: number;
  targetDurationMin: number;
  targetPace?: string;
  targetHrZone?: string;
  description: string;
  warmup?: string;
  mainSet?: string;
  cooldown?: string;
  coachNotes?: string;
  // The session as steps with targets from the athlete's zones (runs from structured plans)
  steps?: WorkoutStep[];
  // An easier version for a day the athlete feels tired
  ifTired?: string;
  status: 'planned' | 'completed' | 'missed' | 'swapped';
  matchedActivityId?: number;
  matchedActivityIds?: number[];
  compliance?: {
    score: number;
    summary: string;
    paceAnalysis?: string;
    distanceAccuracyPercent?: number;
  };
}

// Run intensities, from slowest: recovery jog, easy, marathon pace, threshold, intervals (VO2max), repetitions
export type StepIntensity = 'recovery' | 'easy' | 'marathon' | 'threshold' | 'interval' | 'repetition';

export interface WorkoutStep {
  kind: 'warmup' | 'work' | 'recovery' | 'cooldown' | 'steady';
  intensity: StepIntensity;
  durationMin?: number;
  distanceKm?: number;
  targetPace?: string; // filled in from the athlete's zones
  targetHr?: string;
  // Hill reps and the jog back down go by effort: no pace or heart-rate target
  terrain?: 'uphill' | 'downhill';
  repeat?: number; // with `steps`: a repeated set such as 5 x (1 km, 2 min jog)
  steps?: WorkoutStep[];
}

export interface TrainingWeek {
  weekNumber: number;
  startDate: string;
  endDate: string;
  phase: 'Base' | 'Build' | 'Peak' | 'Taper' | 'Race Week' | 'Recovery';
  focus: string;
  targetVolumeKm: number;
  workouts: PlannedWorkout[];
}

// Days the athlete has already planned, e.g. a ski holiday: every day in the range gets this sport
// ('Rest' for travel or days off). The plan builder places them on exactly these dates.
export interface FixedPeriod {
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD, inclusive
  sport: SportType;
  note?: string;
}

// What the athlete asked for when the plan was built; a rebuild keeps it unless it is changed
export interface PlanPreferences {
  note?: string;
  fixedPeriods?: FixedPeriod[];
  settings?: Partial<PlanSettings>;
}

// How the athlete trains, for plans built by the plan engine (5 km to the marathon)
export interface PlanSettings {
  runDays: number; // 3-7
  longRunDay: number; // 0 = Monday … 6 = Sunday
  noRunDays: number[];
  peakWeeklyKm: number;
}

// What the plan engine suggests for a goal (GET /api/plan/suggestion)
export interface PlanSuggestion {
  engine: boolean;
  racePassed?: boolean;
  settings?: PlanSettings;
  suggestedPeakKm?: number;
  recentWeeklyKm?: number;
  startWeeklyKm?: number;
  totalWeeks?: number;
  startDate?: string;
  raceDate?: string;
  reachable?: boolean;
}

export interface TrainingPlan {
  id: string;
  goalId: string;
  goalTitle: string;
  title: string;
  startDate: string;
  endDate: string;
  createdAt: string;
  weeks: TrainingWeek[];
  preferences?: PlanPreferences;
  // What the plan was built from, and the code checks it went through
  assessment?: AthleteAssessment;
  checks?: PlanCheck[];
  // Plans built by the plan engine; their weeks can be re-planned when settings or blocked days change
  blueprint?: { settings: PlanSettings };
}

// The athlete's starting point, worked out in code from Strava history before planning
export interface AthleteAssessment {
  // Running background over two years, and current form compared with it
  foundation: 'beginner' | 'developing' | 'established' | 'experienced';
  currentForm: 'detrained' | 'low' | 'moderate' | 'high';
  recentWeeklyRunKm: number; // average of the last 4 full weeks
  peakWeeklyRunKm: number; // highest week in two years
  longestRunKm: number; // longest run in two years
  longestRecentRunKm: number; // last 6 weeks
  runDaysPerWeek: number; // last 8 weeks
  crossTrainingHoursPerWeek: number; // other endurance sports, last 4 weeks
  longRunDay?: string; // inferred from history, e.g. "Sunday"
  fitness: number; // CTL at planning time
  summary: string;
}

// A rule the plan was checked against; fixed means code corrected the plan
export interface PlanCheck {
  rule: string;
  status: 'ok' | 'fixed' | 'warning';
  detail?: string;
}

export interface SwapRecommendation {
  id: string;
  dateDetected: string;
  completedActivityId: number;
  completedActivityName: string;
  activityDate: string;
  actualStats: {
    sport: string;
    distanceKm: number;
    durationMin: number;
    avgPace: string;
    avgHr?: number;
  };
  scheduledDate: string;
  scheduledWorkoutId: string;
  scheduledWorkoutTitle: string;
  proposedSwapDate: string;
  proposedSwapWorkoutId: string;
  proposedSwapWorkoutTitle: string;
  reason: string;
  status: 'pending' | 'accepted' | 'dismissed';
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  timestamp: string;
  // Changes the coach applied to goals or the plan while producing this reply
  // (plain strings in messages saved before actions had links)
  actions?: (string | CoachAction)[];
  // The coach's latest changes can be undone until the athlete changes the plan another way
  undoable?: boolean;
  undone?: boolean;
}

// Background plan generation, stored on the user so progress survives page reloads
export interface PlanBuildStatus {
  id: string;
  status: 'running' | 'done' | 'failed';
  goalId: string;
  goalTitle: string;
  weeks: number;
  startedAt: string;
  finishedAt?: string;
  step: string; // e.g. "Writing weeks 4–6"
  done: number; // finished steps
  total: number; // all steps
  error?: string;
  usedFallback?: boolean; // Gemini failed for some weeks and the standard generator filled them in
  preferences?: PlanPreferences;
  // Set when only some weeks are being rewritten, e.g. "Adjusting weeks 5-7"
  label?: string;
}

// A change the coach made, shown under its reply with a link to where it happened
export interface CoachAction {
  text: string;
  link?: { tab: 'plan' | 'goals'; date?: string };
}

export interface AppStatus {
  athlete: AthleteProfile;
  strava: {
    isConnected: boolean;
    hasClientId: boolean;
    hasClientSecret: boolean;
    hasAccessToken: boolean;
    connectedAt?: string;
    syncInProgress?: boolean;
    // Strava's instant updates (webhook): set up for this server, and the last one for this athlete
    webhook?: { state: 'active' | 'off' | 'elsewhere' | 'failed'; lastEventAt?: string };
    // Naming new activities on Strava: on or off, and whether the connection still needs write access
    naming?: { enabled: boolean; needsPermission: boolean };
  };
  activitiesCount: number;
  goalsCount: number;
  hasPlan: boolean;
  pendingSwapsCount: number;
  planBuild?: PlanBuildStatus;
  // Today's use of the rate-limited AI features
  usage?: {
    chatMessages: { used: number; limit: number };
    planBuilds: { used: number; limit: number };
  };
  lastSync?: {
    timestamp: string;
    activitiesFetched: number;
    newActivitiesAdded: number;
    message: string;
  };
  // Garmin Connect: this morning's readiness, when connected
  garmin?: { connected: boolean; keyRejected?: boolean; readiness?: Readiness | null };
}

// How recovered the athlete is this morning, from their Garmin (see server/garmin.ts)
export interface Readiness {
  date: string;
  level: 'good' | 'fair' | 'low';
  notes: string[];
  sleepSeconds?: number;
  sleepScore?: number;
  hrv?: number;
  hrvBaseline?: [number, number];
  hrvStatus?: string;
  restingHr?: number;
  restingHrUsual?: number;
  bodyBattery?: number;
}

export interface RecoveryDay {
  date: string;
  sleepSeconds?: number;
  sleepScore?: number;
  hrv?: number;
  hrvWeekly?: number;
  hrvStatus?: string;
  hrvBaseline?: [number, number];
  restingHr?: number;
  restingHr7d?: number;
  bodyBattery?: number;
  stress?: number;
  deepSeconds?: number;
  lightSeconds?: number;
  remSeconds?: number;
  awakeSeconds?: number;
  bedtime?: string; // local "HH:MM"
  wakeTime?: string;
}

// What the athlete's Garmin recorded for an activity
export interface GarminActivityData {
  activityId: number;
  workoutName?: string;
  aerobicEffect?: number;
  anaerobicEffect?: number;
  effectLabel?: string;
  trainingLoad?: number;
  vo2Max?: number;
  avgPower?: number;
  normPower?: number;
  cadence?: number;
  strideCm?: number;
  groundContactMs?: number;
  verticalOscillationCm?: number;
  verticalRatio?: number;
  bodyBatteryChange?: number;
}

// A named summit from OpenStreetMap
export interface Peak {
  id: number; // OpenStreetMap node id
  name: string;
  ele?: number; // meters
  lat: number;
  lon: number;
}

// A summit the athlete's routes reached, with the activities that did
export interface ClimbedPeak extends Peak {
  climbs: { activityId: number; date: string; name: string; sport: string }[];
}

// A selfie taken on a summit (see server/photos.ts)
export interface SummitPhoto {
  id: string;
  peakId: number;
  peakName: string;
  ele?: number;
  lat: number;
  lon: number;
  activityId: number;
  date: string; // YYYY-MM-DD of the climb
  createdAt: string;
}

// An activity's route for the map (from /api/map/tracks)
export interface MapTrack {
  id: number;
  name: string;
  sport: string;
  date: string; // YYYY-MM-DD, local
  distance: number; // meters
  polyline: string;
}

// A short look back at one week of training, written by the coach (see review.ts)
export interface WeeklyReview {
  weekStart: string; // Monday, YYYY-MM-DD
  createdAt: string;
  headline: string;
  summary: string;
  wins: string[];
  concerns: string[];
  nextWeek: string; // what to do with the coming week
  suggestAdjustment: boolean; // the coming weeks should be eased or changed
  dataGaps?: string;
  stats: { plannedSessions: number; doneSessions: number; plannedRunKm: number; actualRunKm: number; fitnessChange: number; form: number };
}

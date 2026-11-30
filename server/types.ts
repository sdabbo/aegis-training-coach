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
  thresholdPaceMinKm: string; // e.g. "4:30"
  profileUpdatedAt?: string; // set once the athlete has saved their own values
  preferredUnits: 'km' | 'mi';
  autoSyncDaily: boolean;
  lastSyncedAt?: string;
  // IANA time zone of the athlete's device, e.g. "Europe/Berlin", for notifications at local times
  timezone?: string;
}

export interface StravaAuthConfig {
  clientId?: string;
  clientSecret?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  isConnected: boolean;
  connectedAt?: string;
  // The permissions the athlete granted, as Strava reported them (missing for connections made before)
  scope?: string;
}

export interface StravaActivity {
  id: number;
  name: string;
  type: string;
  sport_type?: string;
  distance: number; // in meters
  moving_time: number; // in seconds
  elapsed_time: number; // in seconds
  total_elevation_gain: number; // in meters
  start_date: string; // ISO
  start_date_local: string; // ISO
  timezone?: string;
  average_speed: number; // meters / sec
  max_speed: number;
  average_heartrate?: number;
  max_heartrate?: number;
  average_cadence?: number;
  suffer_score?: number;
  matchedWorkoutId?: string;
  // The athlete chose the workout (or none) themselves, so matching leaves this activity alone
  matchLocked?: boolean;
  description?: string;
  // Strava's simplified route (encoded polyline); '' for activities without GPS, missing until fetched
  summary_polyline?: string;
  // The athlete's own rating after the session
  feedback?: ActivityFeedback;
  // Strava's tag: for runs 1 = race, 2 = long run, 3 = workout; null when untagged, missing until fetched
  workout_type?: number | null;
  // Laps and a thinned recording, fetched from Strava for runs (see runAnalysis.ts)
  detail?: RunDetail;
  // When the "how did it feel?" notification went out for this activity (see stravaWebhook.ts)
  checkInSentAt?: string;
  // When the app named the new activity on Strava (see autoName.ts), and what Strava had called it
  autoNamedAt?: string;
  nameBefore?: string;
  // Strava's id of the shoe or bike used; null when none was set
  gear_id?: string | null;
  // What the athlete's Garmin recorded for the same activity (see garmin.ts)
  garmin?: GarminActivityData;
  // Fastest stretches of the standard distances in a run (see records.ts); missing until fetched
  bestEfforts?: BestEffort[];
}

export interface BestEffort {
  meters: number; // one of RECORD_DISTANCES
  seconds: number; // elapsed time
  prRank: number | null; // 1 = the athlete's fastest ever when the run was uploaded, 2 and 3 the next
}

export interface Shoe {
  id: string;
  name: string;
  meters: number; // total on Strava, including any distance the athlete entered for it
  primary: boolean;
  retired: boolean;
}

// One point per SAMPLE_SEC of moving time (pauses removed): seconds of moving time, meters, m/s, bpm
export interface RunDetail {
  version: number;
  fetchedAt: string;
  // false when Strava has no recording (manual entries)
  hasStream: boolean;
  t: number[];
  d: number[];
  v: number[];
  hr?: number[];
  // Elevation in metres at each point
  a?: number[];
  // Laps from the watch, with their start and end as moving seconds on the same axis
  laps: { start: number; end: number; distance: number; avgSpeed: number; avgHr?: number }[];
}

// How a run compared with its planned workout, worked out in code from the recording
export interface RunAnalysis {
  verdict: 'on_target' | 'harder' | 'easier' | 'mixed' | 'unplanned';
  headline: string;
  findings: string[];
  workoutTitle?: string;
  // The hard parts of the session (reps, tempo blocks) against their targets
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
    offTargetSec: number; // seconds per km outside the target range: negative = faster, 0 = on target
    climbM?: number; // hill reps: metres climbed
  }[];
  // Aerobic decoupling: heart rate against pace in the first and second half
  drift?: { percent: number; firstHr: number; secondHr: number; firstPace: string; secondPace: string };
  // Time above the planned heart-rate ceiling on easy runs
  aboveCeiling?: { hr: number; minutes: number; share: number };
  splits: { km: number; distanceKm: number; pace: string; hr?: number }[];
  // The watch's laps, when they are something other than the automatic laps per km
  laps?: { lap: number; distanceKm: number; seconds: number; pace: string; hr?: number }[];
}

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
  targetDate: string; // YYYY-MM-DD
  targetTime: string; // HH:MM:SS or string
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
  targetPace?: string; // e.g. "5:10 - 5:25 min/km"
  targetHrZone?: string; // e.g. "Zone 2 (135 - 148 bpm)"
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
  matchedActivityIds?: number[]; // every activity counted toward this workout; matchedActivityId is the longest
  compliance?: {
    score: number; // 0 - 100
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
  startDate: string; // YYYY-MM-DD (Monday)
  endDate: string; // YYYY-MM-DD (Sunday)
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
  // Chosen when setting up the plan; defaults come from the athlete's history (see planEngine.ts)
  settings?: Partial<PlanSettings>;
}

export interface PlanSettings {
  runDays: number; // runs a week, 3-7
  longRunDay: number; // 0 = Monday … 6 = Sunday
  noRunDays: number[]; // weekdays the athlete can't run
  peakWeeklyKm: number;
}

// A session as the plan engine describes it; its steps, distance and paces are worked out in code
export type Session =
  | { type: 'easy'; km: number; strides?: number }
  | { type: 'recovery'; km: number }
  | { type: 'long'; km: number; mpKm?: number; finishKm?: number }
  | { type: 'medium_long'; km: number }
  | { type: 'threshold'; reps: number; repMin: number; recoveryMin?: number }
  | { type: 'intervals'; reps: number; repKm: number; recoveryMin?: number }
  | { type: 'reps'; reps: number; repKm: number; recoveryMin?: number }
  | { type: 'hills'; reps: number; repSec: number }
  | { type: 'steady'; minutes: number }
  | { type: 'marathon_pace'; km: number }
  | { type: 'race_pace'; km: number }
  | { type: 'tuneup'; reps: number; repKm: number }
  | { type: 'shakeout'; minutes: number };

// What a week of an engine-built plan is meant to be; rendering it into days happens again whenever days
// get blocked or the athlete changes the plan's settings
export interface WeekSpec {
  phase: TrainingWeek['phase'];
  focus: string;
  volumeKm: number; // running, not counting the race
  longRun: Extract<Session, { type: 'long' }> | null;
  mediumLongKm: number;
  quality: Session[]; // the week's key sessions, most important first
  raceDayOffset?: number;
}

export interface PlanBlueprint {
  version: 1;
  settings: PlanSettings;
  weeks: WeekSpec[];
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
  // Plans built by the engine (planEngine.ts): what each week is meant to be
  blueprint?: PlanBlueprint;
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
  activityDate: string; // Date activity occurred (YYYY-MM-DD)
  actualStats: {
    sport: string;
    distanceKm: number;
    durationMin: number;
    avgPace: string;
    avgHr?: number;
  };
  scheduledDate: string; // What was planned on that day
  scheduledWorkoutId: string;
  scheduledWorkoutTitle: string;
  proposedSwapDate: string; // What other day in the plan fits this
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

export interface DatabaseSchema {
  athlete: AthleteProfile;
  stravaAuth: StravaAuthConfig;
  activities: StravaActivity[];
  goals: Goal[];
  trainingPlan: TrainingPlan | null;
  swapRecommendations: SwapRecommendation[];
  chatMessages: ChatMessage[];
  planBuild?: PlanBuildStatus;
  // Today's use of rate-limited AI features (see usage.ts)
  usage?: { date: string; chatMessages: number; planBuilds: number };
  // State before the coach's most recent changes, for its Undo button
  coachUndo?: {
    messageId: string;
    goals: Goal[];
    trainingPlan: TrainingPlan | null;
    swapRecommendations: SwapRecommendation[];
    profile: Pick<AthleteProfile, 'maxHeartRate' | 'restingHeartRate' | 'thresholdPaceMinKm' | 'profileUpdatedAt'>;
  };
  // When routes were fetched for activities imported before routes were stored
  routesBackfilledAt?: string;
  // When Strava's race tags were fetched for activities imported before tags were stored
  tagsBackfilledAt?: string;
  weeklyReviews?: WeeklyReview[];
  // Browsers and phones that get push notifications (see push.ts)
  pushSubscriptions?: PushSubscriptionRecord[];
  notificationSettings?: NotificationSettings;
  // Local dates (YYYY-MM-DD) each kind of notification was last sent, so each goes out once
  notificationLog?: { dailyWorkout?: string; weeklyReview?: string };
  lastSyncResult?: {
    timestamp: string;
    activitiesFetched: number;
    newActivitiesAdded: number;
    message: string;
  };
  // The athlete's shoes on Strava (see records.ts); items is null when the connection may not read them
  shoes?: { fetchedAt: string; items: Shoe[] | null };
  // Planned runs sent to the athlete's intervals.icu calendar, and from there to their Garmin watch
  intervals?: IntervalsLink;
  // The athlete's Garmin Connect data: recovery, and what the watch recorded for each activity
  garmin?: GarminLink;
  // Summit selfies, newest first
  summitPhotos?: SummitPhoto[];
  // When Strava's webhook last told the server about this athlete's activities
  lastStravaEventAt?: string;
  // Naming new activities on Strava (see autoName.ts); on unless turned off
  activityNaming?: { enabled: boolean; needsPermission?: boolean };
}

export interface IntervalsLink {
  apiKey: string;
  athleteName?: string;
  connectedAt: string;
  // Whether intervals.icu uploads planned workouts to Garmin Connect (its own setting)
  garminUpload?: boolean;
  // Events on the intervals.icu calendar, by plan and workout id
  sent: Record<string, { eventId: number; hash: string; date: string }>;
  // The runs last sent; a push only happens when this changes
  fingerprint?: string;
  lastPush?: { at: string; ok: boolean; message: string };
  // intervals.icu refused the key (cleared or regenerated there)
  keyRejected?: boolean;
  // What the watch steers each step by (see intervals.ts); mixed when not chosen
  targets?: WatchTargets;
  // intervals.icu's max heart rate for runs: heart-rate targets go there as a share of it
  maxHr?: number;
}

export type WatchTargets = 'mixed' | 'heart_rate' | 'pace';

// Garmin Connect, read with the athlete's personal API key (see garmin.ts). The key never leaves the server.
export interface GarminLink {
  apiKey: string;
  connectedAt: string;
  // Bearer token the key was exchanged for, valid about a day
  token?: string;
  tokenExpiresAt?: number; // ms since epoch
  // Garmin refused the key (expired, or deleted in Garmin Connect)
  keyRejected?: boolean;
  lastSyncAt?: string;
  lastError?: string;
  // Garmin activities of the last weeks, each with the Strava activity it matched
  activities: GarminActivityRef[];
  // Sleep, HRV, resting heart rate and Body Battery per day, newest first
  days: RecoveryDay[];
  // The heart rates Garmin bases the athlete's zones on
  heartRates?: { max?: number; resting?: number; fetchedAt: string };
  // The shape of the latest answer from each endpoint, to see what Garmin sent when something is missing
  samples?: Record<string, string>;
}

export interface GarminActivityRef {
  id: number;
  start: string; // UTC, ISO
  sport?: string; // Garmin's type key, e.g. "running"
  distance?: number; // meters
  stravaId?: number;
  // The workout the watch ran was looked up (runs only)
  workoutChecked?: boolean;
  data: GarminActivityData;
}

export interface GarminActivityData {
  activityId: number;
  // The structured workout the watch ran, e.g. a planned session sent through intervals.icu
  workoutName?: string;
  aerobicEffect?: number;
  anaerobicEffect?: number;
  effectLabel?: string; // e.g. "TEMPO"
  trainingLoad?: number;
  vo2Max?: number;
  avgPower?: number;
  normPower?: number;
  cadence?: number; // steps per minute
  strideCm?: number;
  groundContactMs?: number;
  verticalOscillationCm?: number;
  verticalRatio?: number;
  bodyBatteryChange?: number;
}

// One night and morning of recovery data, by the date of waking up
export interface RecoveryDay {
  date: string;
  sleepSeconds?: number;
  sleepScore?: number;
  hrv?: number; // overnight average, ms
  hrvWeekly?: number;
  hrvStatus?: string; // Garmin's: BALANCED, UNBALANCED, LOW, POOR
  hrvBaseline?: [number, number]; // the athlete's balanced range
  restingHr?: number;
  restingHr7d?: number;
  bodyBattery?: number; // at waking, else the day's highest
  stress?: number; // average for the day
  // Sleep stages and the times of falling asleep and waking, local "HH:MM"
  deepSeconds?: number;
  lightSeconds?: number;
  remSeconds?: number;
  awakeSeconds?: number;
  bedtime?: string;
  wakeTime?: string;
  // The night's sleep was asked for (Garmin may have none)
  sleepFetched?: boolean;
}

export interface PushSubscriptionRecord {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  createdAt: string;
  device?: string; // e.g. "iPhone" or "Chrome on Mac", to tell devices apart in Settings
}

export interface NotificationSettings {
  dailyWorkout: boolean; // today's workout, in the morning
  weeklyReview: boolean; // last week's review, on Monday mornings
  checkIn: boolean; // right after a run: how it went against the plan, and how it felt
  hour: number; // local hour for both, 5-11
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

// A selfie the athlete took on a summit. The images are stored apart from the athlete's data (see
// storage.ts); the summit's details are kept here so the photo stays on the map if the activity goes.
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

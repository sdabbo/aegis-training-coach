import React, { useState, useEffect, useCallback, useMemo, useRef, lazy, Suspense } from 'react';
import { User, onAuthStateChanged } from 'firebase/auth';
import { auth, loginWithGoogle, logoutUser } from './firebase';
import { Navbar } from './components/Navbar';
import { AppTab, MapMode, tabPath, tabTitle, useRouter } from './lib/router';
import { activityYMD, toYMD } from './lib/format';
import { chatAsText } from './lib/chatExport';
import { hideSplash } from './lib/splash';
import { PlanView } from './components/PlanView';
import type { StreamingReply } from './components/AICoachChat';
// Loaded when first opened; the coach screen in particular pulls in the Markdown renderer
const AICoachChat = lazy(() => import('./components/AICoachChat').then(m => ({ default: m.AICoachChat })));
const GoalsView = lazy(() => import('./components/GoalsView').then(m => ({ default: m.GoalsView })));
const ActivitiesView = lazy(() => import('./components/ActivitiesView').then(m => ({ default: m.ActivitiesView })));
const MapView = lazy(() => import('./components/MapView').then(m => ({ default: m.MapView })));
const SettingsView = lazy(() => import('./components/SettingsView').then(m => ({ default: m.SettingsView })));
const SleepView = lazy(() => import('./components/SleepView').then(m => ({ default: m.SleepView })));
import { Spinner } from './components/ui';
import { WorkoutDetailModal } from './components/WorkoutDetailModal';
import { ActivityDetailModal, type FeedbackInput } from './components/ActivityDetailModal';
import { AuthScreen } from './components/AuthScreen';
import { AppStatus, TrainingPlan, PlannedWorkout, StravaActivity, Goal, SwapRecommendation, ChatMessage, CoachAction, AthleteProfile, PlanBuildStatus } from './types';
import type { PlanRequest } from './components/GoalsView';

const GUEST_MODE_KEY = 'aegis-guest-mode';
const GUEST_ID_KEY = 'aegis-guest-id';

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Storage unavailable (private mode, blocked site data): guest mode just won't survive a reload
  }
}

// Guests are identified by a random ID kept in this browser; the server accepts it in place of a sign-in
function getOrCreateGuestId(): string {
  const stored = readStorage(GUEST_ID_KEY);
  if (stored?.startsWith('guest-')) return stored;
  const id = `guest-${crypto.randomUUID()}`;
  writeStorage(GUEST_ID_KEY, id);
  return id;
}

export default function App() {
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [isAuthChecking, setIsAuthChecking] = useState(true);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [guestMode, setGuestMode] = useState(() => readStorage(GUEST_MODE_KEY) === '1');
  const [guestId] = useState(getOrCreateGuestId);
  const [guestsAllowed, setGuestsAllowed] = useState(true);
  const [authNotice, setAuthNotice] = useState<string | null>(null);

  useEffect(() => {
    fetch('/api/public-config')
      .then(res => res.json())
      .then(config => setGuestsAllowed(config.guestsAllowed !== false))
      .catch(() => {});
  }, []);

  // The page and any open activity or workout come from the address bar (see lib/router.ts)
  const { route, pathname, navigate, closeModal } = useRouter();
  const activeTab: AppTab = route?.tab ?? 'plan';
  const [status, setStatus] = useState<AppStatus | null>(null);
  const [plan, setPlan] = useState<TrainingPlan | null>(null);
  // False until the first plan request finishes, so the Plan tab doesn't flash its empty state
  const [planLoaded, setPlanLoaded] = useState(false);
  const [activities, setActivities] = useState<StravaActivity[]>([]);
  const [goals, setGoals] = useState<Goal[]>([]);
  const [swaps, setSwaps] = useState<SwapRecommendation[]>([]);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);

  // For links to activities from the coach and the map
  const activitiesById = useMemo(() => new Map(activities.map(a => [a.id, a])), [activities]);
  const findActivity = useCallback((id: number) => activitiesById.get(id), [activitiesById]);
  const allWorkouts = useMemo(() => plan?.weeks.flatMap(w => w.workouts) ?? [], [plan]);

  // Open modals, from ?activity= and ?workout= (they appear once the data has loaded after a reload)
  const selectedActivity = route?.activityId ? activitiesById.get(route.activityId) ?? null : null;
  const selectedWorkout = route?.workoutId ? allWorkouts.find(w => w.id === route.workoutId) ?? null : null;
  // The activities shown with a workout: those it counts, then the day's others not counted toward another workout
  const selectedWorkoutActivities = useMemo(() => {
    if (!selectedWorkout) return [];
    const counted = selectedWorkout.matchedActivityIds ?? (selectedWorkout.matchedActivityId != null ? [selectedWorkout.matchedActivityId] : []);
    const matched = counted.map(id => activitiesById.get(id)).filter((a): a is StravaActivity => Boolean(a));
    const others = activities.filter(
      a => activityYMD(a) === selectedWorkout.date && !counted.includes(a.id) && (!a.matchedWorkoutId || a.matchedWorkoutId === selectedWorkout.id)
    );
    return [...matched, ...others];
  }, [selectedWorkout, activities, activitiesById]);

  const setActiveTab = useCallback(
    (tab: AppTab) => {
      if (tab === activeTab && !route?.activityId && !route?.workoutId) return;
      navigate(tabPath(tab));
      window.scrollTo(0, 0);
    },
    [activeTab, route, navigate]
  );
  const openActivity = useCallback(
    (activity: StravaActivity) => navigate(`${pathname}?activity=${activity.id}`, { modal: true }),
    [navigate, pathname]
  );
  const openWorkout = useCallback(
    (workout: PlannedWorkout) => navigate(`${pathname}?workout=${encodeURIComponent(workout.id)}`, { modal: true }),
    [navigate, pathname]
  );

  // Unknown addresses go to the plan; the window title follows the page
  useEffect(() => {
    if (!route) navigate('/', { replace: true });
  }, [route, navigate]);
  useEffect(() => {
    document.title = `${tabTitle(activeTab)} · Aegis`;
  }, [activeTab]);

  const [isSyncing, setIsSyncing] = useState(false);
  const [streamingReply, setStreamingReply] = useState<StreamingReply | null>(null);
  // A reply the server is still writing without this app listening (connection lost, or the app reopened)
  const [coachReplying, setCoachReplying] = useState(false);
  const [coachInitialPrompt, setCoachInitialPrompt] = useState<string | undefined>(undefined);

  // Toast feedback
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3500);
  };

  // Calls the API as the signed-in user (Firebase ID token) or as this browser's guest
  const apiFetch = useCallback(async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    // JSON unless the caller said otherwise (summit photos have their own type, see lib/photos.ts)
    if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    if (currentUser) {
      headers.set('Authorization', `Bearer ${await currentUser.getIdToken()}`);
    } else {
      headers.set('x-guest-id', guestId);
    }
    return fetch(path, { ...init, headers });
  }, [currentUser, guestId]);

  const enterGuestMode = () => {
    setAuthNotice(null);
    writeStorage(GUEST_MODE_KEY, '1');
    setGuestMode(true);
  };

  // The splash stays until the app can show its first screen: the sign-in screen, or the plan
  useEffect(() => {
    if (!isAuthChecking && (planLoaded || (!currentUser && !guestMode))) hideSplash();
  }, [isAuthChecking, planLoaded, currentUser, guestMode]);

  // Track Firebase Auth user state
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, user => {
      setCurrentUser(user);
      setIsAuthChecking(false);
    });

    return () => unsubscribe();
  }, []);

  const fetchStatus = useCallback(async () => {
    try {
      const res = await apiFetch('/api/status');
      if (res.ok) setStatus(await res.json());
      else if (res.status === 403) {
        // Account not on the allow-list, or guest access turned off: back to the sign-in screen
        const data = await res.json().catch(() => ({}));
        setAuthNotice(data.error || 'This account cannot use the app.');
        writeStorage(GUEST_MODE_KEY, null);
        setGuestMode(false);
        if (auth.currentUser) await logoutUser();
      }
    } catch (e) {
      console.error('Failed to fetch status:', e);
    }
  }, [apiFetch]);

  const fetchPlan = useCallback(async () => {
    try {
      const res = await apiFetch('/api/plan');
      if (res.ok) setPlan(await res.json());
    } catch (e) {
      console.error('Failed to fetch plan:', e);
    } finally {
      setPlanLoaded(true);
    }
  }, [apiFetch]);

  const fetchActivities = useCallback(async () => {
    try {
      const res = await apiFetch('/api/activities?limit=5000');
      if (res.ok) {
        const data = await res.json();
        setActivities(data.activities || []);
      }
    } catch (e) {
      console.error('Failed to fetch activities:', e);
    }
  }, [apiFetch]);

  const fetchGoals = useCallback(async () => {
    try {
      const res = await apiFetch('/api/goals');
      if (res.ok) setGoals(await res.json());
    } catch (e) {
      console.error('Failed to fetch goals:', e);
    }
  }, [apiFetch]);

  const fetchSwaps = useCallback(async () => {
    try {
      const res = await apiFetch('/api/swaps');
      if (res.ok) setSwaps(await res.json());
    } catch (e) {
      console.error('Failed to fetch swaps:', e);
    }
  }, [apiFetch]);

  // Also tells whether the coach is still writing a reply, e.g. one whose connection was lost
  const fetchChatMessages = useCallback(async (): Promise<{ messages: ChatMessage[]; replying: boolean } | null> => {
    try {
      const res = await apiFetch('/api/chat/messages');
      if (!res.ok) return null;
      const messages: ChatMessage[] = await res.json();
      const replying = res.headers.get('X-Coach-Replying') === '1';
      setChatMessages(messages);
      setCoachReplying(replying);
      return { messages, replying };
    } catch (e) {
      console.error('Failed to fetch chat messages:', e);
      return null;
    }
  }, [apiFetch]);

  const refreshAll = useCallback(
    () => Promise.all([fetchStatus(), fetchPlan(), fetchActivities(), fetchGoals(), fetchSwaps(), fetchChatMessages()]),
    [fetchStatus, fetchPlan, fetchActivities, fetchGoals, fetchSwaps, fetchChatMessages]
  );

  useEffect(() => {
    if (currentUser || guestMode) {
      refreshAll();
    }
  }, [currentUser, guestMode, refreshAll]);

  // Strava tells the server about new runs while the app sits in the background (see
  // server/stravaWebhook.ts): coming back to it loads them
  const lastRefreshRef = useRef(0);
  useEffect(() => {
    if (!currentUser && !guestMode) return;
    lastRefreshRef.current = Date.now();
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || Date.now() - lastRefreshRef.current < 30_000) return;
      lastRefreshRef.current = Date.now();
      refreshAll();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [currentUser, guestMode, refreshAll]);

  // A tapped notification routes the open app window (see public/sw.js). The activity it opens may have
  // arrived from Strava since the app last loaded its data.
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === 'open' && typeof event.data.path === 'string' && event.data.path.startsWith('/')) {
        navigate(event.data.path);
        const id = Number(new URL(event.data.path, window.location.origin).searchParams.get('activity'));
        if (id && !activitiesById.has(id)) refreshAll();
      }
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, [navigate, activitiesById, refreshAll]);

  // Strava imports and plan builds run on the server; poll the status while either is running
  const syncInProgress = Boolean(status?.strava?.syncInProgress);
  const planBuild = status?.planBuild;
  const planBuilding = planBuild?.status === 'running';
  const wasSyncingRef = useRef(false);
  const watchedBuildRef = useRef<string | null>(null);
  useEffect(() => {
    if (syncInProgress || planBuilding) {
      const timer = setTimeout(fetchStatus, 2000);
      return () => clearTimeout(timer);
    }
  }, [syncInProgress, planBuilding, status, fetchStatus]);

  useEffect(() => {
    if (syncInProgress) {
      wasSyncingRef.current = true;
    } else if (wasSyncingRef.current) {
      wasSyncingRef.current = false;
      refreshAll();
      // Syncs started in the background (opening the app, a full import) only speak up when they found something
      if (status?.lastSync?.message && status.lastSync.newActivitiesAdded > 0) showToast(status.lastSync.message);
    }
  }, [syncInProgress, status, refreshAll]);

  useEffect(() => {
    if (!planBuild) return;
    if (planBuild.status === 'running') {
      watchedBuildRef.current = planBuild.id;
    } else if (watchedBuildRef.current === planBuild.id) {
      watchedBuildRef.current = null;
      refreshAll();
      if (planBuild.status === 'done') {
        showToast(planBuild.label
          ? 'The next weeks of your plan are updated.'
          : planBuild.usedFallback
            ? 'Your plan is ready. Some weeks use a standard template because the AI didn’t respond.'
            : 'Your training plan is ready.');
      } else if (planBuild.error) {
        showToast(planBuild.error);
      }
    }
  }, [planBuild, refreshAll]);

  // Listen for OAuth success message from Strava callback popup
  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const origin = event.origin;
      if (!origin.endsWith('.run.app') && !origin.includes('localhost') && !origin.includes('127.0.0.1')) {
        return;
      }
      if (event.data?.type === 'OAUTH_AUTH_SUCCESS') {
        showToast('Strava connected. Importing your activities…');
        refreshAll();
      }
    };
    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [refreshAll]);

  // Google Login action
  const handleGoogleLogin = async () => {
    setAuthNotice(null);
    setIsLoggingIn(true);
    try {
      await loginWithGoogle();
      showToast('Signed in.');
    } catch (err: any) {
      console.error('Login error:', err);
      alert(err.message || 'Failed to sign in with Google.');
    } finally {
      setIsLoggingIn(false);
    }
  };

  // Logout action
  const handleLogout = async () => {
    try {
      await logoutUser();
      writeStorage(GUEST_MODE_KEY, null);
      setGuestMode(false);
      setStatus(null);
      setPlan(null);
      setActivities([]);
      setGoals([]);
      setSwaps([]);
      setChatMessages([]);
      showToast('Signed out successfully.');
    } catch (err: any) {
      console.error('Logout error:', err);
    }
  };

  // Strava sync action
  const handleSync = async (fullSync: boolean = false) => {
    setIsSyncing(true);
    try {
      const res = await apiFetch('/api/strava/sync', {
        method: 'POST',
        body: JSON.stringify({ fullSync }),
      });
      const data = await res.json();
      if (res.ok) {
        showToast(data.message);
        refreshAll();
      } else {
        alert(data.error || 'Failed to sync with Strava.');
      }
    } catch (err: any) {
      alert(`Sync error: ${err.message}`);
    } finally {
      setIsSyncing(false);
    }
  };

  // Clear activities
  const handleClearActivities = async () => {
    if (!confirm('Remove all imported activities? You can import them again from Strava.')) return;
    try {
      const res = await apiFetch('/api/activities/clear', { method: 'POST' });
      const data = await res.json();
      if (res.ok) {
        showToast('Activities cleared.');
        refreshAll();
      }
    } catch (e: any) {
      alert(e.message);
    }
  };

  // Reset entire app state
  const handleResetApp = async () => {
    if (!confirm('Delete your training plan, goals, activities and chat history? Your Strava connection is kept.')) return;
    try {
      const res = await apiFetch('/api/reset', { method: 'POST' });
      if (res.ok) {
        showToast('Your data was reset.');
        refreshAll();
      }
    } catch (e: any) {
      alert(e.message);
    }
  };

  // Save Strava credentials
  const handleSaveStravaConfig = async (config: { clientId?: string; clientSecret?: string; accessToken?: string }) => {
    try {
      const res = await apiFetch('/api/strava/config', {
        method: 'POST',
        body: JSON.stringify(config),
      });
      const data = await res.json();
      if (res.ok) {
        showToast(data.message || 'Strava settings saved!');
        fetchStatus();
        if (config.accessToken) {
          setTimeout(refreshAll, 1500);
        }
      } else {
        alert(data.error || 'Failed to save configuration.');
      }
    } catch (err: any) {
      alert(err.message);
    }
  };

  // Accept swap recommendation
  const handleAcceptSwap = async (id: string) => {
    try {
      const res = await apiFetch(`/api/swaps/${id}/accept`, { method: 'POST' });
      const data = await res.json();
      if (res.ok) {
        showToast('Workouts swapped.');
        refreshAll();
      } else {
        alert(data.error || 'Failed to apply swap.');
      }
    } catch (e: any) {
      alert(e.message);
    }
  };

  // Dismiss swap recommendation
  const handleDismissSwap = async (id: string) => {
    try {
      const res = await apiFetch(`/api/swaps/${id}/dismiss`, { method: 'POST' });
      if (res.ok) {
        showToast('Suggestion dismissed.');
        fetchSwaps();
        fetchStatus();
      }
    } catch (e: any) {
      console.error(e);
    }
  };

  // Toggle workout status
  const handleToggleWorkoutStatus = async (workoutId: string, currentStatus: string) => {
    const nextStatus = currentStatus === 'completed' ? 'planned' : 'completed';
    try {
      const res = await apiFetch('/api/plan/workout/update', {
        method: 'POST',
        body: JSON.stringify({ workoutId, status: nextStatus }),
      });
      if (res.ok) fetchPlan();
    } catch (e) {
      console.error(e);
    }
  };

  // Ask coach from workout modal
  const handleAskCoach = (prompt: string) => {
    setCoachInitialPrompt(prompt);
    setActiveTab('coach');
  };

  // Send message to AI Coach
  const handleSendMessage = async (text: string) => {
    // Show the athlete's message right away; the server's copy replaces it on the next fetch
    setChatMessages(prev => [
      ...prev,
      { id: `pending-${Date.now()}`, role: 'user', text, timestamp: new Date().toISOString() },
    ]);
    setStreamingReply({ text: '', actions: [] });
    let changedSomething = false;
    let finished = false;
    try {
      const res = await apiFetch('/api/chat', {
        method: 'POST',
        body: JSON.stringify({ message: text }),
      });
      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}));
        showToast(data.error || 'The coach could not answer. Please try again.');
        finished = true;
        return;
      }

      // Newline-delimited JSON events: text deltas, reset, actions, and a final done
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const handleEvent = (event: any) => {
        if (event.type === 'text') setStreamingReply(r => r && { ...r, text: r.text + event.delta });
        else if (event.type === 'reset') setStreamingReply(r => r && { ...r, text: '' });
        else if (event.type === 'action') {
          changedSomething = true;
          setStreamingReply(r => r && { ...r, actions: [...r.actions, event.action] });
        } else if (event.type === 'done') finished = true;
      };
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line) handleEvent(JSON.parse(line));
        }
      }
    } catch (err) {
      // The connection dropped, e.g. while the app was in the background; the server finishes the reply
      console.warn('Coach reply stream ended early:', err);
    } finally {
      // The coach may have changed goals, the plan or started a plan build
      if (changedSomething) await refreshAll();
      const chat = await fetchChatMessages();
      if (!finished && !chat) {
        showToast('Lost the connection to the coach. Its reply shows up here once you are back online.');
      } else if (!finished && !chat!.replying) {
        // Lost without a saved reply (the message never arrived, or the server restarted): say so instead of waiting
        const [question, answer] = chat!.messages.slice(-2);
        if (question?.text !== text || answer?.role !== 'assistant') showToast('The coach could not answer. Please try again.');
      }
      setStreamingReply(null);
    }
  };

  // Picks up a reply that is still being written once it's saved, and whatever it changed
  useEffect(() => {
    if (!coachReplying) return;
    const timer = setInterval(async () => {
      const chat = await fetchChatMessages();
      if (chat && !chat.replying) refreshAll();
    }, 3000);
    return () => clearInterval(timer);
  }, [coachReplying, fetchChatMessages, refreshAll]);

  const handleUndo = async (messageId: string) => {
    const res = await apiFetch(`/api/chat/${messageId}/undo`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    showToast(res.ok ? 'Changes undone.' : data.error || 'Could not undo these changes.');
    await refreshAll();
  };

  const handleOpenAction = (action: CoachAction) => {
    if (!action.link) return;
    const workout = action.link.date ? allWorkouts.find(w => w.date === action.link!.date) : undefined;
    navigate(workout ? `${tabPath(action.link.tab)}?workout=${encodeURIComponent(workout.id)}` : tabPath(action.link.tab));
    window.scrollTo(0, 0);
  };

  const handleSaveProfile = async (profile: Pick<AthleteProfile, 'maxHeartRate' | 'restingHeartRate' | 'thresholdPaceMinKm'>) => {
    const res = await apiFetch('/api/athlete', { method: 'POST', body: JSON.stringify(profile) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not save your profile.');
    showToast('Profile saved. Upcoming workouts use the new paces and heart rates.');
    await Promise.all([fetchStatus(), fetchPlan()]);
  };

  // Clear chat
  const handleClearChat = async () => {
    await apiFetch('/api/chat', { method: 'DELETE' });
    setChatMessages([]);
  };

  // The whole conversation as a text file, e.g. to send to someone
  const handleExportChat = () => {
    const name = `aegis-coach-chat-${toYMD(new Date())}.txt`;
    const url = URL.createObjectURL(new Blob([chatAsText(chatMessages)], { type: 'text/plain;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.click();
    URL.revokeObjectURL(url);
    showToast(`Conversation saved to your downloads as ${name}.`);
  };

  // Add goal
  const handleAddGoal = async (goalData: Partial<Goal>): Promise<Goal | null> => {
    const res = await apiFetch('/api/goals', {
      method: 'POST',
      body: JSON.stringify(goalData),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      showToast(err.error || 'The goal could not be saved.');
      return null;
    }
    showToast('Goal saved.');
    fetchGoals();
    fetchStatus();
    return res.json();
  };

  // Delete goal
  const handleDeleteGoal = async (id: string) => {
    await apiFetch(`/api/goals/${id}`, { method: 'DELETE' });
    fetchGoals();
    fetchStatus();
  };

  // Rewrites the next weeks from how training went; progress shows like a plan build
  const handleAdjustPlan = async (reason: string, review?: string) => {
    const res = await apiFetch('/api/plan/adjust', { method: 'POST', body: JSON.stringify({ weeks: 3, reason, review }) });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      showToast(err.error || 'Could not adjust the plan.');
      return;
    }
    const build: PlanBuildStatus = await res.json();
    if (build.status === 'done') {
      await refreshAll();
      showToast('The next weeks of your plan are updated.');
    } else {
      await fetchStatus();
    }
  };

  // The plan as an .ics file for Google, Apple or Outlook calendars
  const handleDownloadCalendar = async () => {
    try {
      const res = await apiFetch('/api/plan/calendar.ics');
      if (!res.ok) throw new Error();
      const url = URL.createObjectURL(await res.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = 'training-plan.ics';
      link.click();
      URL.revokeObjectURL(url);
      showToast('Calendar file downloaded. Open it to add the workouts to your calendar.');
    } catch {
      showToast('Could not create the calendar file.');
    }
  };

  // The athlete says which planned workout an activity was, or none
  const handleChangeWorkout = async (activityId: number, workoutId: string | null): Promise<boolean> => {
    const res = await apiFetch(`/api/activities/${activityId}/workout`, { method: 'PUT', body: JSON.stringify({ workoutId }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast(data.error || 'Could not change the workout.');
      return false;
    }
    await Promise.all([fetchPlan(), fetchActivities(), fetchSwaps()]);
    showToast(data.workout ? `Counts as ${data.workout.title} now.` : 'No longer counted toward your plan.');
    return true;
  };

  // The athlete's check-in after an activity
  const handleSaveFeedback = async (activityId: number, feedback: FeedbackInput) => {
    const res = await apiFetch(`/api/activities/${activityId}/feedback`, { method: 'PUT', body: JSON.stringify(feedback) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast(data.error || 'Could not save your check-in.');
      throw new Error(data.error);
    }
    setActivities(list => list.map(a => (a.id === activityId ? { ...a, feedback: data.feedback ?? undefined } : a)));
  };

  // Generate AI plan
  // Starts a background build; progress arrives through the status poll
  const handleGeneratePlan = async (goalId: string, request: PlanRequest) => {
    try {
      const res = await apiFetch('/api/plan/generate', {
        method: 'POST',
        body: JSON.stringify({ goalId, ...request }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        showToast(err.error || 'Could not start building the plan.');
        return;
      }
      const build: PlanBuildStatus = await res.json();
      // Plans built in code are ready at once; AI-written ones are watched until they finish
      if (build.status === 'done') {
        await refreshAll();
        showToast('Your training plan is ready.');
      } else {
        await fetchStatus();
      }
      setActiveTab('plan');
    } catch (err: any) {
      showToast(`Could not start building the plan: ${err.message}`);
    }
  };

  // Disconnect Strava
  const handleDisconnectStrava = async () => {
    await apiFetch('/api/strava/disconnect', { method: 'POST' });
    showToast('Disconnected from Strava.');
    fetchStatus();
  };

  if (isAuthChecking) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <Spinner className="w-5 h-5" />
      </div>
    );
  }

  if (!currentUser && !guestMode) {
    return (
      <AuthScreen
        onSignInWithGoogle={handleGoogleLogin}
        isLoading={isLoggingIn}
        onContinueAsGuest={guestsAllowed ? enterGuestMode : undefined}
        notice={authNotice}
      />
    );
  }

  const isStravaConnected = Boolean(status?.strava?.isConnected);

  return (
    <div className="min-h-screen flex flex-col">
      <Navbar
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        user={currentUser ? {
          email: currentUser.email,
          displayName: currentUser.displayName,
          photoURL: currentUser.photoURL,
        } : null}
        isGuest={guestMode}
        pendingSwaps={status?.pendingSwapsCount || 0}
        canSync={isStravaConnected}
        isSyncing={isSyncing || syncInProgress}
        lastSyncedAt={status?.lastSync?.timestamp}
        onSync={() => handleSync(false)}
        onLogin={handleGoogleLogin}
        onLogout={handleLogout}
      />

      <main className="flex-1 w-full max-w-6xl mx-auto px-4 sm:px-6 pt-6 sm:pt-8 pb-24 md:pb-12">
        <Suspense
          fallback={
            <div className="flex justify-center py-24">
              <Spinner className="w-5 h-5" />
            </div>
          }
        >
        {activeTab === 'plan' && !planLoaded && (
          <div className="flex justify-center py-24">
            <Spinner className="w-5 h-5" />
          </div>
        )}

        {activeTab === 'plan' && planLoaded && (
          <PlanView
            apiFetch={apiFetch}
            readiness={status?.garmin?.readiness}
            onOpenSleep={() => setActiveTab('sleep')}
            onDownloadCalendar={handleDownloadCalendar}
            onAdjustPlan={handleAdjustPlan}
            onPlanChanged={refreshAll}
            profileKey={`${status?.athlete?.thresholdPaceMinKm}:${status?.athlete?.maxHeartRate}:${status?.athlete?.restingHeartRate}`}
            onUseThreshold={
              status?.athlete
                ? pace =>
                    handleSaveProfile({
                      maxHeartRate: status.athlete.maxHeartRate,
                      restingHeartRate: status.athlete.restingHeartRate,
                      thresholdPaceMinKm: pace,
                    })
                : undefined
            }
            plan={plan}
            planBuild={planBuild}
            activities={activities}
            swaps={swaps}
            goals={goals}
            isStravaConnected={isStravaConnected}
            onSelectWorkout={openWorkout}
            onSelectActivity={openActivity}
            onAcceptSwap={handleAcceptSwap}
            onDismissSwap={handleDismissSwap}
            onGoToGoals={() => setActiveTab('goals')}
            onAskCoach={handleAskCoach}
            onConnectStrava={() => setActiveTab('settings')}
          />
        )}

        {activeTab === 'coach' && (
          <AICoachChat
            messages={chatMessages}
            streamingReply={streamingReply}
            replying={coachReplying}
            onSendMessage={handleSendMessage}
            onClearChat={handleClearChat}
            onExportChat={handleExportChat}
            onUndo={handleUndo}
            onOpenAction={handleOpenAction}
            findActivity={findActivity}
            onOpenActivity={openActivity}
            initialPrompt={coachInitialPrompt}
          />
        )}

        {activeTab === 'goals' && (
          <GoalsView
            goals={goals}
            activePlan={plan}
            onAddGoal={handleAddGoal}
            onDeleteGoal={handleDeleteGoal}
            onGeneratePlan={handleGeneratePlan}
            planBuild={planBuild}
            profileIsSet={Boolean(status?.athlete?.profileUpdatedAt)}
            onOpenSettings={() => setActiveTab('settings')}
            apiFetch={apiFetch}
            activitiesCount={activities.length}
          />
        )}

        {activeTab === 'activities' && (
          <ActivitiesView
            activities={activities}
            status={status}
            isSyncing={isSyncing || syncInProgress}
            onSync={handleSync}
            onSelectActivity={openActivity}
            onOpenSettings={() => setActiveTab('settings')}
            apiFetch={apiFetch}
          />
        )}

        {activeTab === 'map' && (
          <MapView
            apiFetch={apiFetch}
            isStravaConnected={isStravaConnected}
            mode={route?.mapMode ?? 'heatmap'}
            onModeChange={(mode: MapMode) => navigate(tabPath('map', mode))}
            onSelectActivity={id => {
              const activity = findActivity(id);
              if (activity) openActivity(activity);
            }}
            onOpenSettings={() => setActiveTab('settings')}
          />
        )}

        {activeTab === 'sleep' && <SleepView apiFetch={apiFetch} onOpenSettings={() => setActiveTab('settings')} />}

        {activeTab === 'settings' && (
          <SettingsView
            status={status}
            activitiesCount={activities.length}
            isSyncing={isSyncing || syncInProgress}
            onSync={handleSync}
            onClearActivities={handleClearActivities}
            onResetApp={handleResetApp}
            onSaveConfig={handleSaveStravaConfig}
            onDisconnect={handleDisconnectStrava}
            onSaveProfile={handleSaveProfile}
            apiFetch={apiFetch}
            onProfileChanged={refreshAll}
            onOpenSleep={() => setActiveTab('sleep')}
          />
        )}
        </Suspense>
      </main>

      {selectedWorkout && (
        <WorkoutDetailModal
          workout={selectedWorkout}
          activities={selectedWorkoutActivities}
          onClose={closeModal}
          onToggleStatus={handleToggleWorkoutStatus}
          onAskCoach={handleAskCoach}
          onOpenActivity={openActivity}
        />
      )}

      {selectedActivity && (
        <ActivityDetailModal
          activity={selectedActivity}
          matchedWorkout={allWorkouts.find(
            w =>
              w.id === selectedActivity.matchedWorkoutId &&
              (w.matchedActivityIds ?? [w.matchedActivityId]).includes(selectedActivity.id)
          )}
          onClose={closeModal}
          onSaveFeedback={handleSaveFeedback}
          apiFetch={apiFetch}
          onChangeWorkout={plan ? handleChangeWorkout : undefined}
        />
      )}

      {toastMessage && (
        <div
          role="status"
          className="fixed z-50 left-1/2 -translate-x-1/2 bottom-20 md:bottom-6 max-w-[calc(100%-2rem)] px-4 py-2.5 rounded-lg bg-primary text-primary-fg text-sm shadow-lg"
        >
          {toastMessage}
        </div>
      )}
    </div>
  );
}

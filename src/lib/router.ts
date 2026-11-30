// Browser URLs for the app's pages, so a reload or a shared link opens the same page.
// The page is the path (/coach, /map/peaks, …); an open activity or workout is a query
// parameter on top of it (?activity=123), so it reopens over the page it was opened from.
import { useCallback, useEffect, useState } from 'react';

export type AppTab = 'plan' | 'coach' | 'goals' | 'activities' | 'map' | 'sleep' | 'settings';
export type MapMode = 'heatmap' | 'peaks';

export interface Route {
  tab: AppTab;
  mapMode: MapMode;
  activityId?: number;
  workoutId?: string;
}

const TAB_PATHS: Record<AppTab, string> = {
  plan: '/',
  coach: '/coach',
  goals: '/goals',
  activities: '/activities',
  map: '/map',
  sleep: '/sleep',
  settings: '/settings',
};

const TAB_TITLES: Record<AppTab, string> = {
  plan: 'Plan',
  coach: 'Coach',
  goals: 'Goals',
  activities: 'Activities',
  map: 'Map',
  sleep: 'Sleep',
  settings: 'Settings',
};

export function tabPath(tab: AppTab, mapMode: MapMode = 'heatmap'): string {
  return tab === 'map' && mapMode === 'peaks' ? '/map/peaks' : TAB_PATHS[tab];
}

export function tabTitle(tab: AppTab): string {
  return TAB_TITLES[tab];
}

// null for paths the app doesn't know
export function parseRoute(pathname: string, search: string): Route | null {
  const path = pathname.replace(/\/+$/, '') || '/';
  const params = new URLSearchParams(search);
  const activity = Number(params.get('activity'));
  const workout = params.get('workout');
  const extras = {
    activityId: Number.isSafeInteger(activity) && activity > 0 ? activity : undefined,
    workoutId: workout || undefined,
  };

  if (path === '/' || path === '/plan') return { tab: 'plan', mapMode: 'heatmap', ...extras };
  if (path === '/map/peaks') return { tab: 'map', mapMode: 'peaks', ...extras };
  const tab = (Object.keys(TAB_PATHS) as AppTab[]).find(t => TAB_PATHS[t] === path);
  return tab ? { tab, mapMode: 'heatmap', ...extras } : null;
}

const readLocation = () => ({ pathname: window.location.pathname, search: window.location.search });

// Modals opened by the app push a history entry marked with this, so closing them can go back
// instead of adding another entry
type HistoryState = { modal?: boolean } | null;

export function useRouter() {
  const [location, setLocation] = useState(readLocation);

  useEffect(() => {
    const onPop = () => setLocation(readLocation());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const navigate = useCallback((to: string, options: { replace?: boolean; modal?: boolean } = {}) => {
    const url = new URL(to, window.location.origin);
    if (url.pathname === window.location.pathname && url.search === window.location.search) return;
    const state: HistoryState = options.modal ? { modal: true } : null;
    if (options.replace) window.history.replaceState(state, '', url);
    else window.history.pushState(state, '', url);
    setLocation(readLocation());
  }, []);

  // Closes a modal: back to the entry it was opened from, or the same page without the parameter
  // when the modal came from a reload or a link
  const closeModal = useCallback(() => {
    if ((window.history.state as HistoryState)?.modal) {
      window.history.back();
      return;
    }
    const url = new URL(window.location.href);
    url.searchParams.delete('activity');
    url.searchParams.delete('workout');
    window.history.replaceState(null, '', url);
    setLocation(readLocation());
  }, []);

  return { route: parseRoute(location.pathname, location.search), pathname: location.pathname, navigate, closeModal };
}

// For links: lets the browser handle clicks that open a new tab or window
export function isPlainClick(e: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }): boolean {
  return e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
}

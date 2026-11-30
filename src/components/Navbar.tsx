import React, { useEffect, useRef, useState } from 'react';
import { CalendarDays, MessageCircle, Flag, Activity, Map as MapIcon, Moon, RefreshCw, Settings, LogOut, LogIn, User } from 'lucide-react';
import { cx } from './ui';
import { AppTab, isPlainClick, tabPath } from '../lib/router';

export type { AppTab };

const NAV_ITEMS: { tab: AppTab; label: string; icon: React.ReactNode }[] = [
  { tab: 'plan', label: 'Plan', icon: <CalendarDays className="w-[18px] h-[18px]" /> },
  { tab: 'coach', label: 'Coach', icon: <MessageCircle className="w-[18px] h-[18px]" /> },
  { tab: 'goals', label: 'Goals', icon: <Flag className="w-[18px] h-[18px]" /> },
  { tab: 'activities', label: 'Activities', icon: <Activity className="w-[18px] h-[18px]" /> },
  { tab: 'map', label: 'Map', icon: <MapIcon className="w-[18px] h-[18px]" /> },
];

interface NavbarProps {
  activeTab: AppTab;
  setActiveTab: (tab: AppTab) => void;
  user: { email?: string | null; displayName?: string | null; photoURL?: string | null } | null;
  isGuest: boolean;
  pendingSwaps: number;
  canSync: boolean;
  isSyncing: boolean;
  lastSyncedAt?: string;
  onSync: () => void;
  onLogin: () => void;
  onLogout: () => void;
}

export const LogoMark: React.FC<{ className?: string }> = ({ className }) => (
  <svg viewBox="0 0 32 32" className={className} aria-hidden="true">
    <rect width="32" height="32" rx="8" className="fill-primary" />
    <path
      d="M7 22.5 13.2 11l4.1 7.3 2.4-3.9L25 22.5"
      fill="none"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="stroke-primary-fg"
    />
  </svg>
);

function timeAgo(iso?: string): string {
  if (!iso) return 'Not synced yet';
  const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (minutes < 1) return 'Synced just now';
  if (minutes < 60) return `Synced ${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `Synced ${hours} h ago`;
  return `Synced ${new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`;
}

// A link to a page: plain clicks switch the page in place, others (new tab, new window) go to the browser
const TabLink: React.FC<{
  tab: AppTab;
  onNavigate: (tab: AppTab) => void;
  className?: string;
  children: React.ReactNode;
} & Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, 'href' | 'onClick'>> = ({ tab, onNavigate, children, ...rest }) => (
  <a
    href={tabPath(tab)}
    onClick={e => {
      if (!isPlainClick(e)) return;
      e.preventDefault();
      onNavigate(tab);
    }}
    {...rest}
  >
    {children}
  </a>
);

const AccountMenu: React.FC<Pick<NavbarProps, 'user' | 'isGuest' | 'onLogin' | 'onLogout' | 'setActiveTab'>> = ({
  user,
  isGuest,
  onLogin,
  onLogout,
  setActiveTab,
}) => {
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (e: PointerEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const name = user?.displayName || user?.email?.split('@')[0] || (isGuest ? 'Guest' : 'Account');
  const initial = name.charAt(0).toUpperCase();
  const choose = (action: () => void) => () => {
    setOpen(false);
    action();
  };

  const itemClass = 'w-full flex items-center gap-2.5 px-3 h-9 text-sm text-ink hover:bg-surface-2 rounded-md text-left';

  return (
    <div className="relative" ref={menuRef}>
      <button
        onClick={() => setOpen(o => !o)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Account menu"
        className="flex items-center rounded-full ring-offset-2 ring-offset-canvas hover:ring-2 hover:ring-line-strong transition"
      >
        {user?.photoURL ? (
          <img src={user.photoURL} alt="" className="w-8 h-8 rounded-full object-cover" referrerPolicy="no-referrer" />
        ) : (
          <span className="w-8 h-8 rounded-full bg-surface-3 text-ink-2 text-sm font-semibold flex items-center justify-center">
            {isGuest && !user ? <User className="w-4 h-4" /> : initial}
          </span>
        )}
      </button>

      {open && (
        <div role="menu" className="absolute right-0 mt-2 w-60 bg-surface border border-line rounded-xl shadow-lg p-1.5 z-50">
          <div className="px-3 py-2 mb-1 border-b border-line">
            <div className="text-sm font-medium text-ink truncate">{name}</div>
            <div className="text-xs text-ink-3 truncate">
              {user?.email || 'Data is stored for this browser only'}
            </div>
          </div>
          <TabLink
            tab="sleep"
            role="menuitem"
            className={itemClass}
            onNavigate={tab => {
              setOpen(false);
              setActiveTab(tab);
            }}
          >
            <Moon className="w-4 h-4 text-ink-3" />
            Sleep
          </TabLink>
          <TabLink
            tab="settings"
            role="menuitem"
            className={itemClass}
            onNavigate={tab => {
              setOpen(false);
              setActiveTab(tab);
            }}
          >
            <Settings className="w-4 h-4 text-ink-3" />
            Settings
          </TabLink>
          {isGuest && !user && (
            <button role="menuitem" className={itemClass} onClick={choose(onLogin)}>
              <LogIn className="w-4 h-4 text-ink-3" />
              Sign in with Google
            </button>
          )}
          <button role="menuitem" className={itemClass} onClick={choose(onLogout)}>
            <LogOut className="w-4 h-4 text-ink-3" />
            {user ? 'Sign out' : 'Leave guest mode'}
          </button>
        </div>
      )}
    </div>
  );
};

export const Navbar: React.FC<NavbarProps> = props => {
  const { activeTab, setActiveTab, pendingSwaps, canSync, isSyncing, lastSyncedAt, onSync } = props;

  const badge = (tab: AppTab) =>
    tab === 'plan' && pendingSwaps > 0 ? (
      <span className="min-w-4 h-4 px-1 rounded-full bg-accent text-white text-[10px] font-semibold leading-4 text-center tabular-nums">
        {pendingSwaps}
      </span>
    ) : null;

  return (
    <>
      <header className="sticky top-0 z-40 bg-canvas/85 backdrop-blur border-b border-line">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 h-14 flex items-center gap-6">
          <TabLink tab="plan" onNavigate={setActiveTab} className="flex items-center gap-2 shrink-0" aria-label="Aegis, go to plan">
            <LogoMark className="w-7 h-7" />
            <span className="text-[15px] font-semibold tracking-tight text-ink">Aegis</span>
          </TabLink>

          <nav aria-label="Main" className="hidden md:flex items-center gap-1 h-full">
            {NAV_ITEMS.map(item => {
              const active = activeTab === item.tab;
              return (
                <TabLink
                  key={item.tab}
                  tab={item.tab}
                  onNavigate={setActiveTab}
                  aria-current={active ? 'page' : undefined}
                  className={cx(
                    'relative h-full flex items-center gap-1.5 px-3 text-sm font-medium transition-colors',
                    active ? 'text-ink' : 'text-ink-2 hover:text-ink'
                  )}
                >
                  {item.label}
                  {badge(item.tab)}
                  {active && <span className="absolute left-3 right-3 -bottom-px h-0.5 rounded-full bg-ink" />}
                </TabLink>
              );
            })}
          </nav>

          <div className="ml-auto flex items-center gap-1.5">
            {canSync && (
              <button
                onClick={onSync}
                disabled={isSyncing}
                title="Sync with Strava"
                className="flex items-center gap-2 h-8 px-2.5 rounded-lg text-[13px] text-ink-2 hover:text-ink hover:bg-surface-2 transition-colors disabled:pointer-events-none"
              >
                <RefreshCw className={cx('w-4 h-4', isSyncing && 'animate-spin')} />
                <span className="hidden sm:inline">{isSyncing ? 'Syncing…' : timeAgo(lastSyncedAt)}</span>
              </button>
            )}
            <AccountMenu {...props} />
          </div>
        </div>
      </header>

      {/* Phone navigation */}
      <nav
        aria-label="Main"
        className="md:hidden fixed bottom-0 inset-x-0 z-40 bg-surface/95 backdrop-blur border-t border-line pb-[env(safe-area-inset-bottom)]"
      >
        <div className="grid grid-cols-5">
          {NAV_ITEMS.map(item => {
            const active = activeTab === item.tab;
            return (
              <TabLink
                key={item.tab}
                tab={item.tab}
                onNavigate={setActiveTab}
                aria-current={active ? 'page' : undefined}
                className={cx('relative flex flex-col items-center gap-0.5 py-2 text-[11px] font-medium', active ? 'text-ink' : 'text-ink-3')}
              >
                {item.icon}
                {item.label}
                {item.tab === 'plan' && pendingSwaps > 0 && (
                  <span className="absolute top-1.5 left-1/2 ml-2 w-2 h-2 rounded-full bg-accent" />
                )}
              </TabLink>
            );
          })}
        </div>
      </nav>
    </>
  );
};

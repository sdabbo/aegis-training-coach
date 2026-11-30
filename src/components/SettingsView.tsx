import React, { useEffect, useId, useState } from 'react';
import { Bell, Check, ChevronDown, Copy, Download, ExternalLink, RefreshCw, Share, Wand2 } from 'lucide-react';
import { AppStatus, AthleteProfile, Readiness, RecoveryDay } from '../types';
import { READINESS_LABELS, recoveryValues } from '../lib/recovery';
import { Badge, Button, Card, Field, PageHeader, SegmentedControl, Spinner, cx, inputClass } from './ui';
import {
  PushSetupError,
  canPromptInstall,
  currentSubscription,
  deviceName,
  isInstalled,
  isIos,
  onInstallChange,
  promptInstall,
  pushSupported,
  subscribeToPush,
} from '../lib/device';
import { StravaNotConfigured, openStravaAuthorization } from '../lib/strava';

interface SettingsViewProps {
  status: AppStatus | null;
  activitiesCount: number;
  isSyncing: boolean;
  onSync: (fullSync?: boolean) => Promise<void>;
  onClearActivities: () => Promise<void>;
  onResetApp: () => Promise<void>;
  onSaveConfig: (config: { clientId?: string; clientSecret?: string; accessToken?: string }) => Promise<void>;
  onDisconnect: () => Promise<void>;
  onSaveProfile: (profile: Pick<AthleteProfile, 'maxHeartRate' | 'restingHeartRate' | 'thresholdPaceMinKm'>) => Promise<void>;
  apiFetch: (path: string, init?: RequestInit) => Promise<Response>;
  // Something outside the profile form changed the profile or the plan (Garmin's heart rates): reload them
  onProfileChanged: () => void;
  onOpenSleep: () => void;
}

// ---------- Local helpers ----------

function formatSyncTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  const minutes = Math.round((Date.now() - d.getTime()) / 60000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (d.toDateString() === new Date().toDateString()) return `Today at ${time}`;
  const sameYear = d.getFullYear() === new Date().getFullYear();
  const date = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
  return `${date} at ${time}`;
}

const StravaGlyph: React.FC<{ className?: string }> = ({ className }) => (
  <svg viewBox="0 0 24 24" className={className} aria-hidden="true" fill="currentColor">
    <path d="M15.387 17.944l-2.089-4.116h-3.065L15.387 24l5.15-10.172h-3.066m-7.008-5.599l2.836 5.598h4.172L10.463 0l-7.925 15.65h4.172" />
  </svg>
);

// A settings section: title row, then rows divided by hairlines
const Section: React.FC<{ title: string; description?: string; aside?: React.ReactNode; children: React.ReactNode }> = ({
  title,
  description,
  aside,
  children,
}) => (
  <Card className="overflow-hidden">
    <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-line">
      <div className="min-w-0">
        <h2 className="text-[15px] font-semibold text-ink">{title}</h2>
        {description && <p className="text-[13px] text-ink-2 mt-0.5">{description}</p>}
      </div>
      {aside}
    </div>
    <div className="divide-y divide-line">{children}</div>
  </Card>
);

// Label and description on the left, control on the right (stacked on phones)
const Row: React.FC<{ label: React.ReactNode; description?: React.ReactNode; children?: React.ReactNode }> = ({
  label,
  description,
  children,
}) => (
  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-5 py-4">
    <div className="min-w-0">
      <div className="text-sm font-medium text-ink">{label}</div>
      {description && <div className="text-[13px] text-ink-2 mt-0.5">{description}</div>}
    </div>
    {children && <div className="flex flex-wrap items-center gap-2 shrink-0">{children}</div>}
  </div>
);

// Read-only value with a copy button
const CopyValue: React.FC<{ value: string; label: string }> = ({ value, label }) => {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    navigator.clipboard.writeText(value);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  return (
    <div className="flex items-center gap-2">
      <code className="min-w-0 flex-1 truncate h-9 leading-9 px-3 rounded-lg bg-surface-2 border border-line text-[13px] font-mono text-ink">
        {value}
      </code>
      <Button
        size="md"
        variant="secondary"
        onClick={copy}
        aria-label={`Copy ${label}`}
        icon={copied ? <Check className="w-4 h-4 text-success" /> : <Copy className="w-4 h-4 text-ink-3" />}
      >
        {copied ? 'Copied' : 'Copy'}
      </Button>
    </div>
  );
};

// ---------- View ----------

// ---------- Training profile ----------

// Same zone definitions the server uses for plans (server/zones.ts)
const HR_ZONES: [string, number, number][] = [
  ['Zone 1 · recovery', 0.5, 0.6],
  ['Zone 2 · easy', 0.6, 0.7],
  ['Zone 3 · steady', 0.7, 0.8],
  ['Zone 4 · threshold', 0.8, 0.9],
  ['Zone 5 · VO2max', 0.9, 1.0],
];
const PACE_ZONES: [string, number, number][] = [
  ['Easy', 50, 80],
  ['Long run', 40, 70],
  ['Marathon pace', 12, 22],
  ['Threshold', -5, 5],
  ['Intervals', -25, -15],
];

function parsePace(text: string): number | null {
  const match = text.match(/^\s*(\d{1,2}):(\d{2})\s*$/);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

const formatPaceSec = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}`;

const TrainingProfile: React.FC<{
  athlete: AthleteProfile | undefined;
  onSave: SettingsViewProps['onSaveProfile'];
  apiFetch: SettingsViewProps['apiFetch'];
}> = ({ athlete, onSave, apiFetch }) => {
  const [maxHr, setMaxHr] = useState('');
  const [restingHr, setRestingHr] = useState('');
  const [threshold, setThreshold] = useState('');
  const [saving, setSaving] = useState(false);
  const [estimating, setEstimating] = useState(false);
  const [message, setMessage] = useState<{ tone: 'error' | 'info'; text: string } | null>(null);

  // Start from the stored values; edits are kept until saved
  useEffect(() => {
    if (!athlete) return;
    setMaxHr(String(athlete.maxHeartRate));
    setRestingHr(String(athlete.restingHeartRate));
    setThreshold(athlete.thresholdPaceMinKm);
  }, [athlete?.maxHeartRate, athlete?.restingHeartRate, athlete?.thresholdPaceMinKm]);

  const max = Number(maxHr);
  const resting = Number(restingHr);
  const thresholdSec = parsePace(threshold);
  const valid = max >= 120 && max <= 230 && resting >= 30 && resting < max - 40 && thresholdSec !== null;
  const changed =
    !!athlete &&
    (max !== athlete.maxHeartRate || resting !== athlete.restingHeartRate || threshold.trim() !== athlete.thresholdPaceMinKm);

  const estimate = async () => {
    setEstimating(true);
    setMessage(null);
    try {
      const res = await apiFetch('/api/athlete/estimate');
      const data: { maxHeartRate?: number; thresholdPaceMinKm?: string; basis: string[] } = await res.json();
      if (data.maxHeartRate) setMaxHr(String(data.maxHeartRate));
      if (data.thresholdPaceMinKm) setThreshold(data.thresholdPaceMinKm);
      setMessage(
        data.basis.length
          ? { tone: 'info', text: `Estimated ${data.basis.join(' and ')}. Check the values, then save.` }
          : { tone: 'info', text: 'Not enough recent Strava activities with heart rate or flat runs to estimate from.' }
      );
    } catch {
      setMessage({ tone: 'error', text: 'Could not estimate from Strava.' });
    } finally {
      setEstimating(false);
    }
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!valid) return;
    setSaving(true);
    setMessage(null);
    try {
      await onSave({ maxHeartRate: max, restingHeartRate: resting, thresholdPaceMinKm: threshold.trim() });
    } catch (err: any) {
      setMessage({ tone: 'error', text: err.message });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Section
      title="Training profile"
      description="Sets the heart-rate and pace zones your plan and workout targets are based on."
      aside={athlete && !athlete.profileUpdatedAt ? <Badge tone="warning">Using defaults</Badge> : null}
    >
      <form onSubmit={save} className="px-5 py-4 space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <Field label="Max heart rate" hint="bpm">
            <input type="number" inputMode="numeric" value={maxHr} onChange={e => setMaxHr(e.target.value)} className={`${inputClass} tabular-nums`} />
          </Field>
          <Field label="Resting heart rate" hint="bpm, measured in the morning">
            <input type="number" inputMode="numeric" value={restingHr} onChange={e => setRestingHr(e.target.value)} className={`${inputClass} tabular-nums`} />
          </Field>
          <Field label="Threshold pace" hint="min:sec per km you could hold for ~1 hour">
            <input type="text" inputMode="numeric" placeholder="4:45" value={threshold} onChange={e => setThreshold(e.target.value)} className={`${inputClass} tabular-nums`} />
          </Field>
        </div>

        {valid && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-3 rounded-lg bg-surface-2 px-4 py-3 text-[13px]">
            <dl className="space-y-1">
              {HR_ZONES.map(([name, low, high]) => (
                <div key={name} className="flex justify-between gap-3">
                  <dt className="text-ink-2">{name}</dt>
                  <dd className="text-ink tabular-nums">
                    {Math.round(resting + (max - resting) * low)}–{Math.round(resting + (max - resting) * high)} bpm
                  </dd>
                </div>
              ))}
            </dl>
            <dl className="space-y-1">
              {PACE_ZONES.map(([name, fast, slow]) => (
                <div key={name} className="flex justify-between gap-3">
                  <dt className="text-ink-2">{name}</dt>
                  <dd className="text-ink tabular-nums">
                    {formatPaceSec(thresholdSec! + fast)}–{formatPaceSec(thresholdSec! + slow)} /km
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        )}

        {message && (
          <p className={cx('text-[13px]', message.tone === 'error' ? 'text-danger' : 'text-ink-2')}>{message.text}</p>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button variant="ghost" size="sm" icon={<Wand2 className="w-4 h-4" />} loading={estimating} onClick={estimate} className="-ml-2">
            Estimate from Strava
          </Button>
          <Button variant="primary" size="sm" type="submit" loading={saving} disabled={!valid || !changed}>
            Save
          </Button>
        </div>
      </form>
    </Section>
  );
};

// ---------- App and notifications ----------

interface NotificationSettings {
  dailyWorkout: boolean;
  weeklyReview: boolean;
  checkIn: boolean;
  hour: number;
}

const Switch: React.FC<{ checked: boolean; onChange: (checked: boolean) => void; label: string; disabled?: boolean }> = ({
  checked,
  onChange,
  label,
  disabled,
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    aria-label={label}
    disabled={disabled}
    onClick={() => onChange(!checked)}
    className={cx(
      'relative inline-flex h-6 w-10 shrink-0 items-center rounded-full transition-colors disabled:opacity-50',
      checked ? 'bg-accent' : 'bg-surface-3'
    )}
  >
    <span className={cx('inline-block h-5 w-5 rounded-full bg-white shadow transition-transform', checked ? 'translate-x-[18px]' : 'translate-x-0.5')} />
  </button>
);

// How check-ins reach the athlete: at once through Strava's webhook, or when the app next syncs
function checkInTiming(webhook: NonNullable<AppStatus['strava']['webhook']> | undefined): string {
  if (webhook?.state !== 'active') {
    return 'When the app next fetches from Strava: on opening it, or with the morning sync. Strava\'s instant updates are not set up for this server.';
  }
  const last = webhook.lastEventAt ? ` Last update from Strava: ${formatSyncTime(webhook.lastEventAt)}.` : '';
  return `A minute after Strava has it: how it went against the plan, and how it felt.${last}`;
}

const AppAndNotifications: React.FC<{ apiFetch: SettingsViewProps['apiFetch']; webhook?: AppStatus['strava']['webhook'] }> = ({ apiFetch, webhook }) => {
  const [installable, setInstallable] = useState(canPromptInstall);
  const [installed] = useState(isInstalled);
  const [publicKey, setPublicKey] = useState<string | null | undefined>(undefined);
  const [settings, setSettings] = useState<NotificationSettings | null>(null);
  const [devices, setDevices] = useState(0);
  const [subscribed, setSubscribed] = useState(false);
  const [permission, setPermission] = useState(() => ('Notification' in window ? Notification.permission : 'default'));
  const [busy, setBusy] = useState<null | 'install' | 'on' | 'off' | 'test'>(null);
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);

  useEffect(() => onInstallChange(() => setInstallable(canPromptInstall())), []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await apiFetch('/api/notifications');
        if (!res.ok) throw new Error();
        const data = await res.json();
        const own = await currentSubscription().catch(() => null);
        if (cancelled) return;
        setPublicKey(data.publicKey);
        setSettings(data.settings);
        setDevices(data.devices.length);
        setSubscribed(Boolean(own && data.devices.some((d: { endpoint: string }) => d.endpoint === own.endpoint)));
      } catch {
        if (!cancelled) setPublicKey(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [apiFetch]);

  // Problems on the device are logged on the server too, since a phone has no console to look at
  const report = (step: string, detail: string) =>
    apiFetch('/api/notifications/problem', { method: 'POST', body: JSON.stringify({ step, detail, device: deviceName() }) }).catch(() => {});

  const run = async (key: NonNullable<typeof busy>, action: () => Promise<void>) => {
    setBusy(key);
    setMessage('');
    setFailed(false);
    try {
      await action();
    } catch (err: any) {
      setFailed(true);
      setMessage(err.message || 'Something went wrong.');
      report(err instanceof PushSetupError ? err.step : key, err instanceof PushSetupError ? err.detail : `${err?.name}: ${err?.message}`);
    } finally {
      setBusy(null);
    }
  };

  // Sends the test notification and says whether it left the server
  const test = async () => {
    const res = await apiFetch('/api/notifications/test', { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !(data.sent > 0)) throw new Error('The test notification could not be delivered to this device. Turn notifications off and on again.');
  };

  const turnOn = () =>
    run('on', async () => {
      const subscription = await subscribeToPush(publicKey!).finally(() => setPermission(Notification.permission));
      const res = await apiFetch('/api/notifications/subscribe', {
        method: 'POST',
        body: JSON.stringify({ subscription, device: deviceName(), timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Could not turn on notifications.');
      setSubscribed(true);
      setDevices(d => d + 1);
      await test();
      setMessage('Notifications are on. A test notification is on its way.');
    });

  const turnOff = () =>
    run('off', async () => {
      const own = await currentSubscription();
      if (own) {
        await apiFetch('/api/notifications/unsubscribe', { method: 'POST', body: JSON.stringify({ endpoint: own.endpoint }) });
        await own.unsubscribe();
      }
      setSubscribed(false);
      setDevices(d => Math.max(0, d - 1));
    });

  const sendTest = () =>
    run('test', async () => {
      await test();
      setMessage('Sent. It should arrive in a few seconds.');
    });

  const change = async (next: Partial<NotificationSettings>) => {
    if (!settings) return;
    setSettings({ ...settings, ...next });
    const res = await apiFetch('/api/notifications/settings', { method: 'PUT', body: JSON.stringify(next) });
    if (res.ok) setSettings((await res.json()).settings);
  };

  const ios = isIos();
  const installRow = installed ? (
    <Row label="Installed" description="You're using Aegis as an app." />
  ) : installable ? (
    <Row label="Install Aegis" description="Open it from your home screen or dock, like any app.">
      <Button variant="secondary" size="sm" icon={<Download className="w-4 h-4" />} loading={busy === 'install'} onClick={() => run('install', async () => void (await promptInstall()))}>
        Install
      </Button>
    </Row>
  ) : (
    <Row
      label="Install Aegis"
      description={
        ios ? (
          <>
            In Safari, tap <Share className="inline w-3.5 h-3.5 -mt-0.5" aria-label="Share" /> and then <span className="text-ink">Add to Home Screen</span>.
            Notifications on iPhone need this.
          </>
        ) : (
          <>In your browser's menu, choose <span className="text-ink">Install app</span> or <span className="text-ink">Add to Home Screen</span>.</>
        )
      }
    />
  );

  let pushRow: React.ReactNode;
  if (publicKey === undefined) {
    pushRow = <Row label="Notifications on this device" description={<Spinner className="w-3.5 h-3.5" />} />;
  } else if (publicKey === null) {
    pushRow = <Row label="Notifications on this device" description="Notifications are not set up on this server." />;
  } else if (!pushSupported()) {
    pushRow = (
      <Row
        label="Notifications on this device"
        description={ios && !installed ? 'Add Aegis to your Home Screen first, then open it from there to turn on notifications.' : "This browser doesn't support notifications."}
      />
    );
  } else if (subscribed) {
    pushRow = (
      <Row label="Notifications on this device" description="On">
        <Button variant="secondary" size="sm" loading={busy === 'test'} onClick={sendTest}>
          Send a test
        </Button>
        <Button variant="ghost" size="sm" loading={busy === 'off'} onClick={turnOff}>
          Turn off
        </Button>
      </Row>
    );
  } else {
    pushRow = (
      <Row
        label="Notifications on this device"
        description={
          permission === 'denied'
            ? 'Blocked for this site. Allow notifications in your browser settings, then try again.'
            : permission === 'granted'
              ? 'Allowed, but this device isn’t signed up yet. Tap Turn on.'
              : 'Off'
        }
      >
        <Button variant="primary" size="sm" icon={<Bell className="w-4 h-4" />} loading={busy === 'on'} onClick={turnOn}>
          Turn on
        </Button>
      </Row>
    );
  }

  return (
    <Section
      title="App and notifications"
      description="Today's workout in the morning, a check-in after each run, and last week's review on Mondays."
    >
      {installRow}
      {pushRow}
      {message && (
        <p className={cx('px-5 py-3 text-[13px]', failed ? 'text-danger' : 'text-ink-2')} role={failed ? 'alert' : 'status'}>
          {message}
        </p>
      )}
      {settings && (subscribed || devices > 0) && (
        <>
          <Row label="Today's workout" description="On days with a workout, with the session and its paces.">
            <Switch label="Today's workout" checked={settings.dailyWorkout} onChange={dailyWorkout => change({ dailyWorkout })} />
          </Row>
          <Row label="Weekly review" description="On Monday mornings: how last week went and what to do with this one.">
            <Switch label="Weekly review" checked={settings.weeklyReview} onChange={weeklyReview => change({ weeklyReview })} />
          </Row>
          <Row label="After each run" description={checkInTiming(webhook)}>
            <Switch label="After each run" checked={settings.checkIn} onChange={checkIn => change({ checkIn })} />
          </Row>
          <Row
            label="Time"
            description={
              devices > 1
                ? `For today's workout and the weekly review. Notifications go to all ${devices} devices that have them on.`
                : "For today's workout and the weekly review."
            }
          >
            <select
              value={settings.hour}
              onChange={e => change({ hour: Number(e.target.value) })}
              aria-label="Time for notifications"
              className={cx(inputClass, 'w-28')}
            >
              {[5, 6, 7, 8, 9, 10, 11].map(h => (
                <option key={h} value={h}>
                  {h}:00
                </option>
              ))}
            </select>
          </Row>
        </>
      )}
    </Section>
  );
};

// ---------- Garmin watch ----------

interface IntervalsStatus {
  connected: boolean;
  aheadDays: number;
  athleteName?: string;
  garminUpload?: boolean;
  keyRejected?: boolean;
  lastPush?: { at: string; ok: boolean; message: string };
  upcoming?: number;
  targets?: WatchTargets;
}

type WatchTargets = 'mixed' | 'heart_rate' | 'pace';

const WATCH_TARGETS: { value: WatchTargets; label: string; description: string }[] = [
  {
    value: 'mixed',
    label: 'Mixed',
    description: 'Heart rate for easy and long runs, warm-ups and cool-downs; pace for tempo, intervals and reps, where heart rate reacts too slowly.',
  },
  {
    value: 'heart_rate',
    label: 'Heart rate',
    description: 'Heart rate for every step of 5 minutes or more, tempo blocks too. Shorter reps keep their pace: heart rate needs a few minutes to catch up.',
  },
  { value: 'pace', label: 'Pace', description: 'Pace for every step.' },
];

// Planned runs go to intervals.icu, which uploads the coming week to Garmin Connect (see server/intervals.ts)
// Names for new uploads on Strava: the tour or summits of a hike, the planned session of a run
const ActivityNaming: React.FC<{
  apiFetch: SettingsViewProps['apiFetch'];
  naming: NonNullable<AppStatus['strava']['naming']>;
  onAllow: () => void;
  allowing: boolean;
}> = ({ apiFetch, naming, onAllow, allowing }) => {
  const [enabled, setEnabled] = useState(naming.enabled);
  const [error, setError] = useState('');
  useEffect(() => setEnabled(naming.enabled), [naming.enabled]);

  const change = async (next: boolean) => {
    setEnabled(next);
    setError('');
    const res = await apiFetch('/api/strava/naming', { method: 'PUT', body: JSON.stringify({ enabled: next }) }).catch(() => null);
    if (!res?.ok) {
      setEnabled(!next);
      setError('The setting could not be saved.');
    }
  };

  return (
    <Row
      label="Name new activities"
      description={
        <>
          Hikes get the tour you followed or their highest summits, runs from your plan the session's name, e.g. Long run. Only new
          uploads, never older activities.
          {enabled && naming.needsPermission && (
            <span className="block mt-1 text-ink">Strava needs to allow Aegis to change activities first.</span>
          )}
          {error && <span className="block mt-1 text-danger">{error}</span>}
        </>
      }
    >
      <div className="flex items-center gap-3">
        {enabled && naming.needsPermission && (
          <Button variant="strava" size="sm" onClick={onAllow} loading={allowing}>
            Allow
          </Button>
        )}
        <Switch label="Name new activities" checked={enabled} onChange={change} />
      </div>
    </Row>
  );
};

const GarminSection: React.FC<{ apiFetch: (url: string, init?: RequestInit) => Promise<Response> }> = ({ apiFetch }) => {
  const [status, setStatus] = useState<IntervalsStatus | null>(null);
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState<'connect' | 'sync' | 'disconnect' | 'targets' | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    apiFetch('/api/intervals')
      .then(res => (res.ok ? res.json() : null))
      .then(setStatus)
      .catch(() => setStatus(null));
  }, [apiFetch]);

  const act = async (key: NonNullable<typeof busy>, url: string, init: RequestInit) => {
    setBusy(key);
    setError('');
    try {
      const res = await apiFetch(url, init);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Something went wrong.');
      setStatus(data);
      if (key === 'connect') setApiKey('');
    } catch (err: any) {
      setError(err.message || 'Something went wrong.');
    } finally {
      setBusy(null);
    }
  };

  const connect = (e: React.FormEvent) => {
    e.preventDefault();
    act('connect', '/api/intervals', { method: 'POST', body: JSON.stringify({ apiKey }) });
  };
  const disconnect = () => {
    if (!confirm('Disconnect intervals.icu? The upcoming runs Aegis put on your intervals.icu calendar are removed.')) return;
    act('disconnect', '/api/intervals', { method: 'DELETE' });
  };

  if (!status) return null;

  const keyForm = (
    <form onSubmit={connect} className="px-5 py-4 space-y-3">
      <Field label="intervals.icu API key" hint="intervals.icu → Settings → Developer Settings → API key">
        <input
          type="password"
          value={apiKey}
          onChange={e => setApiKey(e.target.value)}
          autoComplete="off"
          spellCheck={false}
          className={inputClass}
        />
      </Field>
      <div className="flex justify-end">
        <Button type="submit" variant="primary" disabled={!apiKey.trim()} loading={busy === 'connect'}>
          Connect
        </Button>
      </div>
    </form>
  );

  return (
    <Section
      title="Garmin watch"
      description="Your planned runs, with their steps and targets, on your Garmin. They go through intervals.icu, which Garmin works with."
      aside={status.connected && !status.keyRejected ? <Badge tone="success">Connected</Badge> : null}
    >
      {!status.connected ? (
        <>
          <div className="px-5 py-4 text-[13px] text-ink-2">
            <ol className="list-decimal pl-4 space-y-1">
              <li>
                Create a free account at{' '}
                <a href="https://intervals.icu" target="_blank" rel="noreferrer" className="text-accent hover:underline">
                  intervals.icu
                </a>{' '}
                and connect Garmin there (Settings → Garmin) with <span className="font-medium text-ink">Upload planned workouts</span> ticked.
              </li>
              <li>Copy your API key from Settings → Developer Settings on intervals.icu and paste it here.</li>
            </ol>
          </div>
          {keyForm}
        </>
      ) : (
        <>
          <Row
            label="intervals.icu"
            description={`${status.athleteName ? `Connected as ${status.athleteName}. ` : ''}The next ${status.aheadDays} days of runs go to its calendar, and it puts the coming week on your watch.`}
          >
            <Button variant="secondary" size="sm" onClick={() => act('sync', '/api/intervals/sync', { method: 'POST' })} loading={busy === 'sync'}>
              Send now
            </Button>
            <Button variant="ghost" size="sm" onClick={disconnect} loading={busy === 'disconnect'}>
              Disconnect
            </Button>
          </Row>
          <div className="px-5 py-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="text-sm font-medium text-ink flex items-center gap-2">
                Targets on the watch
                {busy === 'targets' && <Spinner className="w-3.5 h-3.5" />}
              </div>
              <SegmentedControl
                ariaLabel="Targets on the watch"
                value={status.targets ?? 'mixed'}
                onChange={targets => {
                  setStatus({ ...status, targets });
                  act('targets', '/api/intervals/targets', { method: 'PUT', body: JSON.stringify({ targets }) });
                }}
                options={WATCH_TARGETS.map(t => ({ value: t.value, label: t.label }))}
              />
            </div>
            <p className="text-[13px] text-ink-2 mt-2">{WATCH_TARGETS.find(t => t.value === (status.targets ?? 'mixed'))!.description}</p>
          </div>
          {status.lastPush && (
            <Row
              label={status.lastPush.ok ? 'Last sent' : 'Not sent'}
              description={
                <span className={status.lastPush.ok ? undefined : 'text-danger'}>
                  {formatSyncTime(status.lastPush.at)} · {status.lastPush.message}
                </span>
              }
            />
          )}
          {status.garminUpload === false && (
            <div className="px-5 py-3 text-[13px] text-warning" role="status">
              Garmin upload is off on intervals.icu. Turn on “Upload planned workouts” under Settings → Garmin there.
            </div>
          )}
          {status.keyRejected && keyForm}
        </>
      )}
      {error && (
        <p role="alert" className="px-5 py-3 text-[13px] text-danger">
          {error}
        </p>
      )}
    </Section>
  );
};

// ---------- Garmin Connect data ----------

interface GarminStatus {
  connected: boolean;
  connectedAt?: string;
  keyRejected?: boolean;
  lastSyncAt?: string;
  lastError?: string;
  readiness?: Readiness | null;
  lastNight?: RecoveryDay;
  linkedActivities?: number;
  garminActivities?: number;
  heartRates?: { max?: number; resting?: number };
  profile?: { maxHeartRate: number; restingHeartRate: number };
}

// Recovery and what the watch recorded, read from Garmin's Personal API (see server/garmin.ts)
const GarminConnectSection: React.FC<{ apiFetch: SettingsViewProps['apiFetch']; onProfileChanged: () => void; onOpenSleep: () => void }> = ({
  apiFetch,
  onProfileChanged,
  onOpenSleep,
}) => {
  const [status, setStatus] = useState<GarminStatus | null>(null);
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState<'connect' | 'sync' | 'disconnect' | 'heartRates' | null>(null);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    apiFetch('/api/garmin')
      .then(res => (res.ok ? res.json() : null))
      .then(setStatus)
      .catch(() => setStatus(null));
  }, [apiFetch]);

  const act = async (key: NonNullable<typeof busy>, url: string, init: RequestInit) => {
    setBusy(key);
    setError('');
    try {
      const res = await apiFetch(url, init);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Something went wrong.');
      setStatus(data);
      if (key === 'connect') setApiKey('');
      if (key === 'heartRates' || key === 'connect') onProfileChanged();
    } catch (err: any) {
      setError(err.message || 'Something went wrong.');
    } finally {
      setBusy(null);
    }
  };

  const connect = (e: React.FormEvent) => {
    e.preventDefault();
    act('connect', '/api/garmin', { method: 'POST', body: JSON.stringify({ apiKey }) });
  };
  const disconnect = () => {
    if (!confirm('Disconnect Garmin Connect? Your recovery data and the Garmin details of your activities are removed from Aegis.')) return;
    act('disconnect', '/api/garmin', { method: 'DELETE' });
  };
  // What Garmin answered, for finding out why something is missing
  const copySamples = async () => {
    const res = await apiFetch('/api/garmin/samples').catch(() => null);
    if (!res?.ok) return;
    await navigator.clipboard.writeText(JSON.stringify(await res.json(), null, 1)).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  if (!status) return null;

  const keyForm = (
    <form onSubmit={connect} className="px-5 py-4 space-y-3">
      <Field label="Garmin personal API key" hint="Garmin shows it only once, right after you create it">
        <input type="password" value={apiKey} onChange={e => setApiKey(e.target.value)} autoComplete="off" spellCheck={false} className={inputClass} />
      </Field>
      <div className="flex justify-end">
        <Button type="submit" variant="primary" disabled={!apiKey.trim()} loading={busy === 'connect'}>
          Connect
        </Button>
      </div>
    </form>
  );

  const night = status.lastNight;
  const nightValues = night ? recoveryValues(night) : [];
  const rates = status.heartRates;
  const ratesDiffer =
    rates && status.profile && ((rates.max && rates.max !== status.profile.maxHeartRate) || (rates.resting && rates.resting !== status.profile.restingHeartRate));

  return (
    <Section
      title="Garmin Connect data"
      description="Sleep, HRV, resting heart rate and Body Battery for the coach and a morning readiness note, and what your watch recorded for each activity. Activities still come from Strava; Garmin only adds to them."
      aside={status.connected && !status.keyRejected ? <Badge tone="success">Connected</Badge> : null}
    >
      {!status.connected ? (
        <>
          <div className="px-5 py-4 text-[13px] text-ink-2">
            <ol className="list-decimal pl-4 space-y-1">
              <li>
                In Garmin Connect, create a personal API key (
                <a href="https://developer.garmin.com/gc-developer-program/personal/" target="_blank" rel="noreferrer" className="text-accent hover:underline">
                  Garmin's Personal API
                </a>
                ). Pick the longest validity; you need a new key when it runs out.
              </li>
              <li>Paste it here. Aegis only reads your data.</li>
            </ol>
          </div>
          {keyForm}
        </>
      ) : (
        <>
          <Row
            label="Garmin Connect"
            description={
              <>
                {status.lastSyncAt ? `Last read: ${formatSyncTime(status.lastSyncAt)}. ` : 'Not read yet. '}
                {status.garminActivities
                  ? `${status.linkedActivities} of ${status.garminActivities} Garmin activities of the last weeks matched to Strava.`
                  : ''}
                {status.lastError && !status.keyRejected && <span className="block mt-1 text-danger">{status.lastError}</span>}
              </>
            }
          >
            <Button variant="secondary" size="sm" icon={<RefreshCw className="w-3.5 h-3.5" />} onClick={() => act('sync', '/api/garmin/sync', { method: 'POST' })} loading={busy === 'sync'}>
              Read now
            </Button>
            <Button variant="ghost" size="sm" onClick={disconnect} loading={busy === 'disconnect'}>
              Disconnect
            </Button>
          </Row>
          {night && nightValues.length > 0 && (
            <Row label={status.readiness ? READINESS_LABELS[status.readiness.level] : `Night to ${night.date}`} description={nightValues.join(' · ')}>
              <Button variant="secondary" size="sm" onClick={onOpenSleep}>
                Sleep
              </Button>
            </Row>
          )}
          {ratesDiffer && (
            <Row
              label="Heart rates"
              description={`Garmin uses max ${rates!.max ?? '–'} and resting ${rates!.resting ?? '–'} bpm; your profile has ${status.profile!.maxHeartRate} and ${status.profile!.restingHeartRate}. Your zones and plan targets follow the profile.`}
            >
              <Button variant="secondary" size="sm" onClick={() => act('heartRates', '/api/garmin/heart-rates', { method: 'POST' })} loading={busy === 'heartRates'}>
                Use Garmin's
              </Button>
            </Row>
          )}
          {status.keyRejected && (
            <>
              <div className="px-5 py-3 text-[13px] text-warning" role="status">
                Garmin no longer accepts your key; it may have run out. Create a new one in Garmin Connect and paste it here.
              </div>
              {keyForm}
            </>
          )}
          <div className="px-5 py-3">
            <button type="button" onClick={copySamples} className="text-[13px] text-ink-3 hover:text-ink">
              {copied ? 'Copied' : 'Copy what Garmin sent (for troubleshooting)'}
            </button>
          </div>
        </>
      )}
      {error && (
        <p role="alert" className="px-5 py-3 text-[13px] text-danger">
          {error}
        </p>
      )}
    </Section>
  );
};

export const SettingsView: React.FC<SettingsViewProps> = ({
  status,
  activitiesCount,
  isSyncing,
  onSync,
  onClearActivities,
  onResetApp,
  onSaveConfig,
  onDisconnect,
  onSaveProfile,
  apiFetch,
  onProfileChanged,
  onOpenSleep,
}) => {
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [clientId, setClientId] = useState('');
  const [clientSecret, setClientSecret] = useState('');
  const [personalToken, setPersonalToken] = useState('');
  const [busy, setBusy] = useState<null | 'connect' | 'disconnect' | 'save' | 'clear' | 'reset'>(null);
  const advancedId = useId();

  const callbackUrl = `${window.location.origin}/auth/callback`;
  const callbackDomain = window.location.hostname;

  const isConnected = Boolean(status?.strava?.isConnected);
  const athlete = status?.athlete;
  const athleteName = [athlete?.firstname, athlete?.lastname].filter(Boolean).join(' ') || 'Strava athlete';
  const athletePlace = [athlete?.city, athlete?.country].filter(Boolean).join(', ');
  const importedCount = Math.max(status?.activitiesCount ?? 0, activitiesCount);

  const run = async (key: NonNullable<typeof busy>, action: () => Promise<void>) => {
    setBusy(key);
    try {
      await action();
    } finally {
      setBusy(null);
    }
  };

  const handleConnectOAuth = () =>
    run('connect', async () => {
      try {
        await openStravaAuthorization(apiFetch);
      } catch (err: any) {
        alert(err.message);
        if (err instanceof StravaNotConfigured) setShowAdvanced(true);
      }
    });

  const handleDisconnect = () => {
    if (!confirm('Disconnect Strava? Activities you already imported are kept.')) return;
    run('disconnect', onDisconnect);
  };

  const handleSaveConfig = (e: React.FormEvent) => {
    e.preventDefault();
    run('save', async () => {
      await onSaveConfig({
        clientId: clientId.trim() || undefined,
        clientSecret: clientSecret.trim() || undefined,
        accessToken: personalToken.trim() || undefined,
      });
      setShowAdvanced(false);
    });
  };

  const hasFormInput = Boolean(clientId.trim() || clientSecret.trim() || personalToken.trim());

  const lastSync = status?.lastSync;
  const syncDescription = isSyncing ? (
    <span className="inline-flex items-center gap-1.5">
      <Spinner className="w-3.5 h-3.5" />
      Importing activities from Strava…
    </span>
  ) : lastSync ? (
    <>
      <span className="tabular-nums">{formatSyncTime(lastSync.timestamp)}</span>
      {lastSync.message && <span className="block text-ink-3 mt-0.5">{lastSync.message}</span>}
    </>
  ) : (
    'Not synced yet'
  );

  return (
    <div className="max-w-3xl space-y-6">
      <PageHeader title="Settings" />

      <TrainingProfile athlete={status?.athlete} onSave={onSaveProfile} apiFetch={apiFetch} />

      <AppAndNotifications apiFetch={apiFetch} webhook={status?.strava.webhook} />

      <Section
        title="Strava"
        aside={isConnected ? <Badge tone="success">Connected</Badge> : status ? <Badge>Not connected</Badge> : null}
      >
        {isConnected ? (
          <>
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-5 py-4">
              <div className="flex items-center gap-3 min-w-0">
                {athlete?.profileMedium ? (
                  <img
                    src={athlete.profileMedium}
                    alt=""
                    className="w-9 h-9 rounded-full object-cover bg-surface-2 shrink-0"
                    referrerPolicy="no-referrer"
                  />
                ) : (
                  <span className="w-9 h-9 rounded-full bg-strava text-white flex items-center justify-center shrink-0">
                    <StravaGlyph className="w-4 h-4" />
                  </span>
                )}
                <div className="min-w-0">
                  <div className="text-sm font-medium text-ink truncate">{athleteName}</div>
                  <div className="text-[13px] text-ink-2 truncate">
                    {athletePlace || 'Strava account'}
                  </div>
                </div>
              </div>
              <Button
                variant="danger"
                size="sm"
                onClick={handleDisconnect}
                loading={busy === 'disconnect'}
                className="self-start sm:self-auto"
              >
                Disconnect
              </Button>
            </div>

            <Row label="Last sync" description={syncDescription}>
              <Button
                variant="secondary"
                size="sm"
                icon={<RefreshCw className={cx('w-4 h-4', isSyncing && 'animate-spin')} />}
                disabled={isSyncing}
                onClick={() => onSync(false)}
              >
                {isSyncing ? 'Syncing…' : 'Sync now'}
              </Button>
            </Row>

            {status?.strava.naming && (
              <ActivityNaming apiFetch={apiFetch} naming={status.strava.naming} onAllow={handleConnectOAuth} allowing={busy === 'connect'} />
            )}

            <Row label="Full history" description="Re-imports all activities, can take a minute.">
              <Button variant="secondary" size="sm" disabled={isSyncing} onClick={() => onSync(true)}>
                Import full history
              </Button>
            </Row>
          </>
        ) : (
          <Row
            label="Connect your Strava account"
            description="Your runs and rides are imported and matched to your plan automatically. Nothing is posted to Strava."
          >
            <Button
              variant="strava"
              icon={<StravaGlyph className="w-4 h-4" />}
              onClick={handleConnectOAuth}
              loading={busy === 'connect'}
            >
              Connect with Strava
            </Button>
          </Row>
        )}

        {/* Advanced: bring your own Strava API app */}
        <div>
          <button
            type="button"
            onClick={() => setShowAdvanced(v => !v)}
            aria-expanded={showAdvanced}
            aria-controls={advancedId}
            className="w-full flex items-center justify-between gap-3 px-5 py-4 text-left hover:bg-surface-2 transition-colors focus-visible:-outline-offset-2"
          >
            <span className="min-w-0">
              <span className="block text-sm font-medium text-ink">Use your own Strava API app</span>
              <span className="block text-[13px] text-ink-2 mt-0.5">
                For self-hosting, or if connecting doesn't work.
              </span>
            </span>
            <ChevronDown
              className={cx('w-4 h-4 text-ink-3 shrink-0 transition-transform', showAdvanced && 'rotate-180')}
              aria-hidden="true"
            />
          </button>

          {showAdvanced && (
            <div id={advancedId} className="px-5 pb-5 space-y-5">
              <div className="space-y-1.5">
                <div className="text-[13px] font-medium text-ink">Authorization callback domain</div>
                <p className="text-[13px] text-ink-2">
                  At{' '}
                  <a
                    href="https://www.strava.com/settings/api"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-0.5 text-accent hover:underline"
                  >
                    strava.com/settings/api
                    <ExternalLink className="w-3 h-3" aria-hidden="true" />
                  </a>
                  , enter only this domain, without https:// or a path.
                </p>
                <CopyValue value={callbackDomain} label="callback domain" />
              </div>

              <div className="space-y-1.5">
                <div className="text-[13px] font-medium text-ink">Callback URL</div>
                <p className="text-[13px] text-ink-2">Where Strava sends you back after you approve access.</p>
                <CopyValue value={callbackUrl} label="callback URL" />
              </div>

              <form onSubmit={handleSaveConfig} className="space-y-4 pt-4 border-t border-line">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <Field label="Client ID" hint={status?.strava?.hasClientId ? 'A client ID is saved. Enter a new one to replace it.' : undefined}>
                    <input
                      type="text"
                      value={clientId}
                      onChange={e => setClientId(e.target.value)}
                      placeholder="123456"
                      autoComplete="off"
                      className={inputClass}
                    />
                  </Field>
                  <Field label="Client secret" hint={status?.strava?.hasClientSecret ? 'A secret is saved. Enter a new one to replace it.' : undefined}>
                    <input
                      type="password"
                      value={clientSecret}
                      onChange={e => setClientSecret(e.target.value)}
                      autoComplete="off"
                      className={inputClass}
                    />
                  </Field>
                </div>
                <Field
                  label="Or access token"
                  hint={'Your personal "Your Access Token" from the same Strava page. Connects right away, without the popup.'}
                >
                  <input
                    type="password"
                    value={personalToken}
                    onChange={e => setPersonalToken(e.target.value)}
                    autoComplete="off"
                    className={inputClass}
                  />
                </Field>
                <div className="flex justify-end gap-2">
                  <Button variant="ghost" onClick={() => setShowAdvanced(false)}>
                    Cancel
                  </Button>
                  <Button type="submit" variant="primary" disabled={!hasFormInput} loading={busy === 'save'}>
                    Save
                  </Button>
                </div>
              </form>
            </div>
          )}
        </div>
      </Section>

      <GarminSection apiFetch={apiFetch} />
      <GarminConnectSection apiFetch={apiFetch} onProfileChanged={onProfileChanged} onOpenSleep={onOpenSleep} />

      {status?.usage && (
        <Section title="AI usage today" description="Daily limits keep the Gemini costs in check. They reset at midnight UTC.">
          {[
            { label: 'Coach messages', ...status.usage.chatMessages },
            { label: 'Plan builds', ...status.usage.planBuilds },
          ].map(item => (
            <Row key={item.label} label={item.label}>
              <span className={cx('text-sm tabular-nums', item.used >= item.limit ? 'text-warning font-medium' : 'text-ink-2')}>
                {item.used} of {item.limit}
              </span>
            </Row>
          ))}
        </Section>
      )}

      <Section title="Data">
        <Row
          label="Imported activities"
          description={
            <span className="tabular-nums">
              {importedCount === 0
                ? 'No activities imported'
                : `${importedCount.toLocaleString('en-US')} ${importedCount === 1 ? 'activity' : 'activities'} from Strava`}
            </span>
          }
        >
          <Button
            variant="danger"
            size="sm"
            disabled={importedCount === 0}
            loading={busy === 'clear'}
            onClick={() => run('clear', onClearActivities)}
          >
            Remove all
          </Button>
        </Row>
        <Row
          label="Reset everything"
          description="Deletes goals, plan, activities and chat history. Your Strava connection is kept."
        >
          <Button variant="danger" size="sm" loading={busy === 'reset'} onClick={() => run('reset', onResetApp)}>
            Reset
          </Button>
        </Row>
      </Section>
    </div>
  );
};

import React from 'react';
import { CalendarDays, MessageCircle, RefreshCw } from 'lucide-react';
import { Button } from './ui';
import { LogoMark } from './Navbar';

interface AuthScreenProps {
  onSignInWithGoogle: () => void;
  isLoading: boolean;
  onContinueAsGuest?: () => void;
  // Why the athlete is back on this screen, e.g. an account that isn't allowed
  notice?: string | null;
}

const FEATURES: { icon: React.ReactNode; text: string }[] = [
  { icon: <CalendarDays className="w-4 h-4" />, text: 'A week-by-week plan built around your race' },
  { icon: <RefreshCw className="w-4 h-4" />, text: 'Strava activities matched to your plan automatically' },
  { icon: <MessageCircle className="w-4 h-4" />, text: 'A coach you can chat with to change things' },
];

// Google's multicolor "G": the one place brand colors are used outside the token palette
const GoogleLogo: React.FC = () => (
  <svg className="w-[18px] h-[18px] shrink-0" viewBox="0 0 24 24" aria-hidden="true">
    <path
      fill="#4285F4"
      d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
    />
    <path
      fill="#34A853"
      d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
    />
    <path
      fill="#FBBC05"
      d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"
    />
    <path
      fill="#EA4335"
      d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"
    />
  </svg>
);

export const AuthScreen: React.FC<AuthScreenProps> = ({ onSignInWithGoogle, isLoading, onContinueAsGuest, notice }) => (
  <div className="min-h-dvh bg-canvas text-ink flex flex-col">
    <main className="flex-1 flex items-center justify-center px-4 py-12 sm:py-16">
      <div className="w-full max-w-[400px]">
        <div className="flex items-center gap-2">
          <LogoMark className="w-8 h-8" />
          <span className="text-base font-semibold tracking-tight text-ink">Aegis</span>
        </div>

        <h1 className="mt-10 text-[28px] sm:text-3xl leading-tight font-semibold tracking-tight text-ink text-balance">
          Training plans that adapt to how you actually run
        </h1>
        <p className="mt-3 text-[15px] leading-relaxed text-ink-2">
          Tell Aegis the race you're training for. You get a plan that adjusts as your runs come in from Strava.
        </p>

        <ul className="mt-8 space-y-3">
          {FEATURES.map(feature => (
            <li key={feature.text} className="flex items-center gap-3 text-sm text-ink">
              <span className="w-8 h-8 shrink-0 rounded-lg bg-surface border border-line text-ink-2 flex items-center justify-center">
                {feature.icon}
              </span>
              {feature.text}
            </li>
          ))}
        </ul>

        {notice && (
          <p role="alert" className="mt-8 rounded-lg border border-line bg-surface px-3.5 py-2.5 text-sm text-ink-2">
            {notice}
          </p>
        )}

        <div className="mt-10 space-y-2">
          <Button
            variant="secondary"
            onClick={onSignInWithGoogle}
            loading={isLoading}
            icon={<GoogleLogo />}
            className="w-full h-11! gap-2.5!"
          >
            {isLoading ? 'Signing in…' : 'Continue with Google'}
          </Button>
          {onContinueAsGuest && (
            <Button variant="ghost" onClick={onContinueAsGuest} disabled={isLoading} className="w-full h-11!">
              Try it without an account
            </Button>
          )}
        </div>

        {onContinueAsGuest && (
          <p className="mt-4 text-xs text-ink-3 text-center">Without an account, your data is stored in this browser only.</p>
        )}
      </div>
    </main>
  </div>
);

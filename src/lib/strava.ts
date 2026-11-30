// Connecting Strava: its permission page opens in a popup, which reports back with an OAUTH_AUTH_SUCCESS
// message when the athlete has allowed access (see /auth/callback in server.ts)

// The server has no Strava app to connect with
export class StravaNotConfigured extends Error {}

export async function openStravaAuthorization(apiFetch: (url: string, init?: RequestInit) => Promise<Response>): Promise<void> {
  const redirectUri = `${window.location.origin}/auth/callback`;
  const res = await apiFetch(`/api/auth/url?redirect_uri=${encodeURIComponent(redirectUri)}`);
  const data = await res.json();
  if (!res.ok) throw new StravaNotConfigured(data.error || 'Please configure your Strava Client ID and Secret first.');
  if (!window.open(data.url, 'oauth_popup', 'width=600,height=700')) {
    throw new Error('Popup was blocked by your browser. Please allow popups for this site to connect Strava.');
  }
}

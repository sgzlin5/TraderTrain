export const SESSION_LAUNCH_ERROR = 'tt:session-launch-error';
export const PF_LAUNCH_ERROR = 'tt:pf-launch-error';

export function sessionProfile(session, profiles) {
  if (session.profileId) return profiles.find(p => p.id === session.profileId);
  return profiles.find(p => p.symbol === session.symbol);
}

export function sessionCursor(session) {
  const lastTrade = session.trades?.at(-1);
  return [session.cursor, lastTrade?.closeTs, lastTrade?.openTs, session.startTs].find(Number.isFinite) ?? null;
}

export function sessionChartUrl(id) {
  const url = new URL('index.html', location.href);
  const ui = new URLSearchParams(location.search).get('ui');
  if (ui) url.searchParams.set('ui', ui);
  url.searchParams.set('session', id);
  return url;
}

export function sessionReportUrl(id) {
  const url = new URL('dashboard.html', location.href);
  const ui = new URLSearchParams(location.search).get('ui');
  if (ui) url.searchParams.set('ui', ui);
  url.hash = `report/${encodeURIComponent(id)}`;
  return url;
}

export function backtestSetupUrl(kind, profileId) {
  const url = new URL('dashboard.html', location.href);
  const ui = new URLSearchParams(location.search).get('ui');
  if (ui) url.searchParams.set('ui', ui);
  if (profileId) url.searchParams.set('profile', profileId);
  url.searchParams.set('newReplay', kind);
  return url;
}

import { invoke } from '@tauri-apps/api/core';
import { DEFAULT_STATE, normalizeState } from './data';
import { apiHeaders, cacheSyncConfig, isLanWebClient, isTauri, lanToken as runtimeLanToken } from './runtime';

const STORAGE_KEY = 'buildbook-state';
let lastSyncStatus = { status: 'local', pending: false, message: 'Using local BuildBook data.' };
// Revision of the saved data this window last loaded or wrote. Sent with each
// save so the host refuses to overwrite a change this window has not seen.
let knownRevision = '';
let accessCookieRequested = false;

// Image and download URLs cannot send the access-code header, so ask the host
// once to hand the code back as an HttpOnly cookie before any are rendered.
async function ensureAccessCookie() {
  if (accessCookieRequested || !runtimeLanToken()) return;
  accessCookieRequested = true;
  try {
    await fetch('/api/auth-status', { headers: apiHeaders() });
  } catch {
    accessCookieRequested = false;
  }
}

export function isRemoteBuildBookClient() {
  return isLanWebClient();
}

function publishSyncStatus(result) {
  lastSyncStatus = {
    status: result?.status || 'local',
    pending: Boolean(result?.pending),
    message: result?.message || '',
    revision: result?.revision || '',
  };
  window.dispatchEvent(new CustomEvent('buildbook-sync-status', { detail: lastSyncStatus }));
}

export function getLastSyncStatus() {
  return lastSyncStatus;
}

export function lanToken() {
  return runtimeLanToken({ persistAccess: true, cleanUrl: true });
}

async function responseErrorMessage(response, fallback) {
  const raw = await response.text().catch(() => '');
  const text = raw
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (response.status === 502) return 'Host returned 502 Bad Gateway. The BuildBook host or proxy is not reachable.';
  if (response.status === 503) return 'Host returned 503 Service Unavailable. The BuildBook host may be stopped.';
  if (response.status === 401) return text || 'BuildBook access is required.';
  return text ? text.slice(0, 220) : fallback;
}

// Login and access secrets are kept by the desktop app in a host-only file,
// not in the saved workspace. This window gets them alongside the workspace
// and hands them back the same way; browsers and paired computers never do.
const WEB_AUTH_SECRET_KEYS = ['passwordSalt', 'passwordHash', 'sessionSecret'];

export function withHostSecrets(state, secrets) {
  if (!secrets || !state || typeof state !== 'object') return state;
  const webAuth = { ...(state.webAuth || {}) };
  WEB_AUTH_SECRET_KEYS.forEach((key) => {
    if (secrets[key]) webAuth[key] = secrets[key];
  });
  const lanServer = { ...(state.lanServer || {}) };
  if (secrets.lanToken) lanServer.token = secrets.lanToken;
  return { ...state, webAuth, lanServer };
}

export function withoutHostSecrets(state) {
  const webAuth = { ...(state.webAuth || {}) };
  const secrets = { lanToken: state.lanServer?.token || '' };
  WEB_AUTH_SECRET_KEYS.forEach((key) => {
    secrets[key] = webAuth[key] || '';
    webAuth[key] = '';
  });
  webAuth.passwordSet = Boolean(secrets.passwordHash);
  return {
    state: { ...state, webAuth, lanServer: { ...(state.lanServer || {}), token: '' } },
    secrets,
  };
}

export async function loadAppState() {
  if (isTauri()) {
    const config = await invoke('read_sync_config');
    cacheSyncConfig(config);
    if (config.mode === 'client') {
      const result = await invoke('sync_client_load');
      publishSyncStatus(result);
      return normalizeState(JSON.parse(result.contents));
    }
    const envelope = await invoke('read_app_state_envelope');
    const contents = envelope.contents;
    knownRevision = envelope.revision || '';
    publishSyncStatus({
      status: config.mode === 'host' ? 'host' : 'local',
      pending: false,
      message: config.mode === 'host' ? 'Hosting BuildBook data.' : 'Using local BuildBook data.',
    });
    return normalizeState(withHostSecrets(contents ? JSON.parse(contents) : DEFAULT_STATE, envelope.hostSecrets));
  }

  if (isLanWebClient()) {
    await ensureAccessCookie();
    const response = await fetch('/api/state', { headers: apiHeaders() });
    if (response.ok) {
      knownRevision = response.headers.get('X-BuildBook-Revision') || '';
      return normalizeState(await response.json());
    }
    throw new Error(await responseErrorMessage(response, 'Could not load BuildBook from this computer.'));
  }

  try {
    const contents = localStorage.getItem(STORAGE_KEY);
    return normalizeState(contents ? JSON.parse(contents) : DEFAULT_STATE);
  } catch (error) {
    throw new Error(`Could not load BuildBook browser state: ${error}`);
  }
}

export async function webLogin(username, password) {
  if (!isLanWebClient()) return;
  const response = await fetch('/api/login', {
    method: 'POST',
    headers: apiHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ username, password }),
  });
  if (!response.ok) throw new Error(await responseErrorMessage(response, 'Could not log in.'));
}

export async function webLogout() {
  if (!isLanWebClient()) return;
  await fetch('/api/logout', { method: 'POST', headers: apiHeaders() });
}

export async function fetchWebAuthStatus() {
  if (!isLanWebClient()) {
    return {
      loginEnabled: false,
      loginRequired: false,
      authenticated: true,
      username: 'local',
    };
  }

  const response = await fetch('/api/auth-status', { headers: apiHeaders() });
  if (!response.ok) {
    throw new Error(await responseErrorMessage(response, 'Could not reach the BuildBook host.'));
  }
  return response.json();
}

// `force` replaces whatever is saved without the revision check; use it only
// when the user has chosen to overwrite everything (restoring a backup).
export async function saveAppState(state, { force = false } = {}) {
  const normalized = normalizeState(state);
  const pretty = isTauri() || !isLanWebClient();
  const contents = JSON.stringify(normalized, null, pretty ? 2 : 0);

  if (isTauri()) {
    const config = await invoke('read_sync_config');
    cacheSyncConfig(config);
    if (config.mode === 'client') {
      const result = await invoke('sync_client_save', { contents });
      publishSyncStatus(result);
      if (result.status === 'conflict') {
        throw new Error(result.message);
      }
      return normalized;
    }
    const { state: saved, secrets } = withoutHostSecrets(normalized);
    knownRevision = await invoke('write_app_state', {
      contents: JSON.stringify(saved, null, 2),
      baseRevision: force ? null : knownRevision || null,
      hostSecrets: secrets,
    }) || '';
    publishSyncStatus({
      status: config.mode === 'host' ? 'host' : 'local',
      pending: false,
      message: config.mode === 'host' ? 'Saved on host.' : 'Saved locally.',
    });
    return normalized;
  }

  if (isLanWebClient()) {
    const response = await fetch('/api/state', {
      method: 'POST',
      headers: apiHeaders({
        'Content-Type': 'application/json',
        ...(!force && knownRevision ? { 'X-BuildBook-Base-Revision': knownRevision } : {}),
      }),
      body: contents,
    });
    if (!response.ok) throw new Error(await responseErrorMessage(response, 'Could not save BuildBook to this computer.'));
    knownRevision = (await response.json().catch(() => ({})))?.revision || '';
    return normalized;
  }

  localStorage.setItem(STORAGE_KEY, contents);
  return normalized;
}

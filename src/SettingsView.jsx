import { useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import { useAppConfirm } from './ConfirmDialog';
import { RevisionSettingsModal } from './RevisionSettingsModal';
import TemplatePreviewModal from './TemplatePreviewModal';
import ThemeEditorModal from './ThemeEditorModal';
import { APP_VERSION, DEFAULT_WEB_AUTH } from './data';
import {
  clearSyncCheckout,
  discoverBuildBookHosts,
  downloadBytes,
  generateSyncPairingCode,
  isHostSyncClient,
  lanServerStatus,
  pairBuildBookHost,
  readStoredFile,
  readSyncConfig,
  readSyncStatusDashboard,
  revokePairedDevice,
  startLanServer,
  stopLanServer,
  writeSyncConfig,
} from './desktop';
import { normalizeRevisionSettings } from './revisionHelpers';
import { Header } from './sharedUi';
import { collectReferencedPaths } from './stateReferences';
import { isRemoteBuildBookClient } from './storage';
import { normalizeTheme, themeExportBytes } from './theme';
import { SoftwareUpdatesSection } from './SettingsUpdates';
import { BackupRestoreSection } from './SettingsBackup';
import { StorageCleanupSection } from './SettingsStorage';
import { ResetSection } from './SettingsReset';
import { WebLoginSection } from './SettingsWebLogin';

const SYNC_BOOTSTRAP_KEY = 'buildbook-sync-bootstrap';
const BUILDBOOK_SYNC_PORT = 8788;

function compactBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 * 1024 * 1024) return `${(value / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  if (value >= 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${value} B`;
}

export default function Settings({ state, updateState, activeSection = 'workspace' }) {
  const confirm = useAppConfirm();
  const remoteClient = isRemoteBuildBookClient();
  const hostSyncClient = isHostSyncClient();
  const [showTemplatePreview, setShowTemplatePreview] = useState(false);
  const [showThemeEditor, setShowThemeEditor] = useState(false);
  const [showRevisionSettings, setShowRevisionSettings] = useState(false);
  const [backupNotice, setBackupNotice] = useState('');
  const [lanNotice, setLanNotice] = useState('');
  const [lanError, setLanError] = useState('');
  const [lanBusy, setLanBusy] = useState(false);
  const [lanQr, setLanQr] = useState('');
  const [lanAccessUrl, setLanAccessUrl] = useState('');
  const [storageScan, setStorageScan] = useState(null);
  const [selectedOrphans, setSelectedOrphans] = useState(new Set());
  const [syncConfig, setSyncConfig] = useState(null);
  const [syncDeviceName, setSyncDeviceName] = useState('');
  const [syncHostUrl, setSyncHostUrl] = useState('');
  const [syncPairingCode, setSyncPairingCode] = useState('');
  const [syncHosts, setSyncHosts] = useState([]);
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncNotice, setSyncNotice] = useState('');
  const [syncError, setSyncError] = useState('');
  const [syncDashboard, setSyncDashboard] = useState(null);
  const [syncPrefetchProgress, setSyncPrefetchProgress] = useState('');
  const dashboardLoadBusyRef = useRef(false);
  const syncClientMode = syncConfig?.mode === 'client';
  const syncHostMode = syncConfig?.mode === 'host';
  const networkControlledByHost = remoteClient || hostSyncClient || syncClientMode;
  const syncClientNeedsRepair = syncClientMode && Boolean(syncDashboard?.lastSyncError);

  const updateTemplate = (patch) => {
    updateState((current) => ({ ...current, template: { ...current.template, ...patch } }));
  };

  const updateLanServer = (patch) => {
    updateState((current) => ({ ...current, lanServer: { ...(current.lanServer || {}), ...patch } }));
  };

  const updateTheme = (theme) => {
    updateState((current) => ({ ...current, theme: normalizeTheme(theme) }));
  };

  const updateRevisionSettings = (revisionSettings) => {
    updateState((current) => ({ ...current, revisionSettings: normalizeRevisionSettings(revisionSettings) }));
  };

  useEffect(() => {
    if (remoteClient) return;
    readSyncConfig()
      .then((config) => {
        setSyncConfig(config);
        setSyncDeviceName(config.deviceName || '');
        setSyncHostUrl(config.hostUrl || '');
        setSyncPairingCode('');
      })
      .catch((error) => setSyncError(String(error)));
  }, [remoteClient]);

  useEffect(() => {
    if (remoteClient) return undefined;
    let active = true;
    const loadDashboard = async () => {
      if (dashboardLoadBusyRef.current) return;
      dashboardLoadBusyRef.current = true;
      try {
        const dashboard = await readSyncStatusDashboard();
        if (active) setSyncDashboard(dashboard);
      } catch {
        if (active) setSyncDashboard(null);
      } finally {
        dashboardLoadBusyRef.current = false;
      }
    };
    loadDashboard();
    const timer = window.setInterval(loadDashboard, 10000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [remoteClient, syncConfig?.mode, syncConfig?.pairedDevices?.length, syncConfig?.pairingCodeExpiresAt]);

  const saveDeviceName = async () => {
    if (!syncConfig || !syncDeviceName.trim()) return;
    setSyncBusy(true);
    setSyncError('');
    try {
      const saved = await writeSyncConfig({ ...syncConfig, deviceName: syncDeviceName.trim() });
      setSyncConfig(saved);
      readSyncStatusDashboard().then(setSyncDashboard).catch(() => {});
      setSyncNotice('Device name saved.');
    } catch (error) {
      setSyncError(String(error));
    } finally {
      setSyncBusy(false);
    }
  };

  const createHostFromThisComputer = async () => {
    if (!syncConfig) return;
    const confirmed = await confirm({
      title: 'Create host',
      message: 'Make this computer the authoritative BuildBook host using its current projects, parts, settings, and files?',
      confirmLabel: 'Create Host',
    });
    if (!confirmed) return;
    setSyncBusy(true);
    setSyncError('');
    setSyncNotice('');
    try {
      const saved = await writeSyncConfig({
        ...syncConfig,
        mode: 'host',
        deviceName: syncDeviceName.trim() || syncConfig.deviceName,
        hostUrl: '',
        hostToken: '',
        clientAuthToken: '',
        hostRevision: '',
        pendingSync: false,
        lastConnectedAt: 0,
        lastSyncError: '',
      });
      setSyncConfig(saved);
      readSyncStatusDashboard().then(setSyncDashboard).catch(() => {});
      updateLanServer({
        port: BUILDBOOK_SYNC_PORT,
        requireToken: state.lanServer?.requireToken !== false,
        token: state.lanServer?.token || (crypto?.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`),
      });
      setSyncNotice(`This computer is now the BuildBook host. Sync runs on port ${BUILDBOOK_SYNC_PORT}.`);
    } catch (error) {
      setSyncError(String(error));
    } finally {
      setSyncBusy(false);
    }
  };

  const discoverHosts = async () => {
    setSyncBusy(true);
    setSyncError('');
    setSyncNotice('');
    try {
      const primaryPort = state.lanServer?.port || 8787;
      const ports = [...new Set([BUILDBOOK_SYNC_PORT, primaryPort, 8787])];
      const hostGroups = await Promise.all(ports.map((port) => discoverBuildBookHosts(port).catch(() => [])));
      const hosts = hostGroups
        .flat()
        .filter((host) => host.deviceId !== syncConfig?.deviceId)
        .filter((host, index, list) => list.findIndex((item) => item.deviceId === host.deviceId) === index);
      setSyncHosts(hosts);
      setSyncNotice(hosts.length ? `Found ${hosts.length} BuildBook host${hosts.length === 1 ? '' : 's'}.` : 'No BuildBook hosts were found on this network.');
    } catch (error) {
      setSyncError(String(error));
    } finally {
      setSyncBusy(false);
    }
  };

  const generatePairingCode = async () => {
    setSyncBusy(true);
    setSyncError('');
    setSyncNotice('');
    try {
      const saved = await generateSyncPairingCode();
      setSyncConfig(saved);
      readSyncStatusDashboard().then(setSyncDashboard).catch(() => {});
      setSyncNotice(`Pairing code: ${saved.pairingCode}. It expires in 10 minutes.`);
    } catch (error) {
      setSyncError(String(error));
    } finally {
      setSyncBusy(false);
    }
  };

  const revokeDevice = async (deviceId) => {
    const confirmed = await confirm({
      title: 'Revoke device',
      message: 'Revoke this computer from host sync?',
      confirmLabel: 'Revoke',
      danger: true,
    });
    if (!confirmed) return;
    setSyncBusy(true);
    setSyncError('');
    try {
      const saved = await revokePairedDevice(deviceId);
      setSyncConfig(saved);
      readSyncStatusDashboard().then(setSyncDashboard).catch(() => {});
      setSyncNotice('Device revoked.');
    } catch (error) {
      setSyncError(String(error));
    } finally {
      setSyncBusy(false);
    }
  };

  const refreshSyncDashboard = async () => {
    setSyncError('');
    try {
      const dashboard = await readSyncStatusDashboard();
      setSyncDashboard(dashboard);
      setSyncNotice('Sync dashboard refreshed.');
    } catch (error) {
      setSyncError(String(error));
    }
  };

  const clearCheckout = async (path) => {
    const confirmed = await confirm({
      title: 'Clear checkout',
      message: 'Clear this file checkout? Only do this if the other computer is no longer editing it.',
      confirmLabel: 'Clear',
      danger: true,
    });
    if (!confirmed) return;
    setSyncBusy(true);
    setSyncError('');
    try {
      await clearSyncCheckout(path);
      const dashboard = await readSyncStatusDashboard();
      setSyncDashboard(dashboard);
      setSyncNotice('File checkout cleared.');
    } catch (error) {
      setSyncError(String(error));
    } finally {
      setSyncBusy(false);
    }
  };

  const connectToHost = async () => {
    if (!syncConfig || !syncHostUrl.trim()) return;
    if (!syncPairingCode.trim()) {
      setSyncError('Enter the pairing code from the host computer.');
      return;
    }
    const confirmed = await confirm({
      title: 'Connect to host',
      message: 'Use this host as the authoritative BuildBook source? This computer will keep a local cache, but its current standalone data will not be merged or uploaded.',
      confirmLabel: 'Connect',
    });
    if (!confirmed) return;
    setSyncBusy(true);
    setSyncError('');
    setSyncNotice('');
    try {
      const paired = await pairBuildBookHost(syncHostUrl, syncPairingCode.trim());
      const info = paired.host;
      const clientAuthToken = paired.deviceToken;
      if (!info.hostingEnabled) {
        throw new Error(`${info.deviceName || 'That computer'} is serving BuildBook, but it has not been configured as an authoritative host.`);
      }
      const saved = await writeSyncConfig({
        ...syncConfig,
        mode: 'client',
        deviceName: syncDeviceName.trim() || syncConfig.deviceName,
        hostUrl: info.url,
        hostToken: '',
        clientAuthToken,
        hostRevision: '',
        pendingSync: false,
        lastConnectedAt: 0,
        lastSyncError: '',
      });
      setSyncConfig(saved);
      readSyncStatusDashboard().then(setSyncDashboard).catch(() => {});
      setSyncHostUrl(info.url);
      setSyncPairingCode('');
      setSyncNotice(`Connected to ${info.deviceName}. Loading host data...`);
      sessionStorage.setItem(SYNC_BOOTSTRAP_KEY, '1');
      window.setTimeout(() => window.location.reload(), 250);
    } catch (error) {
      setSyncError(String(error));
    } finally {
      setSyncBusy(false);
    }
  };

  const returnToLocalMode = async () => {
    if (!syncConfig) return;
    setSyncBusy(true);
    setSyncError('');
    try {
      const saved = await writeSyncConfig({
        ...syncConfig,
        mode: 'local',
        hostUrl: '',
        hostToken: '',
        clientAuthToken: '',
        hostRevision: '',
        pendingSync: false,
        lastConnectedAt: 0,
        lastSyncError: '',
      });
      setSyncConfig(saved);
      readSyncStatusDashboard().then(setSyncDashboard).catch(() => {});
      setSyncHostUrl('');
      setSyncPairingCode('');
      setSyncHosts([]);
      setSyncNotice('This computer is using its standalone local data.');
    } catch (error) {
      setSyncError(String(error));
    } finally {
      setSyncBusy(false);
    }
  };

  const prefetchClientCache = async () => {
    const paths = [...collectReferencedPaths(state)]
      .filter((path) => typeof path === 'string' && path.trim())
      .slice(0, 500);
    if (!paths.length) {
      setSyncNotice('No project files are available to cache.');
      return;
    }
    setSyncBusy(true);
    setSyncError('');
    setSyncNotice('');
    try {
      let cached = 0;
      let failed = 0;
      for (let index = 0; index < paths.length; index += 1) {
        setSyncPrefetchProgress(`Caching ${index + 1} of ${paths.length}`);
        try {
          await readStoredFile(paths[index]);
          cached += 1;
        } catch {
          failed += 1;
        }
        await new Promise((resolve) => window.setTimeout(resolve, 0));
      }
      setSyncNotice(`Client cache updated. Cached ${cached} file${cached === 1 ? '' : 's'}${failed ? `, ${failed} failed` : ''}.`);
    } catch (error) {
      setSyncError(String(error));
    } finally {
      setSyncBusy(false);
      setSyncPrefetchProgress('');
    }
  };

  const exportTheme = () => {
    downloadBytes(
      `buildbook-theme-v${APP_VERSION}.json`,
      themeExportBytes(state.theme),
      'application/json',
    );
  };

  const exportDiagnostics = () => {
    const report = {
      generatedAt: new Date().toISOString(),
      appVersion: APP_VERSION,
      runtime: window.__TAURI_INTERNALS__ ? 'tauri' : isRemoteBuildBookClient() ? 'lan-browser' : 'vite-browser',
      userAgent: navigator.userAgent,
      online: navigator.onLine,
      visibility: document.visibilityState,
      workspace: {
        projects: state.projects?.length || 0,
        parts: state.parts?.length || 0,
        categories: state.categories?.length || 0,
        imports: state.importBatches?.length || 0,
        referencedFiles: collectReferencedPaths(state).length,
      },
      sync: syncDashboard ? {
        mode: syncDashboard.mode,
        status: syncDashboard.status,
        pendingSync: syncDashboard.pendingSync,
        lastConnectedAt: syncDashboard.lastConnectedAt,
        lastSyncError: syncDashboard.lastSyncError,
        cacheFileCount: syncDashboard.cacheFileCount,
        cacheBytes: syncDashboard.cacheBytes,
      } : null,
      storage: storageScan ? {
        fileCount: storageScan.fileCount,
        totalBytes: storageScan.totalBytes,
        orphanCount: storageScan.orphanCount,
        orphanBytes: storageScan.orphanBytes,
      } : null,
    };
    downloadBytes(
      `buildbook-diagnostics-${new Date().toISOString().slice(0, 10)}.json`,
      new TextEncoder().encode(JSON.stringify(report, null, 2)),
      'application/json',
    );
  };

  const regenerateLanToken = () => {
    const token = crypto?.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    updateLanServer({ token });
  };

  const toggleLanServer = () => {
    if (state.lanServer?.enabled) {
      updateLanServer({ enabled: false });
      return;
    }
    updateLanServer({
      enabled: true,
      requireToken: state.lanServer?.requireToken !== false,
      token: state.lanServer?.token || (crypto?.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`),
    });
  };

  useEffect(() => {
    let active = true;
    const syncLanServer = async () => {
      setLanBusy(true);
      setLanError('');
      try {
        const hostMode = syncConfig?.mode === 'host';
        const desiredPort = hostMode ? BUILDBOOK_SYNC_PORT : (state.lanServer?.port || 8787);
        const browserEnabled = !hostMode || state.lanServer?.enabled === true;
        const requireToken = hostMode && !state.lanServer?.enabled ? true : state.lanServer?.requireToken !== false;
        if (!networkControlledByHost && (state.lanServer?.enabled || hostMode) && requireToken && !state.lanServer?.token) {
          updateLanServer({ token: crypto?.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}` });
          return;
        }
        if (networkControlledByHost) {
          // The host no longer sends its access code with the workspace; a
          // paired computer still has the one it was given when it connected.
          const token = state.lanServer?.token || syncConfig?.hostToken || '';
          const hostUrl = syncConfig?.hostUrl || '';
          const hostAccessEnabled = state.lanServer?.enabled === true;
          const accessUrl = hostAccessEnabled && hostUrl ? (requireToken && token ? `${hostUrl}?access=${encodeURIComponent(token)}` : hostUrl) : '';
          const qr = accessUrl ? await QRCode.toDataURL(accessUrl, { margin: 1, width: 180, color: { dark: '#0d1117', light: '#ffffff' } }) : '';
          if (active) {
            setLanNotice(accessUrl ? `LAN server running at ${hostUrl}` : '');
            setLanAccessUrl(accessUrl);
            setLanQr(qr);
          }
          return;
        }
        if (state.lanServer?.enabled || hostMode) {
          const token = state.lanServer?.token || '';
          const info = await startLanServer(desiredPort, token || '', requireToken, state.webAuth || DEFAULT_WEB_AUTH, browserEnabled);
          const showBrowserAccess = state.lanServer?.enabled === true;
          const accessUrl = showBrowserAccess && info.url ? (requireToken ? `${info.url}?access=${encodeURIComponent(token)}` : info.url) : '';
          const qr = accessUrl ? await QRCode.toDataURL(accessUrl, { margin: 1, width: 180, color: { dark: '#0d1117', light: '#ffffff' } }) : '';
          if (active) {
            setLanNotice(info.url ? `${hostMode ? 'Sync host' : 'LAN server'} running at ${info.url}` : `${hostMode ? 'Sync host' : 'LAN server'} running.`);
            setLanAccessUrl(accessUrl);
            setLanQr(qr);
          }
        } else {
          const status = await lanServerStatus();
          if (status.running) await stopLanServer();
          if (active) {
            setLanNotice('');
            setLanAccessUrl('');
            setLanQr('');
          }
        }
      } catch (error) {
        if (active) setLanError(String(error));
      } finally {
        if (active) setLanBusy(false);
      }
    };
    syncLanServer();
    return () => { active = false; };
  }, [
    state.lanServer?.enabled,
    state.lanServer?.port,
    state.lanServer?.token,
    state.lanServer?.requireToken,
    networkControlledByHost,
    syncConfig?.mode,
    syncConfig?.hostUrl,
    state.webAuth?.enabled,
    state.webAuth?.scope,
    state.webAuth?.username,
    state.webAuth?.passwordHash,
    state.webAuth?.sessionSecret,
    state.webAuth?.rememberDays,
  ]);

  return (
    <div className="settings-page">
      <Header title="Settings" subtitle="Manage workspace defaults, appearance, and system preferences." />
      {activeSection === 'workspace' && (
        <>
      <section className="panel settings-section">
        <div className="settings-section-row">
          <div className="settings-copy">
            <h2>Project Template</h2>
            <p>Configure default tabs, step tags, and checklist starters for new projects.</p>
          </div>
          <div className="settings-actions">
            <button className="secondary" onClick={() => setShowTemplatePreview(true)}>Edit Template</button>
          </div>
        </div>
      </section>
      <section className="panel settings-section">
        <div className="settings-section-row">
          <div className="settings-copy">
            <h2>Tracked Files Settings</h2>
            <p>Configure tracked file types, revision retention, linked-file snapshots, and timing.</p>
          </div>
          <div className="settings-actions">
            <button className="secondary" onClick={() => setShowRevisionSettings(true)}>Open Editor</button>
          </div>
        </div>
      </section>
      <section className="panel settings-section">
        <div className="settings-section-row">
          <div className="settings-copy">
            <h2>Color Theme</h2>
            <p>Adjust colors, preview theme tokens, or export a portable theme file.</p>
          </div>
          <div className="settings-actions">
            <button className="secondary" onClick={exportTheme}>Export</button>
            <button className="secondary" onClick={() => setShowThemeEditor(true)}>Open Editor</button>
          </div>
        </div>
      </section>
        </>
      )}
      {activeSection === 'maintenance' && (
        <>
      <section className="panel settings-section">
        <div className="settings-section-row">
          <div className="settings-copy">
            <h2>Diagnostics</h2>
            <p>Export a troubleshooting report with runtime, workspace, sync, and storage status. Secrets and workspace content are excluded.</p>
          </div>
          <div className="settings-actions">
            <button className="secondary" onClick={exportDiagnostics}>Export Diagnostics</button>
          </div>
        </div>
      </section>
      <SoftwareUpdatesSection />
      <BackupRestoreSection backupNotice={backupNotice} confirm={confirm} setBackupNotice={setBackupNotice} state={state} updateState={updateState} />
      <StorageCleanupSection confirm={confirm} hostSyncClient={hostSyncClient} selectedOrphans={selectedOrphans} setSelectedOrphans={setSelectedOrphans} setStorageScan={setStorageScan} state={state} storageScan={storageScan} />
        </>
      )}
      {activeSection === 'network' && (
        <>
      <section className="panel settings-section">
        <div className="settings-section-row">
          <div className="settings-copy">
            <h2>Multi-Computer Setup</h2>
            <p>Use this installation locally, make it the authoritative host, or pair it with another BuildBook host.</p>
          </div>
          {syncConfig && <span className={`sync-mode-badge sync-mode-${syncConfig.mode}`}>{syncConfig.mode}</span>}
        </div>
        {remoteClient ? (
          <p className="settings-note">Host and client setup must be changed from the desktop app.</p>
        ) : (
          <>
            <div className="sync-device-row">
              <label>
                This computer
                <input value={syncDeviceName} onChange={(event) => setSyncDeviceName(event.target.value)} placeholder="Workshop PC" />
              </label>
              <button className="secondary" onClick={saveDeviceName} disabled={syncBusy || !syncDeviceName.trim()}>Save Name</button>
              {syncConfig?.deviceId && <span className="settings-note">Device ID: {syncConfig.deviceId}</span>}
            </div>
            {syncClientMode ? (
              <div className="sync-client-summary">
                <div>
                  <strong>Connected Host</strong>
                  <span>{syncConfig?.hostUrl || 'Host address not set'}</span>
                </div>
                <div className="settings-actions left-actions">
                  <button className="secondary" onClick={prefetchClientCache} disabled={syncBusy}>Prefetch Client Cache</button>
                  <button className="secondary" onClick={refreshSyncDashboard} disabled={syncBusy}>Refresh Status</button>
                  <button className="danger-fill" onClick={returnToLocalMode} disabled={syncBusy}>Unlink From Host</button>
                </div>
                <p className="settings-note">Network access and web login settings are controlled by the host computer.</p>
              </div>
            ) : (
              <div className="sync-mode-actions">
                <button onClick={createHostFromThisComputer} disabled={syncBusy || !syncConfig}>Create Host from This Computer</button>
                <button className="secondary" onClick={generatePairingCode} disabled={syncBusy || syncConfig?.mode !== 'host'}>Generate Pairing Code</button>
                <button className="secondary" onClick={prefetchClientCache} disabled={syncBusy || syncConfig?.mode !== 'client'}>Prefetch Client Cache</button>
                <button className="secondary" onClick={returnToLocalMode} disabled={syncBusy || !syncConfig || syncConfig.mode === 'local'}>Use Standalone Local Data</button>
              </div>
            )}
            {syncPrefetchProgress && <p className="settings-note">{syncPrefetchProgress}</p>}
            {syncConfig?.pairingCode && syncConfig?.pairingCodeExpiresAt > Math.floor(Date.now() / 1000) && (
              <div className="sync-pairing-code">
                <strong>{syncConfig.pairingCode}</strong>
                <span>Expires {new Date(syncConfig.pairingCodeExpiresAt * 1000).toLocaleTimeString()}</span>
              </div>
            )}
            {syncConfig?.mode === 'host' && Boolean(syncConfig?.pairedDevices?.length) && (
              <div className="sync-device-list">
                {(syncConfig.pairedDevices || []).map((device) => (
                  <div key={device.deviceId} className={`sync-device-card ${device.revoked ? 'revoked' : ''}`}>
                    <div>
                      <strong>{device.deviceName || 'BuildBook Computer'}</strong>
                      <span>{device.revoked ? 'Revoked' : `Last seen ${device.lastSeenAt ? new Date(device.lastSeenAt * 1000).toLocaleString() : 'never'}`}</span>
                    </div>
                    {!device.revoked && <button className="danger-fill" onClick={() => revokeDevice(device.deviceId)} disabled={syncBusy}>Revoke</button>}
                  </div>
                ))}
              </div>
            )}
            {syncDashboard && (
              <div className="sync-dashboard">
                <div>
                  <strong>Sync Status</strong>
                  <span>{syncDashboard.pendingSync ? 'Pending local changes' : syncDashboard.mode === 'client' ? 'Connected cache' : syncDashboard.mode === 'host' ? 'Host ready' : 'Standalone'}</span>
                </div>
                {syncDashboard.mode === 'client' ? (
                  <div>
                    <strong>Paired Device</strong>
                    <span>Managed by host</span>
                  </div>
                ) : (
                  <div>
                    <strong>Paired Devices</strong>
                    <span>{(syncDashboard.pairedDevices || []).filter((device) => !device.revoked).length} active, {(syncDashboard.pairedDevices || []).filter((device) => device.revoked).length} revoked</span>
                  </div>
                )}
                {syncDashboard.mode === 'client' && (
                <div>
                  <strong>Client Cache</strong>
                  <span>{syncDashboard.cacheFileCount || 0} files, {compactBytes(syncDashboard.cacheBytes || 0)}</span>
                </div>
                )}
                {syncDashboard.hostUrl && (
                  <div>
                    <strong>Host</strong>
                    <span>{syncDashboard.hostUrl}</span>
                  </div>
                )}
                {syncDashboard.lastConnectedAt ? (
                  <div>
                    <strong>Last sync</strong>
                    <span>{new Date(syncDashboard.lastConnectedAt * 1000).toLocaleString()}</span>
                  </div>
                ) : null}
                {syncDashboard.pairingLockedUntil > Math.floor(Date.now() / 1000) && (
                  <div className="sync-warning">
                    <strong>Pairing locked</strong>
                    <span>Try again after {new Date(syncDashboard.pairingLockedUntil * 1000).toLocaleTimeString()}.</span>
                  </div>
                )}
                {syncDashboard.lastSyncError && (
                  <div className="sync-warning">
                    <strong>Last error</strong>
                    <span>{syncDashboard.lastSyncError}</span>
                  </div>
                )}
                {syncDashboard.activeCheckouts?.length ? (
                  <div className="sync-checkouts">
                    <strong>Checked Out Files</strong>
                    {syncDashboard.activeCheckouts.map((lease) => (
                      <span key={`${lease.path}-${lease.deviceId}`}>
                        {lease.path.split(/[\\/]/).pop()} by {lease.deviceName} until {new Date(lease.expiresAt * 1000).toLocaleTimeString()}
                        {syncDashboard.mode === 'host' && (
                          <button className="ghost compact-action" onClick={() => clearCheckout(lease.path)} disabled={syncBusy}>Clear</button>
                        )}
                      </span>
                    ))}
                  </div>
                ) : syncDashboard.mode === 'host' ? (
                  <div>
                    <strong>Checked Out Files</strong>
                    <span>None</span>
                  </div>
                ) : null}
                <div className="sync-dashboard-actions">
                  <button className="secondary" onClick={refreshSyncDashboard} disabled={syncBusy}>Refresh Dashboard</button>
                </div>
              </div>
            )}
            {syncConfig?.mode !== 'host' && (!syncClientMode || syncClientNeedsRepair) && <div className="sync-connect-panel">
              <div className="section-title">
                <h3>Connect to a Host</h3>
                <button className="secondary" onClick={discoverHosts} disabled={syncBusy}>{syncBusy ? 'Working...' : 'Find Hosts'}</button>
              </div>
              {syncHosts.length > 0 && (
                <div className="sync-host-list">
                  {syncHosts.map((host) => (
                    <button
                      key={host.deviceId}
                      type="button"
                      className="secondary"
                      onClick={() => setSyncHostUrl(host.url)}
                    >
                      <strong>{host.deviceName}</strong>
                      <span>{host.url}</span>
                    </button>
                  ))}
                </div>
              )}
              <div className="sync-connect-row">
                <label>
                  Host address
                  <input value={syncHostUrl} onChange={(event) => setSyncHostUrl(event.target.value)} placeholder={`http://192.168.1.20:${BUILDBOOK_SYNC_PORT}`} />
                </label>
                <label>
                  Pairing code
                  <input value={syncPairingCode} onChange={(event) => setSyncPairingCode(event.target.value)} placeholder="8 digit code from host" />
                </label>
                <button onClick={connectToHost} disabled={syncBusy || !syncHostUrl.trim() || !syncPairingCode.trim()}>Connect</button>
              </div>
            </div>}
          </>
        )}
        {syncNotice && <p className="success-text">{syncNotice}</p>}
        {syncError && <p className="error-text">{syncError}</p>}
      </section>
      <section className="panel settings-section">
        <div className="settings-section-row">
          <div className="settings-copy">
            <h2>Local Network Access</h2>
            <p>Serve BuildBook to devices on your Wi-Fi. Leave off unless actively in use.</p>
          </div>
          {!networkControlledByHost && <div className="settings-actions">
            <button
              className={state.lanServer?.enabled ? 'danger-fill' : 'secondary'}
              onClick={toggleLanServer}
              disabled={lanBusy}
            >
              {lanBusy ? 'Working...' : state.lanServer?.enabled ? 'Turn Off' : 'Turn On'}
            </button>
          </div>}
        </div>
        {networkControlledByHost ? (
          lanAccessUrl ? (
            <div className="lan-access-box">
              {lanQr && <img src={lanQr} alt="BuildBook LAN access QR code" />}
              <div>
                <strong>Address</strong>
                <p>{lanAccessUrl}</p>
              </div>
            </div>
          ) : (
            <p className="settings-note">Local access is disabled on the host computer.</p>
          )
        ) : (
          <>
            <div className="lan-settings-grid">
              <label>
                Port
                <input
                  type="number"
                  min="1024"
                  max="65535"
                  value={state.lanServer?.port || 8787}
                  onChange={(event) => updateLanServer({ port: Number(event.target.value) || 8787 })}
                  disabled={state.lanServer?.enabled || syncHostMode}
                />
              </label>
              <button className="secondary" onClick={regenerateLanToken} disabled={lanBusy}>
                Regenerate Access Code
              </button>
            </div>
            <label className="check-row">
              <input
                type="checkbox"
                checked={state.lanServer?.requireToken !== false}
                onChange={(event) => updateLanServer({ requireToken: event.target.checked })}
              />
              Require access token
            </label>
            {syncHostMode && <p className="settings-note">Multi-computer sync runs on port {BUILDBOOK_SYNC_PORT}. Browser access can be toggled here without disconnecting paired computers.</p>}
            {state.lanServer?.enabled && (
              <div className="lan-access-box">
                {lanQr && <img src={lanQr} alt="BuildBook LAN access QR code" />}
                <div>
                  <strong>Address</strong>
                  <p>{lanNotice.replace('LAN server running at ', '')}</p>
                  <strong>Access URL</strong>
                  <p>{lanAccessUrl}</p>
                  <span>{state.lanServer?.requireToken === false ? 'Token is off. Anyone on the network can open this address.' : 'Scan the QR code once. The phone browser remembers the access code.'}</span>
                </div>
              </div>
            )}
          </>
        )}
        {!networkControlledByHost && lanNotice && <p className="success-text">{lanNotice}</p>}
        {lanError && <p className="error-text">{lanError}</p>}
        {!networkControlledByHost && <p>Use the shown address from your phone while connected to the same Wi-Fi network.</p>}
      </section>
      <WebLoginSection networkControlledByHost={networkControlledByHost} remoteClient={remoteClient} state={state} updateState={updateState} />
        </>
      )}
      {activeSection === 'maintenance' && (
        <>
      <section className="panel settings-section">
        <div className="settings-section-row">
          <div className="settings-copy">
            <h2>Background Operation</h2>
            <p>Keep BuildBook available from the tray when the desktop window is closed.</p>
          </div>
          <label className="check-row settings-toggle">
            <input
              type="checkbox"
              checked={Boolean(state.closeToTray)}
              onChange={(event) => updateState((current) => ({ ...current, closeToTray: event.target.checked }))}
            />
            Keep running in tray
          </label>
        </div>
      </section>
      <ResetSection confirm={confirm} hostSyncClient={hostSyncClient} setBackupNotice={setBackupNotice} setSelectedOrphans={setSelectedOrphans} setStorageScan={setStorageScan} updateState={updateState} />
        </>
      )}
      {showTemplatePreview && (
        <TemplatePreviewModal
          template={state.template}
          onClose={() => setShowTemplatePreview(false)}
          onUpdate={updateTemplate}
        />
      )}
      {showThemeEditor && (
        <ThemeEditorModal
          theme={state.theme}
          onClose={() => setShowThemeEditor(false)}
          onSave={updateTheme}
        />
      )}
      {showRevisionSettings && (
        <RevisionSettingsModal
          revisionSettings={state.revisionSettings}
          projects={state.projects}
          template={state.template}
          onUpdateTemplate={updateTemplate}
          onClose={() => setShowRevisionSettings(false)}
          onSave={updateRevisionSettings}
        />
      )}
    </div>
  );
}

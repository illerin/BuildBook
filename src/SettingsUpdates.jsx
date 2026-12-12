import React, { useState } from 'react';
import { relaunch } from '@tauri-apps/plugin-process';
import { check as checkForTauriUpdate } from '@tauri-apps/plugin-updater';
import { APP_VERSION } from './data';
import { openExternalUrl } from './desktop';
import { BusyNotice } from './sharedUi';
import {
  GITHUB_LATEST_RELEASE_API,
  GITHUB_REPOSITORY_URL,
  appReleaseChannel,
  fetchReleaseSummary,
  isNewerVersion,
} from './update';

export function SoftwareUpdatesSection({  }) {
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateNotice, setUpdateNotice] = useState('');
  const [updateError, setUpdateError] = useState('');
  const [availableReleaseUrl, setAvailableReleaseUrl] = useState('');
  const [availableUpdate, setAvailableUpdate] = useState(null);
  const [updateProgress, setUpdateProgress] = useState('');

  const checkForUpdates = async () => {
    setUpdateBusy(true);
    setUpdateNotice('');
    setUpdateError('');
    setAvailableReleaseUrl('');
    setAvailableUpdate(null);
    setUpdateProgress('');
    try {
      const channel = appReleaseChannel();
      let releaseSummary = null;
      try {
        releaseSummary = await fetchReleaseSummary();
      } catch {
        releaseSummary = null;
      }
      const latestLive = releaseSummary?.live?.tag_name || '';
      const liveReference = latestLive ? ` Latest live: ${latestLive}.` : '';
      if (window.__TAURI_INTERNALS__) {
        const update = await checkForTauriUpdate();
        const release = channel === 'test' ? releaseSummary?.test : releaseSummary?.live;
        const latestVersion = release?.tag_name || release?.name || '';
        if (update) {
          setAvailableUpdate(update);
          setAvailableReleaseUrl(GITHUB_REPOSITORY_URL);
          setUpdateNotice(`${channel === 'test' ? 'Test update' : 'Update'} available: v${update.version}. Installed: v${APP_VERSION}.${liveReference}`);
        } else if (latestVersion && isNewerVersion(latestVersion, APP_VERSION)) {
          setAvailableReleaseUrl(release?.html_url || GITHUB_REPOSITORY_URL);
          setUpdateNotice(`${channel === 'test' ? 'Test update' : 'Update'} available: ${latestVersion}. Installed: v${APP_VERSION}. Installer metadata is not available yet; open the release page to install manually.${liveReference}`);
        } else {
          setUpdateNotice(`BuildBook ${channel} channel is up to date. Installed: v${APP_VERSION}.${liveReference}`);
        }
        return;
      }
      let release = channel === 'test' ? releaseSummary?.test : releaseSummary?.live;
      if (!release && channel === 'live') {
        const response = await fetch(GITHUB_LATEST_RELEASE_API, {
          headers: { Accept: 'application/vnd.github+json' },
        });
        if (response.status !== 404) {
          if (!response.ok) throw new Error(`Could not check updates. GitHub returned ${response.status}.`);
          release = await response.json();
        }
      }
      if (!release) {
        setUpdateNotice('No published BuildBook releases found yet.');
        return;
      }
      const latestVersion = release.tag_name || release.name || '';
      if (isNewerVersion(latestVersion, APP_VERSION)) {
        setUpdateNotice(`${channel === 'test' ? 'Test update' : 'Update'} available: ${latestVersion}. Installed: v${APP_VERSION}.${liveReference}`);
        setAvailableReleaseUrl(GITHUB_REPOSITORY_URL);
      } else {
        setUpdateNotice(`BuildBook ${channel} channel is up to date. Installed: v${APP_VERSION}.${liveReference}`);
      }
    } catch (error) {
      setUpdateError(String(error));
    } finally {
      setUpdateBusy(false);
    }
  };

  const installUpdate = async () => {
    if (!availableUpdate) return;
    setUpdateBusy(true);
    setUpdateError('');
    setUpdateProgress('Preparing update download...');
    try {
      let received = 0;
      let total = 0;
      await availableUpdate.downloadAndInstall((event) => {
        if (event.event === 'Started') {
          total = event.data.contentLength || 0;
          setUpdateProgress('Downloading update...');
        } else if (event.event === 'Progress') {
          received += event.data.chunkLength || 0;
          const percent = total ? Math.min(100, Math.round((received / total) * 100)) : 0;
          setUpdateProgress(total ? `Downloading update... ${percent}%` : 'Downloading update...');
        } else if (event.event === 'Finished') {
          setUpdateProgress('Installing update...');
        }
      });
      setUpdateNotice('Update installed. Restarting BuildBook...');
      await relaunch();
    } catch (error) {
      setUpdateProgress('');
      setUpdateError(String(error));
    } finally {
      setUpdateBusy(false);
    }
  };

  return (
    <>
      <section className="panel settings-section">
        <div className="settings-section-row">
          <div className="settings-copy">
            <h2>Software Updates</h2>
            <p>Check GitHub Releases for a newer BuildBook installer.</p>
          </div>
          <div className="settings-actions">
            <button className="secondary" onClick={checkForUpdates} disabled={updateBusy}>{updateBusy ? 'Checking...' : 'Check for Updates'}</button>
            {availableUpdate && <button onClick={installUpdate} disabled={updateBusy}>Install Update</button>}
            {availableReleaseUrl && <button className="secondary" onClick={() => openExternalUrl(availableReleaseUrl)}>Open Repo Page</button>}
          </div>
        </div>
        <p className="settings-note">BuildBook v{APP_VERSION} is installed.</p>
        {updateBusy && <BusyNotice label={updateProgress || 'Checking for updates...'} />}
        {updateNotice && <p className="success-text">{updateNotice}</p>}
        {updateError && <p className="error-text">{updateError}</p>}
      </section>
    </>
  );
}

import React, { useState } from 'react';
import { cleanupOrphanedFiles, openStoredFile, scanStorage } from './desktop';
import { collectReferencedPaths } from './stateReferences';

export function StorageCleanupSection({ confirm, hostSyncClient, selectedOrphans, setSelectedOrphans, setStorageScan, state, storageScan }) {
  const [storageBusy, setStorageBusy] = useState(false);
  const [storageError, setStorageError] = useState('');

  const runStorageScan = async () => {
    setStorageBusy(true);
    setStorageError('');
    try {
      const scan = await scanStorage(collectReferencedPaths(state));
      setStorageScan(scan);
      setSelectedOrphans(new Set((scan.orphans || []).slice(0, 80).map((file) => file.path)));
    } catch (error) {
      setStorageError(String(error));
    } finally {
      setStorageBusy(false);
    }
  };

  const runStorageCleanup = async () => {
    const deletePaths = [...selectedOrphans];
    if (!deletePaths.length) return;
    const confirmed = await confirm({
      title: 'Delete selected files',
      message: `Delete ${deletePaths.length} selected unreferenced stored files?`,
      confirmLabel: 'Delete Selected',
      danger: true,
    });
    if (!confirmed) return;
    setStorageBusy(true);
    setStorageError('');
    try {
      const scan = await cleanupOrphanedFiles(collectReferencedPaths(state), deletePaths);
      setStorageScan(scan);
      setSelectedOrphans(new Set((scan.orphans || []).slice(0, 80).map((file) => file.path)));
    } catch (error) {
      setStorageError(String(error));
    } finally {
      setStorageBusy(false);
    }
  };

  const runFullStorageCleanup = async () => {
    const deletePaths = (storageScan?.orphans || []).map((file) => file.path);
    if (!deletePaths.length) return;
    const confirmed = await confirm({
      title: 'Delete all orphaned files',
      message: `Delete all ${deletePaths.length} orphaned stored files? This cannot be undone.`,
      confirmLabel: 'Delete All',
      danger: true,
    });
    if (!confirmed) return;
    setStorageBusy(true);
    setStorageError('');
    try {
      const scan = await cleanupOrphanedFiles(collectReferencedPaths(state), deletePaths);
      setStorageScan(scan);
      setSelectedOrphans(new Set());
    } catch (error) {
      setStorageError(String(error));
    } finally {
      setStorageBusy(false);
    }
  };

  const toggleOrphan = (path) => {
    setSelectedOrphans((current) => {
      const next = new Set(current);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  return (
    <>
      <section className="panel settings-section">
        <div className="settings-section-row">
          <div className="settings-copy">
            <h2>Storage Cleanup</h2>
            <p>Find orphaned files and thumbnails no longer referenced by any project.</p>
          </div>
          <div className="settings-actions">
            <button
              className="secondary"
              onClick={runStorageScan}
              disabled={storageBusy || hostSyncClient}
              title={hostSyncClient ? 'This setting is only editable on the host computer.' : undefined}
            >
              {storageBusy ? 'Working...' : 'Scan Storage'}
            </button>
            {storageScan && <button onClick={runStorageCleanup} disabled={storageBusy || !selectedOrphans.size}>Delete Selected</button>}
            {storageScan && <button className="danger-fill" onClick={runFullStorageCleanup} disabled={storageBusy || !storageScan.orphans?.length}>Delete All Orphaned Files</button>}
          </div>
        </div>
        {storageScan && (
          <div className="settings-list">
            <span>{storageScan.fileCount} stored files, {Math.round(storageScan.totalBytes / 1024 / 1024)} MB total.</span>
            <span>{storageScan.orphanCount} orphan files, {Math.round(storageScan.orphanBytes / 1024 / 1024)} MB recoverable.</span>
            {storageScan.deletedCount ? <span>{storageScan.deletedCount} files deleted.</span> : null}
          </div>
        )}
        {storageScan?.orphans?.length ? (
          <div className="orphan-file-list">
            <div className="orphan-toolbar">
              <button type="button" className="ghost" onClick={() => setSelectedOrphans(new Set((storageScan.orphans || []).slice(0, 80).map((file) => file.path)))}>Select Visible</button>
              <button type="button" className="ghost" onClick={() => setSelectedOrphans(new Set())}>Select None</button>
              <span>{selectedOrphans.size} selected</span>
            </div>
            {storageScan.orphans.slice(0, 80).map((file) => (
              <label key={file.path} className="orphan-file-row">
                <input type="checkbox" checked={selectedOrphans.has(file.path)} onChange={() => toggleOrphan(file.path)} />
                <span>{file.relativePath || file.name}</span>
                <small>{Math.max(1, Math.round(file.size / 1024))} KB</small>
                <small>{file.modifiedAt ? new Date(Number(file.modifiedAt)).toLocaleDateString() : ''}</small>
                <button
                  type="button"
                  className="ghost"
                  onClick={async (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    try {
                      await openStoredFile(file.path);
                    } catch (error) {
                      setStorageError(String(error));
                    }
                  }}
                >
                  Open
                </button>
              </label>
            ))}
            {storageScan.orphans.length > 80 && <p>{storageScan.orphans.length - 80} more orphan files hidden. Only visible checked files will be cleaned.</p>}
          </div>
        ) : null}
        {storageError && <p className="error-text">{storageError}</p>}
        {hostSyncClient && <p className="settings-note">Storage cleanup must be run on the host computer.</p>}
      </section>
    </>
  );
}

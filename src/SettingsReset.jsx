import React, { useState } from 'react';
import { DEFAULT_STATE, normalizeState } from './data';
import { resetManagedStorage } from './desktop';

export function ResetSection({ confirm, hostSyncClient, setBackupNotice, setSelectedOrphans, setStorageScan, updateState }) {
  const [showFullReset, setShowFullReset] = useState(false);
  const [resetPhrase, setResetPhrase] = useState('');
  const [resetBusy, setResetBusy] = useState(false);
  const [resetError, setResetError] = useState('');

  const runFullReset = async () => {
    if (resetPhrase.trim() !== 'delete all') return;
    setResetBusy(true);
    setResetError('');
    try {
      const resetResult = await resetManagedStorage();
      updateState(() => normalizeState(JSON.parse(JSON.stringify(DEFAULT_STATE))));
      setStorageScan(null);
      setSelectedOrphans(new Set());
      const retainedCount = resetResult?.retainedFiles?.length || 0;
      setBackupNotice(retainedCount
        ? `BuildBook has been reset. ${retainedCount} file${retainedCount === 1 ? '' : 's'} still in use could not be deleted; close other programs and run storage cleanup later.`
        : 'BuildBook has been reset to first-install defaults.');
      setShowFullReset(false);
      setResetPhrase('');
    } catch (error) {
      setResetError(String(error));
    } finally {
      setResetBusy(false);
    }
  };

  return (
    <>
      <section className="panel settings-section danger-settings">
        <div className="settings-section-row">
          <div className="settings-copy">
            <h2>Reset BuildBook</h2>
            <p>Delete managed uploads and restore all projects, parts, categories, and settings to first-install defaults.</p>
          </div>
          <div className="settings-actions">
            <button className="danger-fill" disabled={hostSyncClient} title={hostSyncClient ? 'This setting is only editable on the host computer.' : undefined} onClick={() => {
              setResetError('');
              setResetPhrase('');
              setShowFullReset(true);
            }}>Full Reset</button>
          </div>
        </div>
        {hostSyncClient && <p className="settings-note">A full reset must be started on the host computer.</p>}
      </section>
      {showFullReset && (
        <div className="modal-overlay" onClick={(event) => event.target === event.currentTarget && !resetBusy && setShowFullReset(false)}>
          <div className="modal compact-modal reset-modal">
            <h2>Reset BuildBook</h2>
            <p>This permanently deletes all uploaded BuildBook data and resets the app to default settings. Files linked outside BuildBook are not deleted.</p>
            <label>
              Type delete all to confirm
              <input autoFocus value={resetPhrase} onChange={(event) => setResetPhrase(event.target.value)} placeholder="delete all" disabled={resetBusy} />
            </label>
            {resetError && <p className="error-text">{resetError}</p>}
            <div className="modal-footer">
              <button className="secondary" disabled={resetBusy} onClick={() => setShowFullReset(false)}>Cancel</button>
              <button className="danger-fill" disabled={resetBusy || resetPhrase.trim() !== 'delete all'} onClick={runFullReset}>
                {resetBusy ? 'Resetting...' : 'Delete All and Reset'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

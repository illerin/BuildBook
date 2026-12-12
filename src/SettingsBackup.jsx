import React, { useState } from 'react';
import { buildWebFullBackupPackage, readFullBackupPackage } from './compatibilityBackup';
import { APP_VERSION, normalizeState } from './data';
import { downloadBytes } from './desktop';
import { BusyNotice } from './sharedUi';

export function BackupRestoreSection({ backupNotice, confirm, setBackupNotice, state, updateState }) {
  const [restoreError, setRestoreError] = useState('');
  const [backupExportBusy, setBackupExportBusy] = useState(false);
  const [backupRestoreBusy, setBackupRestoreBusy] = useState(false);

  const exportBackup = async () => {
    setBackupExportBusy(true);
    setRestoreError('');
    setBackupNotice('');
    try {
      const bytes = await buildWebFullBackupPackage(state);
      downloadBytes(`buildbook-full-backup-v${APP_VERSION}.zip`, bytes, 'application/zip');
      setBackupNotice('Full backup exported successfully.');
    } catch (error) {
      setRestoreError(String(error));
    } finally {
      setBackupExportBusy(false);
    }
  };

  const restoreBackup = async (file) => {
    if (!file) return;
    const confirmed = await confirm({
      title: 'Restore backup',
      message: 'Restore will replace all current BuildBook data with this backup, including projects, parts, files, images, documents, imports, and settings. Continue?',
      confirmLabel: 'Restore',
      danger: true,
    });
    if (!confirmed) return;
    setBackupRestoreBusy(true);
    setRestoreError('');
    setBackupNotice('');
    try {
      const restored = file.name.toLowerCase().endsWith('.zip')
        ? await readFullBackupPackage(file)
        : normalizeState(JSON.parse(await file.text()), { preserveImportedCategories: true });
      updateState(() => restored);
      setBackupNotice('Backup restored successfully.');
    } catch (error) {
      setRestoreError(String(error));
    } finally {
      setBackupRestoreBusy(false);
    }
  };

  return (
    <>
      <section className="panel settings-section">
        <div className="settings-section-row">
          <div className="settings-copy">
            <h2>Backup and Restore</h2>
            <p>Export a portable zip of project data and assets, or restore from a prior backup.</p>
          </div>
          <div className="settings-actions">
            <label className={`file-picker header-picker settings-file-action ${backupExportBusy || backupRestoreBusy ? 'disabled-picker' : ''}`}>
              <input
                type="file"
                accept=".zip,.json"
                disabled={backupExportBusy || backupRestoreBusy}
                onChange={(event) => {
                  restoreBackup(event.target.files?.[0]);
                  event.target.value = '';
                }}
              />
              {backupRestoreBusy ? 'Restoring...' : 'Restore'}
            </label>
            <button className="secondary" onClick={exportBackup} disabled={backupExportBusy || backupRestoreBusy}>{backupExportBusy ? 'Exporting...' : 'Export Backup'}</button>
          </div>
        </div>
        {backupRestoreBusy && <BusyNotice label="Restoring backup..." />}
        {backupNotice && <p className="success-text">{backupNotice}</p>}
        {restoreError && <p className="error-text">{restoreError}</p>}
      </section>
    </>
  );
}

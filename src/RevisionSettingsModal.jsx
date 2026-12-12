import React, { useMemo, useRef, useState } from 'react';
import { makeId } from './data';
import { normalizeRevisionSettings, projectTrackedStorageRows } from './revisionHelpers';
import { cssColor } from './theme';

export function RevisionSettingsModal({ revisionSettings, projects, template, onUpdateTemplate, onClose, onSave }) {
  const [draft, setDraft] = useState(() => normalizeRevisionSettings(revisionSettings));
  const [newTracker, setNewTracker] = useState({ name: '', extensions: '' });
  const [dragTrackerId, setDragTrackerId] = useState('');
  const [dragTrackerOverId, setDragTrackerOverId] = useState('');
  const [dragTrackerPosition, setDragTrackerPosition] = useState('before');
  const trackerDragRef = useRef(null);
  const overridingProjects = projects.filter((project) => project.revisionSettingsOverride);
  const projectStorage = useMemo(() => (
    projects
      .map((project) => ({
        id: project.id,
        name: project.name,
        rows: projectTrackedStorageRows(project).slice(0, 3),
        totalBytes: projectTrackedStorageRows(project).reduce((total, row) => total + row.size, 0),
      }))
      .filter((project) => project.totalBytes > 0)
      .sort((a, b) => b.totalBytes - a.totalBytes || a.name.localeCompare(b.name))
  ), [projects]);
  const addTracker = () => {
    if (!newTracker.name.trim()) return;
    onUpdateTemplate({
      fileTrackers: [
        ...template.fileTrackers,
        { id: makeId('tracker'), name: newTracker.name.trim(), extensions: newTracker.extensions.trim(), color: cssColor('--accent', '#4da3ff'), programPath: '' },
      ],
    });
    setNewTracker({ name: '', extensions: '' });
  };
  const updateTracker = (trackerId, patch) => {
    onUpdateTemplate({
      fileTrackers: template.fileTrackers.map((tracker) => tracker.id === trackerId ? { ...tracker, ...patch } : tracker),
    });
  };
  const reorderTracker = (sourceId, targetId, position = 'before') => {
    if (!sourceId || !targetId || sourceId === targetId) return;
    const current = [...template.fileTrackers];
    const sourceIndex = current.findIndex((tracker) => tracker.id === sourceId);
    let targetIndex = current.findIndex((tracker) => tracker.id === targetId);
    if (sourceIndex < 0 || targetIndex < 0) return;
    const [moved] = current.splice(sourceIndex, 1);
    targetIndex = current.findIndex((tracker) => tracker.id === targetId);
    current.splice(targetIndex + (position === 'after' ? 1 : 0), 0, moved);
    onUpdateTemplate({ fileTrackers: current });
  };
  const trackerDropAtPoint = (x, y) => {
    const row = document.elementFromPoint(x, y)?.closest?.('[data-template-tracker-id]');
    if (!row) return { id: '', position: 'before' };
    const rect = row.getBoundingClientRect();
    return { id: row.dataset.templateTrackerId || '', position: y > rect.top + rect.height / 2 ? 'after' : 'before' };
  };
  const startTrackerDrag = (event, trackerId) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    trackerDragRef.current = { trackerId };
    setDragTrackerId(trackerId);
    setDragTrackerOverId('');
    setDragTrackerPosition('before');
  };
  const moveTrackerDrag = (event) => {
    const drag = trackerDragRef.current;
    if (!drag) return;
    const target = trackerDropAtPoint(event.clientX, event.clientY);
    setDragTrackerOverId(target.id && target.id !== drag.trackerId ? target.id : '');
    setDragTrackerPosition(target.position);
  };
  const endTrackerDrag = (event) => {
    const drag = trackerDragRef.current;
    if (!drag) return;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    const target = trackerDropAtPoint(event.clientX, event.clientY);
    reorderTracker(drag.trackerId, dragTrackerOverId || target.id, dragTrackerPosition || target.position);
    trackerDragRef.current = null;
    setDragTrackerId('');
    setDragTrackerOverId('');
    setDragTrackerPosition('before');
  };

  return (
    <div className="modal-overlay" onClick={(event) => event.target === event.currentTarget && onClose()}>
      <div className="modal theme-modal revision-modal">
        <div className="section-title">
          <h2>Tracked Files Settings</h2>
          <button className="ghost" onClick={onClose}>Close</button>
        </div>
        <div className="revision-sections">
          <section className="revision-card">
            <h3>Retention</h3>
            <div className="revision-settings-grid">
              <label className="revision-field">
                <span>Stored revisions</span>
                <input
                  type="number"
                  min="1"
                  value={draft.maxRevisions}
                  onChange={(event) => setDraft((current) => ({ ...current, maxRevisions: Math.max(1, Number(event.target.value) || 1) }))}
                />
              </label>
              <label className="revision-field">
                <span>Retention mode</span>
                <select value={draft.retentionMode} onChange={(event) => setDraft((current) => ({ ...current, retentionMode: event.target.value === 'hybrid' ? 'hybrid' : 'last-n' }))}>
                  <option value="last-n">Last N revisions</option>
                  <option value="hybrid">Hybrid trim</option>
                </select>
              </label>
            </div>
            <label className="revision-toggle-row">
              <input type="checkbox" checked={draft.saveAllRevisions} onChange={(event) => setDraft((current) => ({ ...current, saveAllRevisions: event.target.checked }))} />
              <div>
                <strong>Save all revisions</strong>
                <span>Ignore trimming and keep every stored revision.</span>
              </div>
            </label>
            <p className="revision-note">
              {draft.retentionMode === 'hybrid'
                ? `Hybrid mode keeps the last saved revision for each of the last 7 days, one per older month, and the newest ${draft.maxRevisions} revisions overall.`
                : `Standard mode keeps the newest ${draft.maxRevisions} revisions for each tracked item.`}
            </p>
          </section>
          <section className="revision-card">
            <h3>Capture</h3>
            <label className="revision-toggle-row">
              <input type="checkbox" checked={draft.trackLinkedFiles} onChange={(event) => setDraft((current) => ({ ...current, trackLinkedFiles: event.target.checked }))} />
              <div>
                <strong>Track linked files and folders</strong>
                <span>Keep live links for open actions, but store BuildBook snapshots for revision history.</span>
              </div>
            </label>
            <label className="revision-toggle-row">
              <input type="checkbox" checked={draft.delayEnabled} onChange={(event) => setDraft((current) => ({ ...current, delayEnabled: event.target.checked }))} />
              <div>
                <strong>Delay repeat revision checks</strong>
                <span>Wait after a saved revision before checking the same tracked item again.</span>
              </div>
            </label>
            <label className="revision-field revision-delay-field">
              <span>Delay minutes</span>
              <input
                type="number"
                min="1"
                value={draft.delayMinutes}
                disabled={!draft.delayEnabled}
                onChange={(event) => setDraft((current) => ({ ...current, delayMinutes: Math.max(1, Number(event.target.value) || 1) }))}
              />
            </label>
          </section>
        </div>
        <section className="revision-card tracked-files-editor">
          <h3>Tracked File Types</h3>
          <div className="tracker-row">
            <input value={newTracker.name} onChange={(event) => setNewTracker((current) => ({ ...current, name: event.target.value }))} placeholder="Tracker name" />
            <input value={newTracker.extensions} onChange={(event) => setNewTracker((current) => ({ ...current, extensions: event.target.value }))} placeholder=".pdf,.dxf" />
            <button onClick={addTracker}>Add</button>
          </div>
          <div className="tracked-files-list">
            {template.fileTrackers.map((tracker) => (
              <div
                key={tracker.id}
                data-template-tracker-id={tracker.id}
                className={`tracker-edit-row ${dragTrackerId === tracker.id ? 'dragging' : ''} ${dragTrackerOverId === tracker.id ? `drop-${dragTrackerPosition}` : ''}`}
              >
                <span
                  className="drag-handle"
                  title="Drag to reorder"
                  onPointerDown={(event) => startTrackerDrag(event, tracker.id)}
                  onPointerMove={moveTrackerDrag}
                  onPointerUp={endTrackerDrag}
                  onPointerCancel={endTrackerDrag}
                >
                  ::
                </span>
                <input value={tracker.name} onChange={(event) => updateTracker(tracker.id, { name: event.target.value })} placeholder="Tracker name" />
                <input value={tracker.extensions || ''} onChange={(event) => updateTracker(tracker.id, { extensions: event.target.value })} placeholder=".pdf,.dxf" />
                <button className="ghost danger-button" onClick={() => onUpdateTemplate({ fileTrackers: template.fileTrackers.filter((item) => item.id !== tracker.id) })}>Delete</button>
              </div>
            ))}
          </div>
        </section>
        <div className="settings-list revision-summary">
          <span>Projects overriding these settings: {overridingProjects.length ? overridingProjects.map((project) => project.name).join(', ') : 'None'}</span>
        </div>
        <div className="revision-storage-list">
          <h3>Tracked File Storage by Project</h3>
          {projectStorage.length ? projectStorage.map((project) => (
            <div key={project.id} className="revision-storage-row">
              <div>
                <strong>{project.name}</strong>
                <span>{Math.max(1, Math.round(project.totalBytes / 1024))} KB</span>
              </div>
              <ul>
                {project.rows.map((row) => (
                  <li key={row.key}>
                    <span>{row.name}</span>
                    <small>{Math.max(1, Math.round(row.size / 1024))} KB</small>
                  </li>
                ))}
              </ul>
            </div>
          )) : <p>No tracked project files yet.</p>}
        </div>
        <div className="modal-footer">
          <button className="secondary" onClick={onClose}>Cancel</button>
          <button onClick={() => { onSave(draft); onClose(); }}>Save</button>
        </div>
      </div>
    </div>
  );
}

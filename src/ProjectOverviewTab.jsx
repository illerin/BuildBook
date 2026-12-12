import React, { useEffect, useState } from 'react';
import { useAppConfirm } from './ConfirmDialog';
import { fileTrackerLabel, makeId } from './data';
import { openStoredFile } from './desktop';
import { notesPatchFromSheets } from './projectNoteHelpers';
import { projectNoteSheets } from './projectNotes';
import { saveRichTextImageSource } from './richText';
import { RichTextEditor } from './RichTextEditor';
import { downloadStoredProjectFile } from './projectFileHelpers';

export function ProjectTagControls({ project, steps, onToggle, className = '' }) {
  return (
    <section className={`project-tags-panel ${className}`}>
      <h3>Project Tags</h3>
      <div className="step-tags quick-tag-grid">
        {steps.map((step) => (
          <button key={step} className={project.activeSteps.includes(step) ? 'tag active' : 'tag'} onClick={() => onToggle(step)}>
            {step}
          </button>
        ))}
      </div>
      {!project.activeSteps.length && <p>No quick tags selected yet.</p>}
    </section>
  );
}

export function ProjectOverviewTab({ project, template, onUpdate }) {
  const confirm = useAppConfirm();
  const [newChecklist, setNewChecklist] = useState('');
  const [showCompleted, setShowCompleted] = useState(false);
  const [recentlyCompleted, setRecentlyCompleted] = useState([]);
  const [activeNoteSheetId, setActiveNoteSheetId] = useState('');
  const [editingNoteSheetId, setEditingNoteSheetId] = useState('');
  const [draggingNoteSheetId, setDraggingNoteSheetId] = useState('');
  const visibleChecklist = showCompleted
    ? [...project.checklist].sort((a, b) => (b.completedAt || '').localeCompare(a.completedAt || ''))
    : project.checklist.filter((item) => !item.completedAt || recentlyCompleted.includes(item.id));
  const latestFiles = project.files.filter((file) => file.latest);
  const noteSheets = projectNoteSheets(project);
  const activeNoteSheet = noteSheets.find((sheet) => sheet.id === activeNoteSheetId) || noteSheets[0];

  useEffect(() => {
    if (!noteSheets.some((sheet) => sheet.id === activeNoteSheetId)) {
      setActiveNoteSheetId(noteSheets[0]?.id || '');
    }
  }, [activeNoteSheetId, noteSheets]);

  const addChecklistItem = () => {
    if (!newChecklist.trim()) return;
    onUpdate({ checklist: [...project.checklist, { id: makeId('check'), text: newChecklist.trim(), completedAt: '' }] });
    setNewChecklist('');
  };

  const completeChecklistItem = (itemId) => {
    setRecentlyCompleted((current) => [...current, itemId]);
    onUpdate({
      checklist: project.checklist.map((item) =>
        item.id === itemId ? { ...item, completedAt: new Date().toISOString() } : item,
      ),
    });
    window.setTimeout(() => {
      setRecentlyCompleted((current) => current.filter((id) => id !== itemId));
    }, 3000);
  };

  const addNoteImage = async (file) => {
    if (!file) return;
    return saveRichTextImageSource(file, `project-note-images/${project.id}`);
  };

  const updateNoteSheets = (sheets) => onUpdate(notesPatchFromSheets(sheets));

  const addNoteSheet = () => {
    const sheet = { id: makeId('note-sheet'), title: `Notes ${noteSheets.length + 1}`, content: '' };
    updateNoteSheets([...noteSheets, sheet]);
    setActiveNoteSheetId(sheet.id);
    setEditingNoteSheetId(sheet.id);
  };

  const renameNoteSheet = (sheetId, title) => {
    updateNoteSheets(noteSheets.map((sheet) => (
      sheet.id === sheetId ? { ...sheet, title: title.trim() || sheet.title } : sheet
    )));
    setEditingNoteSheetId('');
  };

  const updateNoteSheetContent = (sheetId, content) => {
    updateNoteSheets(noteSheets.map((sheet) => (sheet.id === sheetId ? { ...sheet, content } : sheet)));
  };

  const deleteNoteSheet = async (sheetId) => {
    if (noteSheets.length <= 1) return;
    const sheet = noteSheets.find((item) => item.id === sheetId);
    const confirmed = await confirm({
      title: 'Delete note sheet',
      message: `Delete "${sheet?.title || 'this note sheet'}"?`,
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!confirmed) return;
    const nextSheets = noteSheets.filter((item) => item.id !== sheetId);
    updateNoteSheets(nextSheets);
    setActiveNoteSheetId(nextSheets[0]?.id || '');
  };

  const moveNoteSheet = (sourceId, targetId) => {
    if (!sourceId || !targetId || sourceId === targetId) return;
    const sourceIndex = noteSheets.findIndex((sheet) => sheet.id === sourceId);
    const targetIndex = noteSheets.findIndex((sheet) => sheet.id === targetId);
    if (sourceIndex < 0 || targetIndex < 0) return;
    const nextSheets = [...noteSheets];
    const [moved] = nextSheets.splice(sourceIndex, 1);
    nextSheets.splice(targetIndex, 0, moved);
    updateNoteSheets(nextSheets);
  };

  return (
    <div className="dashboard-grid">
      <article className="notes-card">
        <div className="note-sheet-tabs">
          {noteSheets.map((sheet, index) => (
            <div
              key={sheet.id}
              className={`note-sheet-tab ${activeNoteSheet?.id === sheet.id ? 'active' : ''} ${draggingNoteSheetId === sheet.id ? 'dragging' : ''}`}
              draggable
              onDragStart={(event) => {
                setDraggingNoteSheetId(sheet.id);
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('text/plain', sheet.id);
              }}
              onDragOver={(event) => {
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
              }}
              onDrop={(event) => {
                event.preventDefault();
                moveNoteSheet(event.dataTransfer.getData('text/plain') || draggingNoteSheetId, sheet.id);
                setDraggingNoteSheetId('');
              }}
              onDragEnd={() => setDraggingNoteSheetId('')}
            >
              {editingNoteSheetId === sheet.id ? (
                <input
                  autoFocus
                  defaultValue={sheet.title}
                  onBlur={(event) => renameNoteSheet(sheet.id, event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') event.currentTarget.blur();
                    if (event.key === 'Escape') setEditingNoteSheetId('');
                  }}
                />
              ) : (
                <button className="note-sheet-name" onClick={() => setActiveNoteSheetId(sheet.id)} onDoubleClick={() => setEditingNoteSheetId(sheet.id)}>
                  {sheet.title}
                </button>
              )}
              {index > 0 && <button className="ghost note-sheet-delete" title="Delete note sheet" onClick={() => deleteNoteSheet(sheet.id)}>x</button>}
            </div>
          ))}
          <button className="icon-button note-sheet-add" title="Add note sheet" onClick={addNoteSheet}>+</button>
        </div>
        <RichTextEditor value={activeNoteSheet?.content || ''} onChange={(notes) => updateNoteSheetContent(activeNoteSheet.id, notes)} onUploadImage={addNoteImage} placeholder="Document wiring, pin choices, firmware notes, problems, and decisions..." />
      </article>
      <div className="overview-side">
        <article>
          <h3>Checklist</h3>
          <div className="inline-entry checklist-toolbar">
            <input
              value={newChecklist}
              onChange={(event) => setNewChecklist(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter') return;
                event.preventDefault();
                addChecklistItem();
              }}
              placeholder="Add checklist item"
            />
            <button onClick={addChecklistItem}>Add</button>
            <button className="secondary checklist-toggle" onClick={() => setShowCompleted((value) => !value)}>
              {showCompleted ? 'Hide Completed' : 'Show Completed'}
            </button>
          </div>
          {visibleChecklist.map((item) => (
            <label key={item.id} className={`check-line ${item.completedAt ? 'done' : ''}`}>
              <input type="checkbox" checked={Boolean(item.completedAt)} disabled={Boolean(item.completedAt)} onChange={() => completeChecklistItem(item.id)} />
              <span>{item.text}</span>
              {item.completedAt && <small>{new Date(item.completedAt).toLocaleDateString()}</small>}
            </label>
          ))}
        </article>

        <article>
          <h3>Latest Files</h3>
          {latestFiles.length ? latestFiles.map((file) => (
            <div key={file.id} className="latest">
              <strong className="tracked-file-name">{fileTrackerLabel(template.fileTrackers, file.trackerId)}</strong>
              <span>{file.name}</span>
              <div className="latest-file-actions">
                {file.path && <button className="ghost" onClick={() => openStoredFile(file.path)}>Open</button>}
                {(file.path || file.type === 'folder') && <button className="ghost" onClick={() => downloadStoredProjectFile(file)}>Download</button>}
              </div>
            </div>
          )) : <p>No latest files attached.</p>}
        </article>
      </div>
    </div>
  );
}

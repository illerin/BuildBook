import React, { useEffect, useState } from 'react';
import { useAppConfirm } from './ConfirmDialog';
import ProjectAiChat from './ProjectAiChat';
import ProjectImportReview from './ProjectImportReview';
import { DEFAULT_PROJECT_EXPORT_OPTIONS, FULL_PROJECT_EXPORT_OPTIONS, buildInstructionsHtml } from './compatibility';
import { readProjectPackage } from './compatibilityProjectPackage';
import { buildWebProjectPackage } from './compatibilityWebProject';
import {
  DEFAULT_PROJECT_AI_PERMISSIONS,
  DEFAULT_PROJECT_TABS,
  PROJECT_TABS,
  STATUSES,
  makeId,
  normalizeProjectTabs,
} from './data';
import { downloadBytes, readStoredFile, savePickedFile } from './desktop';
import { fileLooksImage, firstDroppedFile } from './dropHelpers';
import { imageMimeType, safeName } from './files';
import { clearProjectAiDeviceData } from './projectAi';
import { projectNoteSheets } from './projectNotes';
import { Header, StoredImage } from './sharedUi';
import { applyStorageSelection } from './storageLocationHelpers';
import { useProgressiveList } from './useProgressiveList';
import { ProjectFilesTab } from './ProjectFilesTab';
import { ProjectInstructionsTab } from './ProjectInstructionsTab';
import { ProjectOverviewTab, ProjectTagControls } from './ProjectOverviewTab';
import { ProjectPartsTab } from './ProjectPartsTab';
import { ProjectPhotosTab } from './ProjectPhotosTab';
import { ProjectThumbnail } from './projectFileHelpers';

async function storedImageDataUri(path, name = '') {
  if (!path) return '';
  const bytes = await readStoredFile(path);
  let binary = '';
  new Uint8Array(bytes).forEach((byte) => {
    binary += String.fromCharCode(byte);
  });
  return `data:${imageMimeType(name || path)};base64,${btoa(binary)}`;
}

async function buildPrintableInstructionsHtml(project, parts) {
  const photoArchiveById = new Map();
  for (const folder of project.photoFolders || []) {
    for (const photo of folder.photos || []) {
      const path = photo.markupPath || photo.path;
      if (path) photoArchiveById.set(photo.id, await storedImageDataUri(path, photo.name));
    }
  }
  return buildInstructionsHtml(project, parts, photoArchiveById);
}

function Projects({ state, updateState, initialFilter = 'open', lockedFilter = false }) {
  const confirm = useAppConfirm();
  const [selectedId, setSelectedId] = useState('');
  const [pendingImport, setPendingImport] = useState(null);
  const [importError, setImportError] = useState('');
  const [filter, setFilter] = useState(initialFilter);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [newProjectError, setNewProjectError] = useState('');
  const [viewMode, setViewMode] = useState('cards');
  const selected = state.projects.find((project) => project.id === selectedId);
  const visibleProjects = state.projects
    .filter((project) => (
      filter === 'all' ? true
        : filter === 'open' ? !['archived', 'completed'].includes(project.status)
          : project.status === filter
    ))
    .sort((a, b) => {
      const order = { active: 0, waiting: 1, paused: 2, completed: 3, archived: 4 };
      return ((order[a.status] ?? 99) - (order[b.status] ?? 99)) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });
  const projectList = useProgressiveList(visibleProjects, filter, 60);

  useEffect(() => {
    if (selected && !visibleProjects.some((project) => project.id === selected.id)) setSelectedId('');
  }, [selected, visibleProjects]);

  const openNewProjectDialog = () => {
    setNewProjectName('');
    setNewProjectError('');
    setNewProjectOpen(true);
  };

  const createProject = (event) => {
    event?.preventDefault();
    const name = newProjectName.trim();
    if (!name) {
      setNewProjectError('Project name is required.');
      return;
    }

    const project = {
      id: makeId('project'),
      name,
      status: 'active',
      image: '',
      activeSteps: [],
      notes: '',
      noteSheets: [{ id: 'project-notes', title: 'Project Notes', content: '' }],
      noteImages: [],
      checklist: state.template.checklist.map((text) => ({ id: makeId('check'), text, completedAt: '' })),
      nextSteps: [],
      partIds: [],
      partQuantities: {},
      photoFolders: [],
      instructions: { intro: '', steps: [] },
      files: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    updateState((current) => ({
      ...current,
      projects: [project, ...current.projects],
      projectTabSettings: {
        ...(current.projectTabSettings || {}),
        [project.id]: normalizeProjectTabs(current.template.tabs),
      },
      projectAiSettings: {
        ...(current.projectAiSettings || {}),
        [project.id]: { ...DEFAULT_PROJECT_AI_PERMISSIONS },
      },
    }));
    setNewProjectOpen(false);
    setNewProjectName('');
    setNewProjectError('');
    setSelectedId(project.id);
  };

  const updateProject = (projectId, patch) => {
    updateState((current) => ({
      ...current,
      projects: current.projects.map((project) =>
        project.id === projectId ? { ...project, ...patch, updatedAt: new Date().toISOString() } : project,
      ),
    }));
  };

  const updatePart = (partId, patch) => {
    updateState((current) => ({
      ...current,
      parts: current.parts.map((part) =>
        part.id === partId ? { ...part, ...patch, updatedAt: new Date().toISOString() } : part,
      ),
    }));
  };

  const updatePartStorage = (partId, selection) => {
    updateState((current) => {
      const result = applyStorageSelection(current.storageLocations || [], selection);
      return {
        ...current,
        storageLocations: result.storageLocations,
        parts: current.parts.map((part) =>
          part.id === partId ? { ...part, ...result.partPatch, updatedAt: new Date().toISOString() } : part,
        ),
      };
    });
  };

  const createPartForProject = (projectId, draft) => {
    const now = new Date().toISOString();
    const partId = makeId('part');
    const part = {
      id: partId,
      name: draft.name.trim(),
      categoryId: draft.categoryId || 'cat-unassigned',
      image: '',
      imageThumbnail: '',
      productUrl: draft.productUrl || '',
      storageLocation: draft.storageLocation || '',
      specSummary: draft.specSummary || '',
      notes: draft.notes || '',
      documents: [],
      createdAt: now,
      updatedAt: now,
    };
    updateState((current) => ({
      ...current,
      parts: [part, ...current.parts],
      projects: current.projects.map((project) => draft.linkToProject !== false && project.id === projectId
        ? {
            ...project,
            partIds: project.partIds.includes(partId) ? project.partIds : [...project.partIds, partId],
            partQuantities: { ...(project.partQuantities || {}), [partId]: Number(draft.quantity) || 1 },
            updatedAt: now,
          }
        : project),
    }));
    return partId;
  };

  const createCategory = (name, parentId = '') => {
    const category = { id: makeId('cat'), name, parentId: parentId || null, sortOrder: state.categories.length };
    updateState((current) => ({ ...current, categories: [...current.categories, category] }));
    return category;
  };

  const duplicatePart = (part) => {
    const copy = {
      ...part,
      id: makeId('part'),
      name: `${part.name} Copy`,
      documents: part.documents.map((doc) => ({ ...doc, id: makeId('doc') })),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    updateState((current) => ({ ...current, parts: [copy, ...current.parts] }));
    return copy.id;
  };

  const deletePart = async (partId) => {
    const confirmed = await confirm({
      title: 'Delete part',
      message: 'Delete this part from the Parts Library and unlink it from projects?',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!confirmed) return false;
    updateState((current) => ({
      ...current,
      parts: current.parts.filter((part) => part.id !== partId),
      projects: current.projects.map((project) => ({
        ...project,
        partIds: project.partIds.filter((id) => id !== partId),
        partQuantities: Object.fromEntries(Object.entries(project.partQuantities || {}).filter(([id]) => id !== partId)),
      })),
    }));
    return true;
  };

  const linkPartToProject = (projectId, partId) => {
    if (!projectId || !partId) return;
    updateState((current) => ({
      ...current,
      projects: current.projects.map((project) => (
        project.id === projectId
          ? {
              ...project,
              partIds: project.partIds.includes(partId) ? project.partIds : [...project.partIds, partId],
              partQuantities: { ...(project.partQuantities || {}), [partId]: project.partQuantities?.[partId] || 1 },
              updatedAt: new Date().toISOString(),
            }
          : project
      )),
    }));
  };

  const unlinkPartFromProject = (projectId, partId) => {
    if (!projectId || !partId) return;
    updateState((current) => ({
      ...current,
      projects: current.projects.map((project) => {
        if (project.id !== projectId) return project;
        const nextQuantities = { ...(project.partQuantities || {}) };
        delete nextQuantities[partId];
        return {
          ...project,
          partIds: project.partIds.filter((id) => id !== partId),
          partQuantities: nextQuantities,
          updatedAt: new Date().toISOString(),
        };
      }),
    }));
  };

  const updateProjectPartQuantity = (projectId, partId, quantity) => {
    if (!projectId || !partId) return;
    const safeQuantity = Math.max(0, Number(quantity) || 0);
    updateState((current) => ({
      ...current,
      projects: current.projects.map((project) => (
        project.id === projectId
          ? {
              ...project,
              partQuantities: { ...(project.partQuantities || {}), [partId]: safeQuantity },
              updatedAt: new Date().toISOString(),
            }
          : project
      )),
    }));
  };

  const duplicateProject = (project) => {
    const now = new Date().toISOString();
    const copy = {
      ...project,
      id: makeId('project'),
      name: `${project.name} Copy`,
      status: 'active',
      checklist: project.checklist.map((item) => ({ ...item, id: makeId('check') })),
      files: project.files.map((file) => ({ ...file, id: makeId('file') })),
      noteSheets: projectNoteSheets(project).map((sheet, index) => ({ ...sheet, id: index === 0 ? 'project-notes' : makeId('note-sheet') })),
      noteImages: (project.noteImages || []).map((image) => ({ ...image, id: makeId('note-img') })),
      photoFolders: (project.photoFolders || []).map((folder) => ({
        ...folder,
        id: makeId('photo-folder'),
        photos: (folder.photos || []).map((photo) => ({ ...photo, id: makeId('photo') })),
      })),
      instructions: {
        intro: project.instructions?.intro || '',
        steps: (project.instructions?.steps || []).map((step) => ({ ...step, id: makeId('instruction-step') })),
      },
      partQuantities: { ...(project.partQuantities || {}) },
      createdAt: now,
      updatedAt: now,
    };
    updateState((current) => ({
      ...current,
      projects: [copy, ...current.projects],
      projectTabSettings: {
        ...(current.projectTabSettings || {}),
        [copy.id]: normalizeProjectTabs(current.projectTabSettings?.[project.id] || current.template.tabs),
      },
      projectAiSettings: {
        ...(current.projectAiSettings || {}),
        [copy.id]: {
          ...DEFAULT_PROJECT_AI_PERMISSIONS,
          ...(current.projectAiSettings?.[project.id] || {}),
        },
      },
    }));
    setSelectedId(copy.id);
  };

  const deleteProject = async (projectId) => {
    const confirmed = await confirm({
      title: 'Delete project',
      message: 'Delete this project from BuildBook? Attached copied files will remain in the app folder for now.',
      confirmLabel: 'Delete',
      danger: true,
    });
    if (!confirmed) return;
    updateState((current) => {
      const projectTabSettings = { ...(current.projectTabSettings || {}) };
      const projectAiSettings = { ...(current.projectAiSettings || {}) };
      delete projectTabSettings[projectId];
      delete projectAiSettings[projectId];
      return {
        ...current,
        projects: current.projects.filter((project) => project.id !== projectId),
        projectTabSettings,
        projectAiSettings,
      };
    });
    clearProjectAiDeviceData(projectId);
    setSelectedId('');
  };

  const importProjectPackage = async (file) => {
    if (!file) return;
    setImportError('');
    try {
      setPendingImport(await readProjectPackage(file));
    } catch (error) {
      setImportError(String(error));
    }
  };

  if (selected) {
    return (
      <ProjectWorkspace
        state={state}
        project={selected}
        parts={state.parts}
        template={state.template}
        categories={state.categories}
        onBack={() => setSelectedId('')}
        onUpdate={(patch) => updateProject(selected.id, patch)}
        onUpdatePart={updatePart}
        onUpdatePartStorage={updatePartStorage}
        onCreatePart={createPartForProject}
        onCreateCategory={(name, parentId) => createCategory(name, parentId)}
        onLinkProject={linkPartToProject}
        onUnlinkProject={unlinkPartFromProject}
        onProjectQuantityChange={updateProjectPartQuantity}
        onDuplicatePart={duplicatePart}
        onDeletePart={deletePart}
        onUpdateProjectTabs={(tabs) => updateState((current) => ({
          ...current,
          projectTabSettings: { ...(current.projectTabSettings || {}), [selected.id]: normalizeProjectTabs(tabs) },
        }))}
        onUpdateAiPermissions={(permissions) => updateState((current) => ({
          ...current,
          projectAiSettings: { ...(current.projectAiSettings || {}), [selected.id]: permissions },
        }))}
        onDuplicate={() => duplicateProject(selected)}
        onDelete={() => deleteProject(selected.id)}
      />
    );
  }

  return (
    <div>
      <Header
        title={lockedFilter && filter === 'completed' ? 'Completed Projects' : 'Projects'}
        subtitle={lockedFilter && filter === 'completed' ? 'Finished build records kept for reference.' : 'Your build notebook: notes, parts, files, checklist, and the next thing to do.'}
      >
        <label className="file-picker header-picker">
          <input
            type="file"
            accept=".zip,.buildbook.zip"
            onChange={(event) => {
              importProjectPackage(event.target.files?.[0]);
              event.target.value = '';
            }}
          />
          Import Project
        </label>
        <div className="view-toggle" aria-label="Project view">
          <button type="button" className={viewMode === 'cards' ? 'active' : ''} onClick={() => setViewMode('cards')}>Cards</button>
          <button type="button" className={viewMode === 'list' ? 'active' : ''} onClick={() => setViewMode('list')}>List</button>
        </div>
        <button onClick={openNewProjectDialog}>New Project</button>
      </Header>
      {!lockedFilter && (
        <div className="filters">
          {['open', 'all', 'active', 'waiting', 'paused', 'archived'].map((key) => (
            <button
              key={key}
              className={filter === key ? '' : 'secondary'}
              onClick={() => setFilter(key)}
            >
              {key === 'open' ? 'Open' : key === 'all' ? 'All' : key}
            </button>
          ))}
        </div>
      )}
      {importError && <section className="panel error-text">{importError}</section>}

      {visibleProjects.length === 0 ? (
        <section className="panel empty-panel">
          No projects found.
        </section>
      ) : (
        <div className={`project-grid ${viewMode === 'list' ? 'list-view' : ''}`}>
          {projectList.visibleItems.map((project) => (
            <ProjectCard
              key={project.id}
              project={project}
              onOpen={() => setSelectedId(project.id)}
            />
          ))}
          {projectList.hasMore && (
            <button ref={projectList.sentinelRef} className="secondary progressive-list-more" onClick={projectList.loadMore}>
              Load more projects
            </button>
          )}
        </div>
      )}
      {pendingImport && (
        <ProjectImportReview
          state={state}
          packageData={pendingImport}
          onCancel={() => setPendingImport(null)}
          onImport={(nextState, importedProjectId) => {
            updateState(() => nextState);
            setPendingImport(null);
            setSelectedId(importedProjectId);
          }}
        />
      )}
      {newProjectOpen && (
        <div className="modal-overlay">
          <form className="modal compact-modal" onSubmit={createProject}>
            <div className="section-title">
              <h2>New Project</h2>
              <button type="button" className="ghost modal-x" onClick={() => setNewProjectOpen(false)}>x</button>
            </div>
            <label>
              Project name
              <input
                autoFocus
                value={newProjectName}
                onChange={(event) => {
                  setNewProjectName(event.target.value);
                  if (newProjectError) setNewProjectError('');
                }}
                placeholder="Project name"
              />
            </label>
            {newProjectError && <p className="error-text">{newProjectError}</p>}
            <div className="modal-footer">
              <button type="button" className="secondary" onClick={() => setNewProjectOpen(false)}>Cancel</button>
              <button type="submit">Create</button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

function ProjectCard({ project, onOpen }) {
  const totalTasks = project.checklist.length;
  const doneTasks = project.checklist.filter((item) => item.completedAt).length;
  const progress = totalTasks ? Math.round((doneTasks / totalTasks) * 100) : 0;
  const latestFiles = project.files.filter((file) => file.latest);

  return (
    <button className="project-card" onClick={onOpen}>
      <div className="project-card-image">
        {project.image ? <ProjectThumbnail path={project.image} alt="" /> : <div>Project</div>}
        <span className={`status-badge status-${project.status}`}>{project.status}</span>
      </div>
      <div className="project-card-body">
        <strong>{project.name}</strong>
        <div className="project-step-tags">
          {project.activeSteps.slice(0, 4).map((step) => <span key={step}>{step}</span>)}
          {project.activeSteps.length > 4 && <span>+{project.activeSteps.length - 4}</span>}
        </div>
        <div className="mini-meta">
          <span>{project.partIds.length} parts</span>
          <span>{doneTasks}/{totalTasks} tasks</span>
          <span>{latestFiles.length} latest files</span>
        </div>
        {totalTasks > 0 && <div className="progress-bar"><div style={{ width: `${progress}%` }} /></div>}
      </div>
    </button>
  );
}

function ProjectExportModal({ project, onCancel, onExport }) {
  const [format, setFormat] = useState('fullZip');
  const [options, setOptions] = useState(FULL_PROJECT_EXPORT_OPTIONS);
  const [exporting, setExporting] = useState(false);
  const photoCount = (project.photoFolders || []).reduce((total, folder) => total + (folder.photos?.length || 0), 0);
  const customOptions = format === 'selectedZip';

  const applyFormat = (nextFormat) => {
    setFormat(nextFormat);
    if (nextFormat === 'fullZip') setOptions(FULL_PROJECT_EXPORT_OPTIONS);
    if (nextFormat === 'instructionsPdf' || nextFormat === 'instructionsHtml') {
      setOptions({
        ...DEFAULT_PROJECT_EXPORT_OPTIONS,
        overviewNotes: false,
        overviewChecklist: false,
        instructions: true,
        photos: true,
        linkedParts: true,
        latestFiles: false,
        allFileVersions: false,
        partDocuments: false,
      });
    }
    if (nextFormat === 'selectedZip') setOptions(DEFAULT_PROJECT_EXPORT_OPTIONS);
  };

  const toggleOption = (key) => {
    setOptions((current) => ({
      ...current,
      [key]: !current[key],
      ...(key === 'allFileVersions' && !current[key] ? { latestFiles: true } : {}),
    }));
  };

  const runExport = async () => {
    setExporting(true);
    try {
      await onExport(format, options);
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="modal-overlay" onClick={(event) => event.target === event.currentTarget && onCancel()}>
      <div className="modal project-export-modal">
        <div className="section-title">
          <div>
            <h2>Export Project</h2>
            <p>{project.name}</p>
          </div>
        </div>
        <label>
          Export type
          <select value={format} onChange={(event) => applyFormat(event.target.value)}>
            <option value="fullZip">Full project zip</option>
            <option value="instructionsPdf">Instructions PDF using browser print</option>
            <option value="instructionsHtml">Instructions HTML</option>
            <option value="selectedZip">Selected files/photos/parts zip</option>
          </select>
        </label>
        {customOptions && (
          <div className="export-option-grid">
            <label><input type="checkbox" checked={options.overviewNotes} onChange={() => toggleOption('overviewNotes')} /><span>Overview Notes</span></label>
            <label><input type="checkbox" checked={options.overviewChecklist} onChange={() => toggleOption('overviewChecklist')} /><span>Overview Checklist</span></label>
            <label><input type="checkbox" checked={options.instructions} onChange={() => toggleOption('instructions')} /><span>Instructions</span></label>
            <label><input type="checkbox" checked={options.photos} onChange={() => toggleOption('photos')} /><span>Photos ({photoCount})</span></label>
            <label><input type="checkbox" checked={options.linkedParts} onChange={() => toggleOption('linkedParts')} /><span>Linked Parts ({project.partIds.length})</span></label>
            <label><input type="checkbox" checked={options.partDocuments} onChange={() => toggleOption('partDocuments')} /><span>Part Documents</span></label>
            <label><input type="checkbox" checked={options.latestFiles} onChange={() => toggleOption('latestFiles')} /><span>Current/latest tracked files</span></label>
            <label><input type="checkbox" checked={options.allFileVersions} onChange={() => toggleOption('allFileVersions')} /><span>All tracked file versions</span></label>
            <label><input type="checkbox" checked readOnly /><span>Include project-manifest.json</span></label>
          </div>
        )}
        <div className="modal-actions">
          <button className="secondary" onClick={onCancel} disabled={exporting}>Cancel</button>
          <button onClick={runExport} disabled={exporting}>{exporting ? 'Exporting...' : 'Export'}</button>
        </div>
      </div>
    </div>
  );
}

function ProjectWorkspace({
  state,
  project,
  parts,
  template,
  categories,
  onBack,
  onUpdate,
  onUpdatePart,
  onUpdatePartStorage,
  onCreatePart,
  onCreateCategory,
  onLinkProject,
  onUnlinkProject,
  onProjectQuantityChange,
  onDuplicatePart,
  onDeletePart,
  onUpdateProjectTabs,
  onUpdateAiPermissions,
  onDuplicate,
  onDelete,
}) {
  const [projectTab, setProjectTab] = useState('overview');
  const [imageBusy, setImageBusy] = useState(false);
  const [imagePreview, setImagePreview] = useState('');
  const [exportNotice, setExportNotice] = useState('');
  const [showExportModal, setShowExportModal] = useState(false);
  const [showProjectTabs, setShowProjectTabs] = useState(false);
  const linkedParts = project.partIds.map((id) => parts.find((part) => part.id === id)).filter(Boolean);
  const latestFiles = project.files.filter((file) => file.latest);
  const enabledTabs = normalizeProjectTabs(state.projectTabSettings?.[project.id] || template.tabs || DEFAULT_PROJECT_TABS);
  const aiPermissions = state.projectAiSettings?.[project.id] || DEFAULT_PROJECT_AI_PERMISSIONS;

  useEffect(() => {
    if (!project.image) setImagePreview('');
  }, [project.image]);

  useEffect(() => {
    if (!enabledTabs.includes(projectTab)) setProjectTab(enabledTabs[0]);
  }, [enabledTabs.join('|'), projectTab]);

  const updateImage = async (file) => {
    if (!file) return;
    const previewUrl = URL.createObjectURL(file);
    setImagePreview(previewUrl);
    setImageBusy(true);
    try {
      const stored = await savePickedFile(file, `project-images/${project.id}`);
      onUpdate({ image: stored.path });
      window.setTimeout(() => URL.revokeObjectURL(previewUrl), 1000);
    } finally {
      setImageBusy(false);
    }
  };

  const toggleStep = (step) => {
    const activeSteps = project.activeSteps.includes(step)
      ? project.activeSteps.filter((item) => item !== step)
      : [...project.activeSteps, step];
    onUpdate({ activeSteps });
  };

  const showExportMessage = (message) => {
    setExportNotice(message);
    window.clearTimeout(window.__buildBookExportNotice);
    window.__buildBookExportNotice = window.setTimeout(() => setExportNotice(''), 2600);
  };

  const exportProject = async (format, options) => {
    const exportParts = options.linkedParts ? linkedParts : [];
    if (format === 'instructionsPdf') {
      const html = await buildPrintableInstructionsHtml(project, exportParts);
      const url = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
      window.open(url, '_blank');
      window.setTimeout(() => URL.revokeObjectURL(url), 60000);
      showExportMessage('Instructions opened. Use browser print to save as PDF.');
      setShowExportModal(false);
      return;
    }
    if (format === 'instructionsHtml') {
      const html = await buildPrintableInstructionsHtml(project, exportParts);
      downloadBytes(`${safeName(project.name)}-instructions.html`, new TextEncoder().encode(html), 'text/html');
      showExportMessage('Instructions HTML exported.');
      setShowExportModal(false);
      return;
    }
    const bytes = await buildWebProjectPackage(state, project, options);
    downloadBytes(`${safeName(project.name)}-export.zip`, bytes, 'application/zip');
    showExportMessage('Project exported.');
    setShowExportModal(false);
  };

  return (
    <div className="project-workspace">
      <button className="secondary back-link" onClick={onBack}>Back to projects</button>
      <section className="project-hero">
        <div
          className={`project-image drop-target ${imageBusy ? 'drop-active' : ''}`}
          onDragOver={(event) => {
            event.preventDefault();
            event.dataTransfer.dropEffect = 'copy';
          }}
          onDrop={(event) => updateImage(firstDroppedFile(event, fileLooksImage))}
        >
          {imagePreview ? <img src={imagePreview} alt="" /> : project.image ? <StoredImage path={project.image} alt="" /> : <div>Project</div>}
          <label className="file-picker image-picker">
            <input
              type="file"
              accept="image/*"
              onChange={(event) => {
                updateImage(event.target.files?.[0]);
                event.target.value = '';
              }}
            />
            {imageBusy ? 'Saving...' : project.image ? 'Change Image' : 'Add Image'}
          </label>
        </div>
        <div className="project-heading">
          <input className="project-name-input" value={project.name} onChange={(event) => onUpdate({ name: event.target.value })} />
          <div className="status-line">
            <span className={`status-badge status-${project.status}`}>{project.status}</span>
            <select value={project.status} onChange={(event) => onUpdate({ status: event.target.value })}>
              {STATUSES.map((status) => <option key={status} value={status}>{status}</option>)}
            </select>
          </div>
          <div className="mini-meta">
            <span>{linkedParts.length} linked parts</span>
            <span>{project.files.length} files</span>
            <span>{latestFiles.length} latest files</span>
          </div>
        </div>
        <div className="step-tags hero-steps">
          <button onClick={() => setShowExportModal(true)}>Export Project</button>
          <button className="danger-fill" onClick={onDelete}>Delete</button>
        </div>
      </section>
      {showExportModal && <ProjectExportModal project={project} onCancel={() => setShowExportModal(false)} onExport={exportProject} />}
      {exportNotice && <p className="export-notice">{exportNotice}</p>}
      <ProjectTagControls project={project} steps={template.steps} onToggle={toggleStep} className="project-header-tags" />
      <div className="project-tab-bar">
        <div className="tabs">
          {enabledTabs.includes('overview') && <button className={`tab ${projectTab === 'overview' ? 'active' : ''}`} onClick={() => setProjectTab('overview')}>Overview</button>}
          {enabledTabs.includes('instructions') && <button className={`tab ${projectTab === 'instructions' ? 'active' : ''}`} onClick={() => setProjectTab('instructions')}>Instructions</button>}
          {enabledTabs.includes('photos') && <button className={`tab ${projectTab === 'photos' ? 'active' : ''}`} onClick={() => setProjectTab('photos')}>Photos ({(project.photoFolders || []).reduce((total, folder) => total + (folder.photos?.length || 0), 0)})</button>}
          {enabledTabs.includes('parts') && <button className={`tab ${projectTab === 'parts' ? 'active' : ''}`} onClick={() => setProjectTab('parts')}>Parts ({linkedParts.length})</button>}
          {enabledTabs.includes('files') && <button className={`tab ${projectTab === 'files' ? 'active' : ''}`} onClick={() => setProjectTab('files')}>Files ({project.files.length})</button>}
          {enabledTabs.includes('ai') && <button className={`tab ${projectTab === 'ai' ? 'active' : ''}`} onClick={() => setProjectTab('ai')}>AI Chat</button>}
        </div>
        <button className="secondary project-tabs-button" onClick={() => setShowProjectTabs(true)}>Configure Tabs</button>
      </div>
      {showProjectTabs && (
        <ProjectTabsModal
          tabs={enabledTabs}
          onClose={() => setShowProjectTabs(false)}
          onSave={(tabs) => {
            onUpdateProjectTabs(tabs);
            setShowProjectTabs(false);
          }}
        />
      )}
      {projectTab === 'overview' && <ProjectOverviewTab project={project} template={template} onUpdate={onUpdate} />}
      {projectTab === 'parts' && (
        <ProjectPartsTab
          project={project}
          parts={parts}
          categories={categories}
          projects={state.projects}
          storageLocations={state.storageLocations || []}
          onUpdate={onUpdate}
          onUpdatePart={onUpdatePart}
          onUpdatePartStorage={onUpdatePartStorage}
          onCreateCategory={onCreateCategory}
          onLinkProject={onLinkProject}
          onUnlinkProject={onUnlinkProject}
          onProjectQuantityChange={onProjectQuantityChange}
          onDuplicatePart={onDuplicatePart}
          onDeletePart={onDeletePart}
        />
      )}
      {projectTab === 'files' && <ProjectFilesTab project={project} template={template} revisionSettings={state.revisionSettings} onUpdate={onUpdate} />}
      {projectTab === 'photos' && <ProjectPhotosTab project={project} onUpdate={onUpdate} />}
      {projectTab === 'instructions' && <ProjectInstructionsTab project={project} parts={parts} categories={categories} onUpdate={onUpdate} onCreatePart={onCreatePart} />}
      {projectTab === 'ai' && (
        <ProjectAiChat
          project={project}
          parts={parts}
          categories={categories}
          template={template}
          permissions={aiPermissions}
          onUpdatePermissions={onUpdateAiPermissions}
          onUpdateProject={onUpdate}
          onCreatePart={onCreatePart}
        />
      )}
    </div>
  );
}

function ProjectTabsModal({ tabs, onClose, onSave }) {
  const [draft, setDraft] = useState(tabs);
  const toggle = (tabId) => {
    setDraft((current) => (
      current.includes(tabId)
        ? (current.length > 1 ? current.filter((id) => id !== tabId) : current)
        : [...current, tabId]
    ));
  };
  return (
    <div className="modal-overlay" onClick={(event) => event.target === event.currentTarget && onClose()}>
      <div className="modal compact-modal">
        <div className="section-title">
          <h2>Project Tabs</h2>
          <button className="ghost" onClick={onClose}>Close</button>
        </div>
        <p>Choose the tabs shown for this project. At least one tab must remain enabled.</p>
        <div className="project-tab-options">
          {PROJECT_TABS.map((tab) => (
            <label key={tab.id} className="check-row">
              <input type="checkbox" checked={draft.includes(tab.id)} onChange={() => toggle(tab.id)} />
              {tab.label}
            </label>
          ))}
        </div>
        <div className="modal-footer">
          <button className="secondary" onClick={onClose}>Cancel</button>
          <button onClick={() => onSave(draft)}>Save</button>
        </div>
      </div>
    </div>
  );
}

export default Projects;

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useAppConfirm } from './ConfirmDialog';
import { descendantCategoryIds, flattenCategoryOptions, nestedCategoryLabel } from './categoryHelpers';
import { categoryLabel, makeId } from './data';
import { isHostSyncClient, savePickedFile } from './desktop';
import { fileHash } from './fileHash';
import { runWhenIdle } from './idle';
import { savePartImageUrlWithThumbnail, savePartImageWithThumbnail, savePhotoThumbnailFromPath } from './imageHelpers';
import { saveImageFromUrl } from './richText';
import { Header } from './sharedUi';
import { applyStorageSelection } from './storageLocationHelpers';
import { useProgressiveList } from './useProgressiveList';
import { CategoryManager, CategoryTreeNode, buildCategoryTree } from './PartCategories';
import { NewPartDialog, PartEditor } from './PartEditor';
import { PartPreviewImage } from './PartInfoModal';

function Parts({ state, updateState }) {
  const confirm = useAppConfirm();
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('');
  const [showUnassigned, setShowUnassigned] = useState(false);
  const [editingCategories, setEditingCategories] = useState(false);
  const [creatingPart, setCreatingPart] = useState(false);
  const [viewMode, setViewMode] = useState('cards');
  const [draggingPartId, setDraggingPartId] = useState('');
  const [partDragGhost, setPartDragGhost] = useState(null);
  const partDragRef = useRef(null);
  const thumbnailJobsRef = useRef(new Set());
  const suppressPartClickRef = useRef(false);
  const selected = state.parts.find((part) => part.id === selectedId) || null;

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const categoryIds = categoryFilter
      ? new Set([categoryFilter, ...descendantCategoryIds(state.categories, categoryFilter)])
      : null;

    return state.parts.filter((part) => {
      if (showUnassigned && part.categoryId !== 'cat-unassigned') return false;
      if (categoryIds && !categoryIds.has(part.categoryId)) return false;
      if (!q) return true;
      return [part.name, categoryLabel(state.categories, part.categoryId), part.storageLocation, part.specSummary, part.notes]
        .some((value) => String(value || '').toLowerCase().includes(q));
    });
  }, [query, state.parts, state.categories, categoryFilter, showUnassigned]);
  const partList = useProgressiveList(visible, `${query}\0${categoryFilter}\0${showUnassigned}`, 80);

  const categoryOptions = useMemo(() => flattenCategoryOptions(state.categories), [state.categories]);
  const categoryTree = useMemo(() => buildCategoryTree(state.categories.filter((category) => category.id !== 'cat-unassigned')), [state.categories]);
  const storageLocations = state.storageLocations || [];
  const unassignedCount = state.parts.filter((part) => part.categoryId === 'cat-unassigned').length;

  const createPart = async (draft) => {
    if (!draft.name.trim()) return;
    const now = new Date().toISOString();
    const partId = makeId('part');
    const createdCategory = draft.newCategoryName?.trim()
      ? { id: makeId('cat'), name: draft.newCategoryName.trim(), parentId: draft.newCategoryParentId || null, sortOrder: state.categories.length }
      : null;
    const categoryId = createdCategory?.id || draft.categoryId || 'cat-unassigned';
    const storageResult = applyStorageSelection(state.storageLocations || [], draft);
    const image = draft.imageFile
      ? await savePartImageWithThumbnail(draft.imageFile, partId)
      : draft.imageUrl
        ? await savePartImageUrlWithThumbnail(draft.imageUrl, partId)
        : null;
    const document = draft.documentFile
      ? await savePickedFile(draft.documentFile, `part-documents/${partId}`)
      : draft.documentUrl
        ? await saveImageFromUrl(draft.documentUrl, `part-documents/${partId}`)
        : null;
    const documentHash = document?.path ? await fileHash(document.path).catch(() => '') : '';
    const part = {
      id: partId,
      name: draft.name.trim(),
      categoryId,
      image: image?.image || '',
      imageThumbnail: image?.imageThumbnail || '',
      productUrl: draft.productUrl.trim(),
      ...storageResult.partPatch,
      specSummary: draft.specSummary.trim(),
      notes: draft.notes.trim(),
      documents: document ? [{
        id: makeId('doc'),
        name: document.name,
        path: document.path,
        sourcePath: '',
        storageMode: 'copy',
        size: document.size,
        contentHash: documentHash,
        type: document.name.toLowerCase().endsWith('.pdf') ? 'datasheet' : 'document',
        createdAt: now,
      }] : [],
      createdAt: now,
      updatedAt: now,
    };
    updateState((current) => ({
      ...current,
      categories: createdCategory ? [...current.categories, createdCategory] : current.categories,
      storageLocations: storageResult.storageLocations,
      parts: [part, ...current.parts],
      projects: current.projects.map((project) => (
        project.id === draft.projectId && !project.partIds.includes(partId)
          ? { ...project, partIds: [...project.partIds, partId], partQuantities: { ...(project.partQuantities || {}), [partId]: 1 }, updatedAt: now }
          : project
      )),
    }));
    setSelectedId(partId);
    setCreatingPart(false);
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

  useEffect(() => {
    if (isHostSyncClient()) return undefined;
    const missing = visible.filter((part) => part.image && !part.imageThumbnail && !thumbnailJobsRef.current.has(part.id));
    if (!missing.length) return undefined;
    return runWhenIdle(() => {
      missing.slice(0, 2).forEach((part) => {
        thumbnailJobsRef.current.add(part.id);
        savePhotoThumbnailFromPath(part.image, part.name, `part-images/${part.id}/thumbs`)
          .then((thumbnail) => updatePart(part.id, { imageThumbnail: thumbnail.path }))
          .catch((error) => console.warn('Could not create part thumbnail', error))
          .finally(() => thumbnailJobsRef.current.delete(part.id));
      });
    });
  }, [visible]);

  const movePartToCategory = (categoryId, droppedPartId = '') => {
    const partId = droppedPartId || draggingPartId;
    if (!partId || !categoryId) return;
    updatePart(partId, { categoryId });
    setDraggingPartId('');
    setPartDragGhost(null);
  };

  const categoryDropAtPoint = (clientX, clientY) => (
    document.elementFromPoint(clientX, clientY)?.closest('[data-library-category-id]')?.dataset.libraryCategoryId || ''
  );

  const beginPartPointerDrag = (event, partId) => {
    if (event.button !== 0) return;
    partDragRef.current = { partId, x: event.clientX, y: event.clientY, dragging: false };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const movePartPointerDrag = (event) => {
    const drag = partDragRef.current;
    if (!drag) return;
    const moved = Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 6;
    if (moved && !drag.dragging) {
      partDragRef.current = { ...drag, dragging: true };
      setDraggingPartId(drag.partId);
    }
    if (partDragRef.current?.dragging) setPartDragGhost({ partId: drag.partId, x: event.clientX, y: event.clientY });
  };

  const endPartPointerDrag = (event) => {
    const drag = partDragRef.current;
    if (!drag) return;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    if (drag.dragging) {
      suppressPartClickRef.current = true;
      const categoryId = categoryDropAtPoint(event.clientX, event.clientY);
      if (categoryId) movePartToCategory(categoryId, drag.partId);
      else setDraggingPartId('');
      setPartDragGhost(null);
      window.setTimeout(() => {
        suppressPartClickRef.current = false;
      }, 0);
    }
    partDragRef.current = null;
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
    setSelectedId(copy.id);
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
      projects: current.projects.map((project) => ({ ...project, partIds: project.partIds.filter((id) => id !== partId) })),
    }));
    setSelectedId('');
    return true;
  };

  const linkPartToProject = (projectId, partId) => {
    if (!projectId || !partId) return;
    updateState((current) => ({
      ...current,
      projects: current.projects.map((project) => (
        project.id === projectId && !project.partIds.includes(partId)
          ? {
            ...project,
            partIds: [...project.partIds, partId],
            partQuantities: { ...(project.partQuantities || {}), [partId]: 1 },
            updatedAt: new Date().toISOString(),
          }
          : project
      )),
    }));
  };

  const unlinkPartFromProject = (projectId, partId) => {
    updateState((current) => ({
      ...current,
      projects: current.projects.map((project) => {
        if (project.id !== projectId) return project;
        const partQuantities = { ...(project.partQuantities || {}) };
        delete partQuantities[partId];
        return {
          ...project,
          partIds: project.partIds.filter((id) => id !== partId),
          partQuantities,
          updatedAt: new Date().toISOString(),
        };
      }),
    }));
  };

  const updateProjectPartQuantity = (projectId, partId, quantity) => {
    updateState((current) => ({
      ...current,
      projects: current.projects.map((project) => (
        project.id === projectId
          ? {
            ...project,
            partQuantities: { ...(project.partQuantities || {}), [partId]: Math.max(0, Number(quantity) || 0) },
            updatedAt: new Date().toISOString(),
          }
          : project
      )),
    }));
  };

  return (
    <div className="parts-library-page">
      <Header title="Parts Library" subtitle="Reference parts, storage locations, specs, datasheets, and product links.">
        <button className="secondary" onClick={() => setEditingCategories(true)}>Edit Categories</button>
        <div className="view-toggle" aria-label="Parts view">
          <button type="button" className={viewMode === 'cards' ? 'active' : ''} onClick={() => setViewMode('cards')}>Cards</button>
          <button type="button" className={viewMode === 'list' ? 'active' : ''} onClick={() => setViewMode('list')}>List</button>
        </div>
        <button onClick={() => setCreatingPart(true)}>New Part</button>
      </Header>
      <div className="parts-library-toolbar">
        <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search parts, notes, specs..." />
        <select value={showUnassigned ? 'cat-unassigned' : categoryFilter} onChange={(event) => {
          const value = event.target.value;
          if (value === 'cat-unassigned') {
            setShowUnassigned(true);
            setCategoryFilter('');
          } else {
            setShowUnassigned(false);
            setCategoryFilter(value);
          }
        }}>
          <option value="">All categories</option>
          <option value="cat-unassigned">Unassigned</option>
          {categoryOptions.filter((category) => category.id !== 'cat-unassigned').map((category) => (
            <option key={category.id} value={category.id}>{nestedCategoryLabel(category)}</option>
          ))}
        </select>
      </div>
      <div className="library-layout">
        <aside className="library-sidebar">
          <h3>Categories</h3>
          <button
            className={`category-row ${!categoryFilter && !showUnassigned ? 'active' : ''}`}
            onClick={() => { setCategoryFilter(''); setShowUnassigned(false); }}
          >
            All parts <span>{state.parts.length}</span>
          </button>
          <button
            data-library-category-id="cat-unassigned"
            className={`category-row ${showUnassigned ? 'active' : ''} ${draggingPartId ? 'drop-ready' : ''}`}
            onClick={() => { setCategoryFilter(''); setShowUnassigned(true); }}
          >
            Unassigned <span>{unassignedCount}</span>
          </button>
          <div className="category-tree">
            {categoryTree.map((node) => (
              <CategoryTreeNode
                key={node.id}
                node={node}
                parts={state.parts}
                categories={state.categories}
                activeId={categoryFilter}
                onSelect={(id) => { setCategoryFilter(id); setShowUnassigned(false); }}
                onDropPart={movePartToCategory}
                draggingPartId={draggingPartId}
              />
            ))}
          </div>
        </aside>
        <div>
          {(query || categoryFilter || showUnassigned) && (
            <div className="toolbar">
              <button className="secondary" onClick={() => { setQuery(''); setCategoryFilter(''); setShowUnassigned(false); }}>Clear filters</button>
              <span className="muted-count">{visible.length} shown</span>
            </div>
          )}
          {visible.length === 0 ? <div className="panel empty-panel">No parts found.</div> : (
            <div className={`item-grid ${viewMode === 'list' ? 'list-view' : ''}`}>
              {partList.visibleItems.map((part) => (
                <div
                  key={part.id}
                  className={`part-card ${draggingPartId === part.id ? 'dragging' : ''}`}
                  role="button"
                  tabIndex={0}
                  onPointerDown={(event) => beginPartPointerDrag(event, part.id)}
                  onPointerMove={movePartPointerDrag}
                  onPointerUp={endPartPointerDrag}
                  onPointerCancel={(event) => {
                    event.currentTarget.releasePointerCapture?.(event.pointerId);
                    partDragRef.current = null;
                    setDraggingPartId('');
                    setPartDragGhost(null);
                  }}
                  onClick={() => {
                    if (draggingPartId || suppressPartClickRef.current) return;
                    setSelectedId(part.id);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      setSelectedId(part.id);
                    }
                  }}
                >
                  <div className="part-card-image" draggable={false}>{part.image ? <PartPreviewImage part={part} /> : <div className="image-placeholder">Part</div>}</div>
                  <div className="part-card-body">
                    <span>{categoryLabel(state.categories, part.categoryId)}</span>
                    <strong>{part.name}</strong>
                    <p>{part.storageLocation || 'No location set'}</p>
                    <div className="mini-meta">
                      <span>{part.documents.length} docs</span>
                      {part.productUrl && <span>Product link</span>}
                    </div>
                  </div>
                </div>
              ))}
              {partList.hasMore && (
                <button ref={partList.sentinelRef} className="secondary progressive-list-more" onClick={partList.loadMore}>
                  Load more parts
                </button>
              )}
            </div>
          )}
        </div>
      </div>
      {selected && (
        <div className="modal-overlay" onClick={(event) => event.target === event.currentTarget && setSelectedId('')}>
          <div className="modal part-library-modal">
            <PartEditor
              part={selected}
              categories={state.categories}
              projects={state.projects}
              storageLocations={storageLocations}
              onClose={() => setSelectedId('')}
              onUpdate={(patch) => updatePart(selected.id, patch)}
              onStorageChange={(selection) => updatePartStorage(selected.id, selection)}
              onLinkProject={linkPartToProject}
              onUnlinkProject={unlinkPartFromProject}
              onProjectQuantityChange={updateProjectPartQuantity}
              onDuplicate={() => duplicatePart(selected)}
              onDelete={() => deletePart(selected.id)}
              onCreateCategory={(name, parentId) => {
                const category = { id: makeId('cat'), name, parentId: parentId || null, sortOrder: state.categories.length };
                updateState((current) => ({ ...current, categories: [...current.categories, category] }));
                updatePart(selected.id, { categoryId: category.id });
              }}
            />
          </div>
        </div>
      )}
      {partDragGhost && (() => {
        const part = state.parts.find((item) => item.id === partDragGhost.partId);
        if (!part) return null;
        return (
          <div className="part-drag-ghost" style={{ left: partDragGhost.x + 14, top: partDragGhost.y + 14 }}>
            <div className="part-drag-ghost-image">{part.image ? <PartPreviewImage part={part} /> : part.name.slice(0, 2).toUpperCase()}</div>
            <div>
              <strong>{part.name}</strong>
              <span>{categoryLabel(state.categories, part.categoryId)}</span>
            </div>
          </div>
        );
      })()}
      {creatingPart && (
        <NewPartDialog
          categories={state.categories}
          projects={state.projects.filter((project) => project.status === 'active')}
          storageLocations={storageLocations}
          onCreate={createPart}
          onClose={() => setCreatingPart(false)}
        />
      )}
      {editingCategories && (
        <CategoryManager
          categories={state.categories}
          onClose={() => setEditingCategories(false)}
          onUpdate={(categories, remaps = {}) => updateState((current) => ({
            ...current,
            categories,
            parts: current.parts.map((part) => {
              const categoryId = remaps[part.categoryId] || part.categoryId;
              return categories.some((category) => category.id === categoryId) ? { ...part, categoryId } : { ...part, categoryId: 'cat-unassigned' };
            }),
          }))}
        />
      )}
    </div>
  );
}

export default Parts;

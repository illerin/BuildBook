import React, { useEffect, useState } from 'react';
import { descendantCategoryIds, flattenCategoryOptions } from './categoryHelpers';
import { makeId } from './data';
import { downloadBytes } from './desktop';

export function buildCategoryTree(categories) {
  const nodes = categories.map((category) => ({ ...category, children: [] }));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const roots = [];

  nodes.forEach((node) => {
    const parent = byId.get(node.parentId);
    if (parent) parent.children.push(node);
    else roots.push(node);
  });

  const sortTree = (items) => items
    .sort((a, b) => ((a.sortOrder ?? 0) - (b.sortOrder ?? 0)) || a.name.localeCompare(b.name))
    .map((item) => ({ ...item, children: sortTree(item.children) }));

  return sortTree(roots);
}

function categoryTreeCount(node, parts, categories) {
  const ids = new Set([node.id, ...descendantCategoryIds(categories, node.id)]);
  return parts.filter((part) => ids.has(part.categoryId)).length;
}

function orderedCategoryDrafts(categories) {
  return flattenCategoryOptions(categories).map((category, index) => {
    const { depth, label, fullLabel, ...cleanCategory } = category;
    return { ...cleanCategory, sortOrder: index };
  });
}

export function CategoryTreeNode({ node, parts, categories, activeId, onSelect, onDropPart, draggingPartId = '', depth = 0 }) {
  const [open, setOpen] = useState(false);
  const hasChildren = node.children.length > 0;

  return (
    <div>
      <div className="category-tree-line" style={{ paddingLeft: `${depth * 14}px` }}>
        {hasChildren ? (
          <button className="tree-toggle" onClick={() => setOpen((value) => !value)}>{open ? '-' : '+'}</button>
        ) : <span className="tree-toggle-spacer" />}
        <button
          data-library-category-id={node.id}
          className={`category-row tree-row ${activeId === node.id ? 'active' : ''} ${draggingPartId ? 'drop-ready' : ''}`}
          onClick={() => onSelect(node.id)}
        >
          {node.name} <span>{categoryTreeCount(node, parts, categories)}</span>
        </button>
      </div>
      {open && hasChildren && node.children.map((child) => (
        <CategoryTreeNode
          key={child.id}
          node={child}
          parts={parts}
          categories={categories}
          activeId={activeId}
          onSelect={onSelect}
          onDropPart={onDropPart}
          draggingPartId={draggingPartId}
          depth={depth + 1}
        />
      ))}
    </div>
  );
}

export function CategoryManager({ categories, onUpdate, onClose }) {
  const [drafts, setDrafts] = useState(categories);
  const [newCategory, setNewCategory] = useState({ name: '', parentId: '' });
  const [dragId, setDragId] = useState('');
  const [dragOverId, setDragOverId] = useState('');
  const [dragOverPosition, setDragOverPosition] = useState('before');
  const [mergeSource, setMergeSource] = useState('');
  const [mergeTarget, setMergeTarget] = useState('');
  const [remaps, setRemaps] = useState({});
  const orderedDrafts = flattenCategoryOptions(drafts.filter((category) => category.id !== 'cat-unassigned'));

  useEffect(() => {
    setDrafts(categories);
  }, [categories]);

  const applyCategories = (nextDrafts, nextRemaps = remaps) => {
    const ordered = orderedCategoryDrafts(nextDrafts);
    setDrafts(ordered);
    onUpdate(ordered, nextRemaps);
  };

  const updateCategory = (categoryId, patch) => {
    applyCategories(drafts.map((category) => category.id === categoryId ? { ...category, ...patch } : category));
  };

  const addCategory = () => {
    if (!newCategory.name.trim()) return;
    applyCategories([
      ...drafts,
      {
        id: makeId('cat'),
        name: newCategory.name.trim(),
        parentId: newCategory.parentId || null,
        sortOrder: drafts.length,
      },
    ]);
    setNewCategory({ name: '', parentId: '' });
  };

  const deleteCategory = (categoryId) => {
    const blocked = new Set([categoryId, ...descendantCategoryIds(drafts, categoryId)]);
    applyCategories(drafts.filter((category) => !blocked.has(category.id)));
  };

  const exportTemplate = () => {
    downloadBytes('buildbook-categories.json', new TextEncoder().encode(JSON.stringify(drafts, null, 2)), 'application/json');
  };

  const importTemplate = async (file) => {
    if (!file) return;
    const imported = JSON.parse(await file.text());
    if (!Array.isArray(imported)) return;
    applyCategories(imported.map((category, index) => ({ id: category.id || makeId('cat'), name: category.name || 'Category', parentId: category.parentId || null, sortOrder: category.sortOrder ?? index })));
  };

  const reorderCategory = (activeDragId, targetId, position = 'before') => {
    setDragOverId('');
    if (!activeDragId || activeDragId === targetId) return;
    const dragged = drafts.find((category) => category.id === activeDragId);
    const target = drafts.find((category) => category.id === targetId);
    if (!dragged || !target) return;
    if (descendantCategoryIds(drafts, dragged.id).includes(target.id)) return;

    const nextParentId = target.parentId || null;
    const moved = drafts.map((category) => (
      category.id === dragged.id ? { ...category, parentId: nextParentId } : category
    ));
    const siblings = moved
      .filter((category) => (category.parentId || null) === nextParentId)
      .sort((a, b) => ((a.sortOrder ?? 0) - (b.sortOrder ?? 0)) || a.name.localeCompare(b.name));
    const fromIndex = siblings.findIndex((category) => category.id === dragged.id);
    let targetIndex = siblings.findIndex((category) => category.id === target.id);
    if (fromIndex < 0 || targetIndex < 0) return;
    const [item] = siblings.splice(fromIndex, 1);
    targetIndex = siblings.findIndex((category) => category.id === target.id);
    siblings.splice(targetIndex + (position === 'after' ? 1 : 0), 0, item);
    const siblingOrder = new Map(siblings.map((category, index) => [category.id, index]));

    applyCategories(moved.map((category) => (
      siblingOrder.has(category.id) ? { ...category, sortOrder: siblingOrder.get(category.id) } : category
    )));
    setDragId('');
    setDragOverPosition('before');
  };

  const categoryDropAtPoint = (clientX, clientY) => {
    const row = document.elementFromPoint(clientX, clientY)?.closest('[data-category-id]');
    if (!row) return { id: '', position: 'before' };
    const rect = row.getBoundingClientRect();
    return { id: row.dataset.categoryId || '', position: clientY > rect.top + rect.height / 2 ? 'after' : 'before' };
  };

  const startCategoryDrag = (event, categoryId) => {
    event.preventDefault();
    const handle = event.currentTarget;
    setDragId(categoryId);
    handle.setPointerCapture?.(event.pointerId);

    const moveCategory = (moveEvent) => {
      const target = categoryDropAtPoint(moveEvent.clientX, moveEvent.clientY);
      setDragOverId(target.id && target.id !== categoryId ? target.id : '');
      setDragOverPosition(target.position);
    };
    const finishCategoryDrag = (upEvent) => {
      const target = categoryDropAtPoint(upEvent.clientX, upEvent.clientY);
      handle.releasePointerCapture?.(event.pointerId);
      handle.removeEventListener('pointermove', moveCategory);
      handle.removeEventListener('pointerup', finishCategoryDrag);
      handle.removeEventListener('pointercancel', cancelCategoryDrag);
      reorderCategory(categoryId, target.id, target.position);
    };
    const cancelCategoryDrag = () => {
      handle.releasePointerCapture?.(event.pointerId);
      handle.removeEventListener('pointermove', moveCategory);
      handle.removeEventListener('pointerup', finishCategoryDrag);
      handle.removeEventListener('pointercancel', cancelCategoryDrag);
      setDragId('');
      setDragOverId('');
      setDragOverPosition('before');
    };

    handle.addEventListener('pointermove', moveCategory);
    handle.addEventListener('pointerup', finishCategoryDrag);
    handle.addEventListener('pointercancel', cancelCategoryDrag);
  };

  const mergeCategory = () => {
    if (!mergeSource || !mergeTarget || mergeSource === mergeTarget) return;
    const blocked = new Set([mergeSource, ...descendantCategoryIds(drafts, mergeSource)]);
    if (blocked.has(mergeTarget)) return;

    const nextDrafts = drafts
      .filter((category) => category.id !== mergeSource)
      .map((category) => category.parentId === mergeSource ? { ...category, parentId: mergeTarget } : category);
    const nextRemaps = { ...remaps, [mergeSource]: mergeTarget };
    setRemaps(nextRemaps);
    applyCategories(nextDrafts, nextRemaps);
    setMergeSource('');
    setMergeTarget('');
  };

  const levelLabel = (depth) => (depth === 0 ? 'Root' : `Sub ${depth}`);

  return (
    <div className="modal-overlay" onClick={(event) => event.target === event.currentTarget && onClose()}>
      <div className="modal category-manager-modal">
        <div className="section-title">
          <h2>Edit Categories</h2>
          <button className="ghost modal-x" onClick={onClose}>x</button>
        </div>
        <div className="category-template-actions">
          <button className="ghost" onClick={exportTemplate}>Export Template</button>
          <label className="file-picker header-picker">
            <input
              type="file"
              accept=".json"
              onChange={(event) => {
                importTemplate(event.target.files?.[0]);
                event.target.value = '';
              }}
            />
            Import Template
          </label>
        </div>
        <section className="category-create-box">
          <input value={newCategory.name} onChange={(event) => setNewCategory((current) => ({ ...current, name: event.target.value }))} placeholder="New category name" />
          <select value={newCategory.parentId} onChange={(event) => setNewCategory((current) => ({ ...current, parentId: event.target.value }))}>
            <option value="">Root category</option>
            {orderedDrafts.map((category) => <option key={category.id} value={category.id}>{category.fullLabel}</option>)}
          </select>
          <button onClick={addCategory}>Add Category</button>
        </section>
        <section className="category-merge-box">
          <div>
            <h3>Merge Categories</h3>
            <p>Move parts out of one category and delete it. Child categories move under the destination.</p>
          </div>
          <select value={mergeSource} onChange={(event) => setMergeSource(event.target.value)}>
            <option value="">Category to merge...</option>
            {orderedDrafts.filter((category) => category.id !== 'cat-unassigned').map((category) => (
              <option key={category.id} value={category.id}>{category.fullLabel}</option>
            ))}
          </select>
          <select value={mergeTarget} onChange={(event) => setMergeTarget(event.target.value)}>
            <option value="">Destination...</option>
            {orderedDrafts.filter((category) => category.id !== mergeSource).map((category) => (
              <option key={category.id} value={category.id}>{category.fullLabel}</option>
            ))}
          </select>
          <button className="secondary" onClick={mergeCategory}>Merge</button>
        </section>
        <div className="category-manager-list">
          {orderedDrafts.map((category) => {
            const blocked = new Set([category.id, ...descendantCategoryIds(drafts, category.id)]);
            return (
              <div
                key={category.id}
                data-category-id={category.id}
                className={`category-edit-row depth-${Math.min(category.depth, 4)} ${dragId === category.id ? 'dragging' : ''} ${dragOverId === category.id ? `drop-${dragOverPosition}` : ''}`}
                style={{ marginLeft: `${category.depth * 28}px` }}
              >
                <span
                  className="category-drag-handle"
                  onPointerDown={(event) => startCategoryDrag(event, category.id)}
                  title="Drag to reorder"
                >
                  ::
                </span>
                <span className={`category-depth-pill depth-${Math.min(category.depth, 4)}`}>{levelLabel(category.depth)}</span>
                <input value={category.name} onChange={(event) => updateCategory(category.id, { name: event.target.value })} />
                <select value={category.parentId || ''} onChange={(event) => updateCategory(category.id, { parentId: event.target.value || null })}>
                  <option value="">Root category</option>
                  {orderedDrafts.filter((option) => !blocked.has(option.id)).map((option) => (
                    <option key={option.id} value={option.id}>{option.fullLabel}</option>
                  ))}
                </select>
                <button className="ghost" disabled={category.id === 'cat-unassigned'} onClick={() => deleteCategory(category.id)}>Delete</button>
              </div>
            );
          })}
        </div>
        <div className="modal-footer">
          <button className="secondary" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  );
}

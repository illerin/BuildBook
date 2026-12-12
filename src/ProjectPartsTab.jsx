import React, { useEffect, useRef, useState } from 'react';
import LinkPartModal from './LinkPartModal';
import { PartEditor } from './PartEditor';
import { PartInfoModal, PartPreviewImage } from './PartInfoModal';
import { categoryLabel } from './data';
import { isHostSyncClient } from './desktop';
import { runWhenIdle } from './idle';
import { savePhotoThumbnailFromPath } from './imageHelpers';

export function ProjectPartsTab({
  project,
  parts,
  categories,
  projects,
  storageLocations = [],
  onUpdate,
  onUpdatePart,
  onUpdatePartStorage,
  onCreateCategory,
  onLinkProject,
  onUnlinkProject,
  onProjectQuantityChange,
  onDuplicatePart,
  onDeletePart,
}) {
  const [selectedPart, setSelectedPart] = useState(null);
  const [editingPartId, setEditingPartId] = useState('');
  const [linkingPart, setLinkingPart] = useState(false);
  const thumbnailJobsRef = useRef(new Set());
  const linkedParts = project.partIds.map((id) => parts.find((part) => part.id === id)).filter(Boolean);

  useEffect(() => {
    if (!selectedPart) return;
    const refreshed = parts.find((part) => part.id === selectedPart.id);
    if (refreshed && refreshed !== selectedPart) setSelectedPart(refreshed);
  }, [parts, selectedPart]);

  useEffect(() => {
    if (isHostSyncClient()) return undefined;
    const missing = linkedParts.filter((part) => part.image && !part.imageThumbnail && !thumbnailJobsRef.current.has(part.id));
    if (!missing.length) return undefined;
    return runWhenIdle(() => {
      missing.slice(0, 2).forEach((part) => {
        thumbnailJobsRef.current.add(part.id);
        savePhotoThumbnailFromPath(part.image, part.name, `part-images/${part.id}/thumbs`)
          .then((thumbnail) => onUpdatePart(part.id, { imageThumbnail: thumbnail.path }))
          .catch((error) => console.warn('Could not create part thumbnail', error))
          .finally(() => thumbnailJobsRef.current.delete(part.id));
      });
    });
  }, [linkedParts, onUpdatePart]);

  const linkPart = (partId) => {
    if (!partId || project.partIds.includes(partId)) return;
    onUpdate({
      partIds: [...project.partIds, partId],
      partQuantities: { ...(project.partQuantities || {}), [partId]: project.partQuantities?.[partId] || 1 },
    });
    setLinkingPart(false);
  };

  const unlinkPart = (partId) => {
    const nextQuantities = { ...(project.partQuantities || {}) };
    delete nextQuantities[partId];
    onUpdate({ partIds: project.partIds.filter((id) => id !== partId), partQuantities: nextQuantities });
    setSelectedPart((part) => part?.id === partId ? null : part);
  };

  const updatePartQuantity = (partId, quantity) => {
    const safeQuantity = Math.max(0, Number(quantity) || 0);
    onUpdate({ partQuantities: { ...(project.partQuantities || {}), [partId]: safeQuantity } });
  };

  return (
    <div className="parts-workspace">
      <div>
        <div className="section-toolbar">
          <button onClick={() => setLinkingPart(true)}>Link Part</button>
        </div>
        {linkedParts.length === 0 ? <section className="panel empty-panel">No parts linked yet.</section> : (
          <div className="linked-part-grid">
            {linkedParts.map((part) => (
              <button key={part.id} className="linked-part-card" onClick={() => setSelectedPart(part)}>
                <div className="part-image">{part.image ? <PartPreviewImage part={part} /> : part.name.slice(0, 2).toUpperCase()}</div>
                <strong>{part.name}</strong>
                <span>{categoryLabel(categories, part.categoryId)}</span>
                <small>{part.storageLocation || 'No location set'}</small>
              </button>
            ))}
          </div>
        )}
      </div>
      <section className="panel build-parts-card">
        <div className="section-title">
          <h2>Build Parts</h2>
        </div>
        {linkedParts.length ? (
          <div className="project-part-qty-list">
            {linkedParts.map((part) => (
              <div key={part.id} className="project-part-qty-row">
                <span className="project-part-qty-name">{part.name}</span>
                <div className="qty-stepper">
                  <input
                    type="number"
                    min="0"
                    value={project.partQuantities?.[part.id] ?? 1}
                    onChange={(event) => updatePartQuantity(part.id, event.target.value)}
                  />
                </div>
              </div>
            ))}
          </div>
        ) : <p>Link parts to set project-specific quantities.</p>}
      </section>
      {selectedPart && (
        <PartInfoModal
          part={selectedPart}
          categories={categories}
          onClose={() => setSelectedPart(null)}
          onUnlink={unlinkPart}
          onEdit={(partId) => {
            setSelectedPart(null);
            setEditingPartId(partId);
          }}
          onUpdatePart={onUpdatePart}
        />
      )}
      {editingPartId && parts.find((part) => part.id === editingPartId) && (
        <div className="modal-overlay" onClick={(event) => event.target === event.currentTarget && setEditingPartId('')}>
          <div className="modal part-library-modal">
            <PartEditor
              part={parts.find((part) => part.id === editingPartId)}
              categories={categories}
              projects={projects}
              storageLocations={storageLocations}
              onClose={() => setEditingPartId('')}
              onUpdate={(patch) => onUpdatePart(editingPartId, patch)}
              onStorageChange={(selection) => onUpdatePartStorage(editingPartId, selection)}
              onLinkProject={onLinkProject}
              onUnlinkProject={onUnlinkProject}
              onProjectQuantityChange={onProjectQuantityChange}
              onDuplicate={() => {
                const target = parts.find((part) => part.id === editingPartId);
                if (target) onDuplicatePart(target);
              }}
              onDelete={async () => {
                const deleted = await onDeletePart(editingPartId);
                if (deleted !== false) setEditingPartId('');
              }}
            />
          </div>
        </div>
      )}
      {linkingPart && (
        <LinkPartModal
          parts={parts}
          linkedIds={project.partIds}
          categories={categories}
          onLink={linkPart}
          onClose={() => setLinkingPart(false)}
          renderPartImage={(part) => <PartPreviewImage part={part} />}
        />
      )}
    </div>
  );
}

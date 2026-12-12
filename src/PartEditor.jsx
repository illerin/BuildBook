import React, { useMemo, useState } from 'react';
import { ExpandablePdfPreview, ExpandedPartFileModal, FilePreview, isPreviewableFile } from './FilePreview';
import { flattenCategoryOptions, nestedCategoryLabel, suggestCategoryId } from './categoryHelpers';
import { partInfoText } from './compatibility';
import { makeId } from './data';
import { downloadBytes, openExternalUrl, openStoredFile, savePickedFile } from './desktop';
import { fileLooksImage, firstDroppedFile, imageUrlFromDrop } from './dropHelpers';
import { fileHash } from './fileHash';
import { fileExtension, fileNameFromUrl, safeName } from './files';
import { savePartImageUrlWithThumbnail, savePartImageWithThumbnail } from './imageHelpers';
import { saveImageFromUrl } from './richText';
import { StoredImage } from './sharedUi';
import { storageSelectionFromPart } from './storageLocationHelpers';

export function NewPartDialog({ categories, projects, storageLocations = [], onCreate, onClose }) {
  const [draft, setDraft] = useState({
    name: '',
    categoryId: 'cat-unassigned',
    productUrl: '',
    storageContainerId: '',
    storageSlotId: '',
    newContainerName: '',
    newSlotName: '',
    imageFile: null,
    imageUrl: '',
    documentFile: null,
    documentUrl: '',
    projectId: '',
    specSummary: '',
    notes: '',
    newCategoryName: '',
    newCategoryParentId: '',
  });
  const [categoryTouched, setCategoryTouched] = useState(false);
  const [creatingCategory, setCreatingCategory] = useState(false);
  const [creatingContainer, setCreatingContainer] = useState(false);
  const [creatingSlot, setCreatingSlot] = useState(false);
  const [imageDropActive, setImageDropActive] = useState(false);
  const [documentDropActive, setDocumentDropActive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [imageError, setImageError] = useState('');
  const [documentError, setDocumentError] = useState('');
  const categoryOptions = useMemo(() => flattenCategoryOptions(categories), [categories]);

  const updateName = (name) => {
    setDraft((current) => ({
      ...current,
      name,
      categoryId: categoryTouched ? current.categoryId : suggestCategoryId(name, categories),
    }));
  };

  const save = async () => {
    setBusy(true);
    setError('');
    setImageError('');
    setDocumentError('');
    try {
      await onCreate(draft);
    } catch (err) {
      const message = String(err?.message || err);
      if (draft.imageUrl && /image|download|remote|fetch|curl|url/i.test(message)) {
        setImageError(message);
      } else if (draft.documentUrl && /document|download|remote|fetch|curl|url/i.test(message)) {
        setDocumentError(message);
      } else {
        setError(message);
      }
    } finally {
      setBusy(false);
    }
  };

  const setImageFile = (file) => {
    if (!file) return;
    setImageError('');
    setDraft((current) => ({ ...current, imageFile: file, imageUrl: '' }));
  };

  const setImageUrl = (url) => {
    if (!url) return;
    setImageError('');
    setDraft((current) => ({ ...current, imageFile: null, imageUrl: url }));
  };

  const clearImageSource = () => {
    setImageError('');
    setDraft((current) => ({ ...current, imageFile: null, imageUrl: '' }));
  };

  const setDocumentFile = (file) => {
    if (!file) return;
    setDocumentError('');
    setDraft((current) => ({ ...current, documentFile: file, documentUrl: '' }));
  };

  const setDocumentUrl = (url) => {
    if (!url) return;
    setDocumentError('');
    setDraft((current) => ({ ...current, documentFile: null, documentUrl: url }));
  };

  const clearDocumentSource = () => {
    setDocumentError('');
    setDraft((current) => ({ ...current, documentFile: null, documentUrl: '' }));
  };

  return (
    <div className="modal-overlay" onClick={(event) => event.target === event.currentTarget && onClose()}>
      <div className="modal new-part-modal">
        <h2>New Part</h2>
        <div className="new-part-grid">
          <label>Name<input autoFocus value={draft.name} onChange={(event) => updateName(event.target.value)} /></label>
          <label>Category
            <select value={creatingCategory ? '__new__' : draft.categoryId} onChange={(event) => {
              setCategoryTouched(true);
              if (event.target.value === '__new__') {
                setCreatingCategory(true);
                setDraft((current) => ({ ...current, categoryId: 'cat-unassigned' }));
              } else {
                setCreatingCategory(false);
                setDraft((current) => ({ ...current, categoryId: event.target.value, newCategoryName: '', newCategoryParentId: '' }));
              }
            }}>
              <option value="__new__">Create new category...</option>
              <option value="cat-unassigned">Uncategorized</option>
              {categoryOptions.filter((category) => category.id !== 'cat-unassigned').map((category) => (
                <option key={category.id} value={category.id}>{nestedCategoryLabel(category)}</option>
              ))}
            </select>
          </label>
          {creatingCategory && (
            <div className="mini-create-grid wide">
              <input value={draft.newCategoryName} onChange={(event) => setDraft((current) => ({ ...current, newCategoryName: event.target.value }))} placeholder="New category name" />
              <select value={draft.newCategoryParentId} onChange={(event) => setDraft((current) => ({ ...current, newCategoryParentId: event.target.value }))}>
                <option value="">Root category</option>
                {categoryOptions.filter((category) => category.id !== 'cat-unassigned').map((category) => (
                  <option key={category.id} value={category.id}>{nestedCategoryLabel(category)}</option>
                ))}
              </select>
            </div>
          )}
          <label>Product URL<input value={draft.productUrl} onChange={(event) => setDraft((current) => ({ ...current, productUrl: event.target.value }))} placeholder="https://..." /></label>
          <label>Storage container
            <select value={creatingContainer ? '__new__' : draft.storageContainerId} onChange={(event) => {
              if (event.target.value === '__new__') {
                setCreatingContainer(true);
                setCreatingSlot(true);
                setDraft((current) => ({ ...current, storageContainerId: '', storageSlotId: '' }));
              } else {
                setCreatingContainer(false);
                setDraft((current) => ({ ...current, storageContainerId: event.target.value, storageSlotId: '', newContainerName: '', newSlotName: '' }));
              }
            }}>
              <option value="__new__">Create new container...</option>
              <option value="">No container</option>
              {storageLocations.map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}
            </select>
          </label>
          {creatingContainer && (
            <label>New container<input value={draft.newContainerName} onChange={(event) => setDraft((current) => ({ ...current, newContainerName: event.target.value }))} placeholder="Organizer A, Drawer Cabinet..." /></label>
          )}
          <label>Slot / bin / drawer
            <select
              disabled={!draft.storageContainerId && !creatingContainer}
              value={creatingSlot ? '__new__' : draft.storageSlotId}
              onChange={(event) => {
                if (event.target.value === '__new__') {
                  setCreatingSlot(true);
                  setDraft((current) => ({ ...current, storageSlotId: '' }));
                } else {
                  setCreatingSlot(false);
                  setDraft((current) => ({ ...current, storageSlotId: event.target.value, newSlotName: '' }));
                }
              }}
            >
              <option value="__new__">Create new slot...</option>
              <option value="">No slot</option>
              {(storageLocations.find((location) => location.id === draft.storageContainerId)?.slots || []).map((slot) => <option key={slot.id} value={slot.id}>{slot.name}</option>)}
            </select>
          </label>
          {creatingSlot && (
            <label>New slot<input value={draft.newSlotName} onChange={(event) => setDraft((current) => ({ ...current, newSlotName: event.target.value }))} placeholder="Bin 1, Drawer 3, Loose..." /></label>
          )}
          <div
            className={`new-part-drop-field wide ${imageDropActive ? 'drop-active' : ''}`}
            onDragOver={(event) => {
              event.preventDefault();
              setImageDropActive(true);
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) setImageDropActive(false);
            }}
            onDrop={(event) => {
              const url = imageUrlFromDrop(event);
              setImageDropActive(false);
              const file = firstDroppedFile(event, fileLooksImage);
              if (file) setImageFile(file);
              else setImageUrl(url);
            }}
          >
            <span className="new-part-drop-label">Image</span>
            <div className="new-part-image-actions">
              <button className="ghost" type="button" disabled={!draft.name.trim()} onClick={() => openExternalUrl(`https://www.google.com/search?tbm=isch&q=${encodeURIComponent(draft.name)}`)}>Search web for Image</button>
              <label className="file-picker header-picker">
                <input type="file" accept="image/*" onChange={(event) => setImageFile(event.target.files?.[0])} />
                Choose Image
              </label>
            </div>
            <div className="new-part-file-actions">
              <span>{draft.imageFile?.name || (draft.imageUrl ? fileNameFromUrl(draft.imageUrl) : 'Drag image here')}</span>
              {(draft.imageFile || draft.imageUrl) && <button className="ghost" type="button" onClick={clearImageSource}>Remove</button>}
            </div>
            {imageError && <p className="error-text inline-error">{imageError}</p>}
          </div>
          <div
            className={`new-part-drop-field ${documentDropActive ? 'drop-active' : ''}`}
            onDragOver={(event) => {
              event.preventDefault();
              setDocumentDropActive(true);
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) setDocumentDropActive(false);
            }}
            onDrop={(event) => {
              const url = imageUrlFromDrop(event);
              setDocumentDropActive(false);
              const file = firstDroppedFile(event);
              if (file) setDocumentFile(file);
              else setDocumentUrl(url);
            }}
          >
            <label>Document<input type="file" onChange={(event) => setDocumentFile(event.target.files?.[0])} /></label>
            <div className="new-part-file-actions">
              <span>{draft.documentFile?.name || (draft.documentUrl ? fileNameFromUrl(draft.documentUrl) : 'Drag document here')}</span>
              {(draft.documentFile || draft.documentUrl) && <button className="ghost" type="button" onClick={clearDocumentSource}>Remove</button>}
            </div>
            {documentError && <p className="error-text inline-error">{documentError}</p>}
          </div>
          <label>Add to project
            <select value={draft.projectId} onChange={(event) => setDraft((current) => ({ ...current, projectId: event.target.value }))}>
              <option value="">Do not link yet</option>
              {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
            </select>
          </label>
          <label className="wide">Spec summary<textarea value={draft.specSummary} onChange={(event) => setDraft((current) => ({ ...current, specSummary: event.target.value }))} /></label>
          <label className="wide">Notes<textarea value={draft.notes} onChange={(event) => setDraft((current) => ({ ...current, notes: event.target.value }))} /></label>
        </div>
        {error && <p className="error-text">{error}</p>}
        <div className="modal-footer">
          <button className="secondary" onClick={onClose} disabled={busy}>Cancel</button>
          <button onClick={save} disabled={busy || !draft.name.trim()}>{busy ? 'Saving...' : 'Save'}</button>
        </div>
      </div>
    </div>
  );
}

export function PartEditor({ part, categories, projects, storageLocations = [], onUpdate, onStorageChange, onLinkProject, onUnlinkProject, onProjectQuantityChange, onDuplicate, onDelete, onClose }) {
  const [documentError, setDocumentError] = useState('');
  const [documentBusy, setDocumentBusy] = useState(false);
  const [imageBusy, setImageBusy] = useState(false);
  const [imageError, setImageError] = useState('');
  const [imageDropActive, setImageDropActive] = useState(false);
  const [documentDropActive, setDocumentDropActive] = useState(false);
  const [creatingContainer, setCreatingContainer] = useState(false);
  const [creatingSlot, setCreatingSlot] = useState(false);
  const [newContainerName, setNewContainerName] = useState('');
  const [newSlotName, setNewSlotName] = useState('');
  const [projectToLink, setProjectToLink] = useState('');
  const [expandedPreview, setExpandedPreview] = useState(null);
  const [renamingDoc, setRenamingDoc] = useState({ id: '', name: '' });
  const previewDocument = part.documents.find((doc) => doc.isPrimary && isPreviewableFile(doc))
    || part.documents.find(isPreviewableFile);
  const linkedProjects = (projects || []).filter((project) => project.partIds.includes(part.id));
  const linkableProjects = (projects || []).filter((project) => !project.partIds.includes(part.id));
  const storageSelection = storageSelectionFromPart(part, storageLocations);
  const selectedContainer = storageLocations.find((location) => location.id === storageSelection.containerId);

  const commitStorage = (patch = {}) => {
    onStorageChange({
      containerId: storageSelection.containerId,
      slotId: storageSelection.slotId,
      newContainerName,
      newSlotName,
      ...patch,
    });
  };

  const attachDocument = async (pickedFile = null) => {
    if (!pickedFile) return;
    setDocumentBusy(true);
    setDocumentError('');
    try {
      const stored = await savePickedFile(pickedFile, `part-documents/${part.id}`);
      const contentHash = stored.path ? await fileHash(stored.path).catch(() => '') : '';
      onUpdate({
        documents: [
          ...part.documents,
          {
            id: makeId('doc'),
            name: stored.name,
            path: stored.path,
            sourcePath: '',
            storageMode: 'copy',
            size: stored.size,
            contentHash,
            type: stored.name.toLowerCase().endsWith('.pdf') ? 'datasheet' : 'document',
            isPrimary: !part.documents.length,
            createdAt: new Date().toISOString(),
          },
        ],
      });
    } catch (error) {
      setDocumentError(String(error));
    } finally {
      setDocumentBusy(false);
    }
  };

  const setPrimaryDocument = (docId) => {
    onUpdate({ documents: part.documents.map((doc) => ({ ...doc, isPrimary: doc.id === docId })) });
  };

  const renameDocument = () => {
    const name = renamingDoc.name.trim();
    if (!renamingDoc.id || !name) return;
    onUpdate({ documents: part.documents.map((doc) => doc.id === renamingDoc.id ? { ...doc, name } : doc) });
    setRenamingDoc({ id: '', name: '' });
  };

  const updateImage = async (file) => {
    if (!file) return;
    const isImage = file.type.startsWith('image/') || /\.(avif|bmp|gif|jpe?g|png|svg|webp)$/i.test(file.name);
    if (!isImage) {
      setImageError('Only image files can be used as the part photo.');
      return;
    }
    setImageError('');
    setImageBusy(true);
    try {
      onUpdate(await savePartImageWithThumbnail(file, part.id));
    } catch (error) {
      setImageError(String(error));
    } finally {
      setImageBusy(false);
    }
  };

  const updateImageUrl = async (url) => {
    if (!url) return;
    setImageError('');
    setImageBusy(true);
    try {
      onUpdate(await savePartImageUrlWithThumbnail(url, part.id));
    } catch (error) {
      setImageError(String(error));
    } finally {
      setImageBusy(false);
    }
  };

  const attachDocumentUrl = async (url) => {
    if (!url) return;
    setDocumentBusy(true);
    setDocumentError('');
    try {
      const stored = await saveImageFromUrl(url, `part-documents/${part.id}`);
      const contentHash = stored.path ? await fileHash(stored.path).catch(() => '') : '';
      onUpdate({
        documents: [
          ...part.documents,
          {
            id: makeId('doc'),
            name: stored.name,
            path: stored.path,
            sourcePath: '',
            storageMode: 'copy',
            size: stored.size,
            contentHash,
            type: stored.name.toLowerCase().endsWith('.pdf') ? 'datasheet' : 'document',
            isPrimary: !part.documents.length,
            createdAt: new Date().toISOString(),
          },
        ],
      });
    } catch (error) {
      setDocumentError(String(error));
    } finally {
      setDocumentBusy(false);
    }
  };

  return (
    <section className="panel detail-panel">
      <div className="section-title part-editor-title">
        <h2>{part.name}</h2>
        {onClose && <button className="close-button" onClick={onClose}>Close</button>}
        <button className="ghost" onClick={() => downloadBytes(`${safeName(part.name)}-part-info.txt`, new TextEncoder().encode(partInfoText(part, categories)), 'text/plain')}>Export Info</button>
        <button className="ghost" onClick={onDuplicate}>Duplicate</button>
        <button className="ghost danger-button" onClick={onDelete}>Delete</button>
      </div>
      <div className="part-editor-layout">
        <div className="part-editor-main">
          <div
            className={`part-editor-image drop-target ${imageDropActive ? 'drop-active' : ''}`}
            onDragOverCapture={(event) => {
              event.preventDefault();
              event.dataTransfer.dropEffect = 'copy';
              setImageDropActive(true);
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) setImageDropActive(false);
            }}
            onDropCapture={(event) => {
              const url = imageUrlFromDrop(event);
              setImageDropActive(false);
              const file = firstDroppedFile(event, fileLooksImage);
              if (file) updateImage(file);
              else updateImageUrl(url);
            }}
          >
            <button
              className="image-expand-button"
              disabled={!part.image}
              onClick={() => part.image && setExpandedPreview({ name: `${part.name} image`, path: part.image, previewType: 'image' })}
            >
              <div className="part-image detail-image">{part.image ? <StoredImage path={part.image} alt="" /> : part.name.slice(0, 2).toUpperCase()}</div>
            </button>
            <div className="part-image-actions">
              <label className="file-picker compact-picker">
                <input
                  type="file"
                  accept="image/*"
                  onChange={(event) => {
                    updateImage(event.target.files?.[0]);
                    event.target.value = '';
                  }}
                />
                {imageBusy ? 'Saving...' : part.image ? 'Change Image' : 'Add Image'}
              </label>
              <button
                className="ghost"
                type="button"
                onClick={() => openExternalUrl(`https://www.google.com/search?tbm=isch&q=${encodeURIComponent(part.name)}`)}
                disabled={!part.name.trim()}
              >
                Search web for Image
              </button>
            </div>
            {imageError && <p className="error-text">{imageError}</p>}
          </div>
          <label>Name<input value={part.name} onChange={(event) => onUpdate({ name: event.target.value })} /></label>
          <label>
            Category
            <select value={part.categoryId} onChange={(event) => onUpdate({ categoryId: event.target.value })}>
              {flattenCategoryOptions(categories).map((category) => <option key={category.id} value={category.id}>{nestedCategoryLabel(category)}</option>)}
            </select>
          </label>
          <label>Storage Container
            <select value={creatingContainer ? '__new__' : storageSelection.containerId} onChange={(event) => {
              if (event.target.value === '__new__') {
                setCreatingContainer(true);
                setCreatingSlot(true);
                setNewContainerName('');
                setNewSlotName('');
              } else {
                setCreatingContainer(false);
                setCreatingSlot(false);
                setNewContainerName('');
                setNewSlotName('');
                commitStorage({ containerId: event.target.value, slotId: '', newContainerName: '', newSlotName: '' });
              }
            }}>
              <option value="__new__">Create new container...</option>
              <option value="">No container</option>
              {storageLocations.map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}
            </select>
          </label>
          {creatingContainer && (
            <label>New Container<input value={newContainerName} onChange={(event) => setNewContainerName(event.target.value)} placeholder="Organizer A, Drawer Cabinet..." /></label>
          )}
          <label>Slot / Bin / Drawer
            <select
              disabled={!storageSelection.containerId && !creatingContainer}
              value={creatingSlot ? '__new__' : storageSelection.slotId}
              onChange={(event) => {
                if (event.target.value === '__new__') {
                  setCreatingSlot(true);
                  setNewSlotName('');
                } else {
                  setCreatingSlot(false);
                  setNewSlotName('');
                  commitStorage({ slotId: event.target.value, newSlotName: '' });
                }
              }}
            >
              <option value="__new__">Create new slot...</option>
              <option value="">No slot</option>
              {(selectedContainer?.slots || []).map((slot) => <option key={slot.id} value={slot.id}>{slot.name}</option>)}
            </select>
          </label>
          {creatingSlot && (
            <div className="input-action-row">
              <input value={newSlotName} onChange={(event) => setNewSlotName(event.target.value)} placeholder="Bin 1, Drawer 3, Loose..." />
              <button
                className="ghost"
                disabled={!storageSelection.containerId && !newContainerName.trim()}
                onClick={() => {
                  commitStorage({ newContainerName, newSlotName });
                  setCreatingContainer(false);
                  setCreatingSlot(false);
                  setNewContainerName('');
                  setNewSlotName('');
                }}
              >
                Save Location
              </button>
            </div>
          )}
          <label>
            Product URL
            <div className="input-action-row">
              <input value={part.productUrl} onChange={(event) => onUpdate({ productUrl: event.target.value })} />
              <button className="ghost" disabled={!part.productUrl} onClick={() => openExternalUrl(part.productUrl)}>Open</button>
            </div>
          </label>
          <label>Spec Summary<textarea value={part.specSummary} onChange={(event) => onUpdate({ specSummary: event.target.value })} /></label>
          <label>Notes<textarea value={part.notes} onChange={(event) => onUpdate({ notes: event.target.value })} /></label>
          <section className="part-project-usage">
            <div className="section-title">
              <h3>Project Usage</h3>
            </div>
            {linkedProjects.length ? linkedProjects.map((project) => (
              <div key={project.id} className="usage-row">
                <span>{project.name}</span>
                <label className="usage-qty-label">
                  <span>Qty</span>
                  <input
                    type="number"
                    min="0"
                    value={project.partQuantities?.[part.id] ?? 1}
                    onChange={(event) => onProjectQuantityChange(project.id, part.id, event.target.value)}
                  />
                </label>
                <button className="ghost" onClick={() => onUnlinkProject(project.id, part.id)}>Unlink</button>
              </div>
            )) : <p>No projects use this part yet.</p>}
            <div className="usage-link-row">
              <select value={projectToLink} onChange={(event) => setProjectToLink(event.target.value)}>
                <option value="">Link to project...</option>
                {linkableProjects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
              </select>
              <button
                className="ghost"
                disabled={!projectToLink}
                onClick={() => {
                  onLinkProject(projectToLink, part.id);
                  setProjectToLink('');
                }}
              >
                Link
              </button>
            </div>
          </section>
        </div>
        <div className="part-editor-side">
          <div className="preview-box">
            <h3>File Preview</h3>
            {previewDocument ? (
              <>
                <div className="list-line">
                  <span>{previewDocument.name}</span>
                  <button className="ghost" onClick={() => openStoredFile(previewDocument.path)}>Open</button>
                </div>
                {fileExtension(previewDocument.name) === '.pdf' ? (
                  <ExpandablePdfPreview pdf={previewDocument} onExpand={() => setExpandedPreview(previewDocument)} />
                ) : (
                  <button className="inline-preview-button" onClick={() => setExpandedPreview(previewDocument)}>
                    <FilePreview file={previewDocument} />
                  </button>
                )}
              </>
            ) : <p>No previewable file attached yet.</p>}
          </div>
          <div
            className={`part-documents-panel drop-target ${documentDropActive ? 'drop-active' : ''}`}
            onDragOver={(event) => {
              event.preventDefault();
              setDocumentDropActive(true);
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget)) setDocumentDropActive(false);
            }}
            onDrop={(event) => {
              const url = imageUrlFromDrop(event);
              setDocumentDropActive(false);
              const file = firstDroppedFile(event);
              if (file) attachDocument(file);
              else attachDocumentUrl(url);
            }}
          >
            <h3>Documents</h3>
            <div className="attach-form vertical">
              <label className="file-picker wide-picker">
                <input
                  type="file"
                  onChange={(event) => {
                    const pickedFile = event.target.files?.[0];
                    if (pickedFile) attachDocument(pickedFile);
                    event.target.value = '';
                  }}
                />
                {documentBusy ? 'Saving...' : 'Choose Document'}
              </label>
            </div>
            {documentError && <p className="error-text">{documentError}</p>}
            {part.documents.map((doc) => (
              <div key={doc.id} className="list-line">
                {renamingDoc.id === doc.id ? (
                  <input
                    className="document-name-input"
                    value={renamingDoc.name}
                    onChange={(event) => setRenamingDoc((current) => ({ ...current, name: event.target.value }))}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') renameDocument();
                      if (event.key === 'Escape') setRenamingDoc({ id: '', name: '' });
                    }}
                    autoFocus
                  />
                ) : <span>{doc.name}</span>}
                <div className="row-actions">
                  {renamingDoc.id === doc.id ? (
                    <>
                      <button className="ghost" onClick={renameDocument} disabled={!renamingDoc.name.trim()}>Save</button>
                      <button className="ghost" onClick={() => setRenamingDoc({ id: '', name: '' })}>Cancel</button>
                    </>
                  ) : (
                    <>
                      <button className="ghost" onClick={() => setRenamingDoc({ id: doc.id, name: doc.name })}>Rename</button>
                      <button className={doc.isPrimary ? 'latest-pill' : 'ghost'} onClick={() => setPrimaryDocument(doc.id)}>{doc.isPrimary ? 'Default' : 'Set Default'}</button>
                      {isPreviewableFile(doc) && (
                        <button className="ghost" onClick={() => setExpandedPreview(doc)}>Preview</button>
                      )}
                      {doc.path && <button className="ghost" onClick={() => openStoredFile(doc.path)}>Open</button>}
                      <button className="ghost" onClick={() => onUpdate({ documents: part.documents.filter((item) => item.id !== doc.id) })}>Delete</button>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
      {expandedPreview && <ExpandedPartFileModal file={expandedPreview} onClose={() => setExpandedPreview(null)} />}
    </section>
  );
}

import React, { useState } from 'react';
import { ExpandablePdfPreview, ExpandedPartFileModal, FilePreview, isPreviewableFile } from './FilePreview';
import { categoryLabel, makeId } from './data';
import { openExternalUrl, openStoredFile, savePickedFile } from './desktop';
import { fileLooksImage, firstDroppedFile, imageUrlFromDrop } from './dropHelpers';
import { fileHash } from './fileHash';
import { fileExtension } from './files';
import { savePartImageUrlWithThumbnail, savePartImageWithThumbnail } from './imageHelpers';
import { saveImageFromUrl } from './richText';
import { StoredImage } from './sharedUi';

export function PartPreviewImage({ part, className = '' }) {
  const fallback = <div className={className || undefined}>{part.name.slice(0, 2).toUpperCase()}</div>;
  if (!part.image && !part.imageThumbnail) return fallback;
  return <StoredImage className={className} path={part.imageThumbnail || part.image} alt="" fallback={fallback} />;
}


export function PartInfoModal({ part, categories, onClose, onUnlink, onEdit, onUpdatePart }) {
  const [expandedPreview, setExpandedPreview] = useState(null);
  const [imageBusy, setImageBusy] = useState(false);
  const [imageError, setImageError] = useState('');
  const [imageDropActive, setImageDropActive] = useState(false);
  const [documentBusy, setDocumentBusy] = useState(false);
  const [documentError, setDocumentError] = useState('');
  const [documentDropActive, setDocumentDropActive] = useState(false);
  const previewDocument = part.documents.find((doc) => doc.isPrimary && isPreviewableFile(doc))
    || part.documents.find(isPreviewableFile);

  const attachDocument = async (pickedFile) => {
    if (!pickedFile) return;
    setDocumentBusy(true);
    setDocumentError('');
    try {
      const stored = await savePickedFile(pickedFile, `part-documents/${part.id}`);
      const contentHash = stored.path ? await fileHash(stored.path).catch(() => '') : '';
      onUpdatePart(part.id, {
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

  const attachDocumentUrl = async (url) => {
    if (!url) return;
    setDocumentBusy(true);
    setDocumentError('');
    try {
      const stored = await saveImageFromUrl(url, `part-documents/${part.id}`);
      const contentHash = stored.path ? await fileHash(stored.path).catch(() => '') : '';
      onUpdatePart(part.id, {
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

  const updateImage = async (file) => {
    if (!file) return;
    setImageBusy(true);
    setImageError('');
    try {
      onUpdatePart(part.id, await savePartImageWithThumbnail(file, part.id));
    } catch (error) {
      setImageError(String(error));
    } finally {
      setImageBusy(false);
    }
  };

  const updateImageUrl = async (url) => {
    if (!url) return;
    setImageBusy(true);
    setImageError('');
    try {
      onUpdatePart(part.id, await savePartImageUrlWithThumbnail(url, part.id));
    } catch (error) {
      setImageError(String(error));
    } finally {
      setImageBusy(false);
    }
  };

  return (
    <div className="modal-overlay" onClick={(event) => event.target === event.currentTarget && onClose()}>
      <div className="modal detail-modal project-part-detail-modal">
        <div className="project-part-header">
          <div
            className={`project-part-summary drop-target ${imageDropActive ? 'drop-active' : ''}`}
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
            <div>
              <span>{categoryLabel(categories, part.categoryId)}</span>
              <h2>{part.name}</h2>
              <p>{part.storageLocation || 'No location set'}</p>
              {imageBusy && <p>Saving image...</p>}
              {imageError && <p className="error-text">{imageError}</p>}
            </div>
          </div>
          <div className="row-actions project-part-header-actions">
            <button className="danger-fill" onClick={() => onUnlink(part.id)}>Unlink</button>
            <button className="ghost" onClick={() => onEdit(part.id)}>Edit</button>
            <button className="close-button" onClick={onClose}>Close</button>
          </div>
        </div>
        <div className="project-part-content">
          <section className="project-part-panel spec-panel">
            <h3>Notes</h3>
            <p>{part.notes || 'No notes yet.'}</p>
            <h3>Product URL</h3>
            {part.productUrl ? (
              <p>
                {part.productUrl}
                <button className="ghost inline-button" onClick={() => openExternalUrl(part.productUrl)}>Open</button>
              </p>
            ) : <p>No product URL set.</p>}
          </section>
          <section
            className={`project-part-panel docs-panel drop-target ${documentDropActive ? 'drop-active' : ''}`}
            onDragOver={(event) => {
              event.preventDefault();
              event.dataTransfer.dropEffect = 'copy';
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
            <div className="section-title">
              <h3>Part Documents</h3>
              <label className="file-picker inline-doc-picker">
                <input
                  type="file"
                  onChange={(event) => {
                    attachDocument(event.target.files?.[0]);
                    event.target.value = '';
                  }}
                />
                {documentBusy ? 'Saving...' : 'Attach'}
              </label>
            </div>
            {documentError && <p className="error-text">{documentError}</p>}
            <div className="part-doc-list">
              {part.documents.length ? part.documents.map((doc) => (
                <div key={doc.id} className="part-doc-row">
                  <span>{doc.name}</span>
                  <small>{doc.type || 'Document'}</small>
                  <div className="row-actions">
                    {isPreviewableFile(doc) && (
                      <button className="ghost" onClick={() => setExpandedPreview(doc)}>Preview</button>
                    )}
                    {doc.path && <button className="ghost" onClick={() => openStoredFile(doc.path)}>Open</button>}
                  </div>
                </div>
              )) : <p>No documents attached.</p>}
            </div>
          </section>
          <section className="project-part-panel pdf-panel">
            <div className="section-title">
              <h3>File Preview</h3>
              {previewDocument?.path && <button className="ghost" onClick={() => openStoredFile(previewDocument.path)}>Open</button>}
            </div>
            {previewDocument ? (
              fileExtension(previewDocument.name) === '.pdf' ? (
                <ExpandablePdfPreview pdf={previewDocument} onExpand={() => setExpandedPreview(previewDocument)} />
              ) : (
                <button className="inline-preview-button" onClick={() => setExpandedPreview(previewDocument)}>
                  <FilePreview file={previewDocument} />
                </button>
              )
            ) : <p>No previewable file attached yet.</p>}
          </section>
          <section className="project-part-panel notes-panel">
            <h3>Spec Summary</h3>
            <p>{part.specSummary || 'No spec summary yet.'}</p>
          </section>
        </div>
      </div>
      {expandedPreview && <ExpandedPartFileModal file={expandedPreview} onClose={() => setExpandedPreview(null)} />}
    </div>
  );
}

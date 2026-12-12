import React, { useEffect, useRef, useState } from 'react';
import { ExpandedPartFileModal } from './FilePreview';
import NoteImageMarkupModal from './NoteImageMarkupModal';
import { makeId } from './data';
import { downloadBytes, readStoredFile, saveBytesFile, savePickedFile } from './desktop';
import { droppedFileList, fileLooksImage } from './dropHelpers';
import { dataUrlToBytes, imageMimeType } from './files';
import { runWhenIdle } from './idle';
import { savePhotoThumbnail, savePhotoThumbnailFromPath } from './imageHelpers';
import { BusyNotice, StoredImage } from './sharedUi';

function compactBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 * 1024 * 1024) return `${(value / 1024 / 1024 / 1024).toFixed(1)} GB`;
  if (value >= 1024 * 1024) return `${Math.round(value / 1024 / 1024)} MB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${value} B`;
}

function PhotoMarkupButton({ photo, projectId, onSave }) {
  const [source, setSource] = useState('');
  const [busy, setBusy] = useState(false);

  const openMarkup = async () => {
    setBusy(true);
    try {
      const bytes = await readStoredFile(photo.markupPath || photo.path);
      setSource(URL.createObjectURL(new Blob([bytes], { type: imageMimeType(photo.name) })));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button className="ghost" onClick={openMarkup} disabled={busy}>{busy ? 'Loading...' : 'Markup'}</button>
      {source && (
        <NoteImageMarkupModal
          source={source}
          onCancel={() => {
            URL.revokeObjectURL(source);
            setSource('');
          }}
          onSave={async (dataUrl) => {
            const stored = await saveBytesFile(`markup-${photo.name || 'photo.png'}`, `project-photos/${projectId}/markup`, dataUrlToBytes(dataUrl));
            let markupThumbnailPath = '';
            try {
              const thumbnail = await savePhotoThumbnail(new Blob([dataUrlToBytes(dataUrl)], { type: imageMimeType(photo.name) }), photo.name, `project-photos/${projectId}/thumbs`);
              markupThumbnailPath = thumbnail.path;
            } catch (error) {
              console.warn('Could not create markup thumbnail', error);
            }
            onSave({ markupPath: stored.path, markupThumbnailPath });
            URL.revokeObjectURL(source);
            setSource('');
          }}
        />
      )}
    </>
  );
}

export function ProjectPhotosTab({ project, onUpdate }) {
  const [newFolderName, setNewFolderName] = useState('');
  const [selectedFolderId, setSelectedFolderId] = useState(project.photoFolders?.[0]?.id || '');
  const [expandedPhoto, setExpandedPhoto] = useState(null);
  const [photoBusy, setPhotoBusy] = useState('');
  const folders = project.photoFolders || [];
  const selectedFolder = folders.find((folder) => folder.id === selectedFolderId) || folders[0];
  const thumbnailJobsRef = useRef(new Set());

  useEffect(() => {
    if (!selectedFolderId && folders[0]) setSelectedFolderId(folders[0].id);
  }, [selectedFolderId, folders]);

  const setFolders = (photoFolders) => onUpdate({ photoFolders });

  const addFolder = () => {
    const name = newFolderName.trim();
    if (!name) return;
    const folder = { id: makeId('photo-folder'), name, photos: [] };
    setFolders([...folders, folder]);
    setSelectedFolderId(folder.id);
    setNewFolderName('');
  };

  const uploadPhotos = async (files) => {
    if (!selectedFolder || !files?.length) return;
    setPhotoBusy(`Uploading ${files.length} photo${files.length === 1 ? '' : 's'}...`);
    try {
      const uploaded = await Promise.all([...files].map(async (file) => {
        const stored = await savePickedFile(file, `project-photos/${project.id}/${selectedFolder.id}`);
        let thumbnailPath = '';
        try {
          const thumbnail = await savePhotoThumbnail(file, stored.name, `project-photos/${project.id}/thumbs`);
          thumbnailPath = thumbnail.path;
        } catch (error) {
          console.warn('Could not create photo thumbnail', error);
        }
        return { id: makeId('photo'), name: stored.name, path: stored.path, thumbnailPath, note: '', createdAt: new Date().toISOString() };
      }));
      setFolders(folders.map((folder) => folder.id === selectedFolder.id ? { ...folder, photos: [...(folder.photos || []), ...uploaded] } : folder));
    } finally {
      setPhotoBusy('');
    }
  };

  useEffect(() => {
    if (!selectedFolder) return;
    const missing = (selectedFolder.photos || []).filter((photo) => {
      const sourcePath = photo.markupPath || photo.path;
      const previewPath = photo.markupPath ? photo.markupThumbnailPath : photo.thumbnailPath;
      return sourcePath && !previewPath && !thumbnailJobsRef.current.has(photo.id);
    });
    if (!missing.length) return undefined;
    return runWhenIdle(() => {
      missing.slice(0, 2).forEach((photo) => {
        thumbnailJobsRef.current.add(photo.id);
        savePhotoThumbnailFromPath(photo.markupPath || photo.path, photo.name, `project-photos/${project.id}/thumbs`)
          .then((thumbnail) => {
            updatePhoto(photo.id, photo.markupPath ? { markupThumbnailPath: thumbnail.path } : { thumbnailPath: thumbnail.path });
          })
          .finally(() => thumbnailJobsRef.current.delete(photo.id));
      });
    });
  }, [selectedFolder, project.id]);

  const updatePhoto = (photoId, patch) => {
    setFolders(folders.map((folder) => folder.id === selectedFolder.id ? {
      ...folder,
      photos: (folder.photos || []).map((photo) => photo.id === photoId ? { ...photo, ...patch } : photo),
    } : folder));
  };

  const removePhoto = (photoId) => {
    setFolders(folders.map((folder) => folder.id === selectedFolder.id ? {
      ...folder,
      photos: (folder.photos || []).filter((photo) => photo.id !== photoId),
    } : folder));
  };

  const downloadPhoto = async (photo) => {
    setPhotoBusy(`Preparing ${photo.name || 'photo'}...`);
    try {
      const path = photo.markupPath || photo.path;
      const bytes = await readStoredFile(path);
      downloadBytes(photo.name || 'photo', bytes, imageMimeType(photo.name));
    } finally {
      setPhotoBusy('');
    }
  };

  return (
    <div className="photo-library-layout">
      <section className="panel photo-folder-panel">
        <h3>Photo Folders</h3>
        <div className="inline-entry">
          <input value={newFolderName} onChange={(event) => setNewFolderName(event.target.value)} placeholder="Folder name" />
          <button onClick={addFolder}>Add</button>
        </div>
        {folders.map((folder) => (
          <button
            key={folder.id}
            className={`photo-folder-button ${selectedFolder?.id === folder.id ? 'active' : ''}`}
            onClick={() => setSelectedFolderId(folder.id)}
          >
            {folder.name} ({folder.photos?.length || 0})
          </button>
        ))}
      </section>
      <section
        className={`panel photo-upload-panel ${photoBusy ? 'drop-active' : ''}`}
        onDragOver={(event) => {
          if (selectedFolder) event.preventDefault();
        }}
        onDrop={(event) => uploadPhotos(droppedFileList(event, fileLooksImage))}
      >
        <div className="section-title">
          <h3>{selectedFolder?.name || 'Photos'}</h3>
          {selectedFolder && (
            <label className="file-picker compact-picker">
              <input disabled={!!photoBusy} type="file" accept="image/*" multiple onChange={(event) => { uploadPhotos(event.target.files); event.target.value = ''; }} />
              {photoBusy ? 'Working...' : 'Upload Photos'}
            </label>
          )}
        </div>
        <BusyNotice label={photoBusy} />
        {!selectedFolder ? <p>Create a folder to start adding project photos.</p> : (
          <div className="photo-grid">
            {(selectedFolder.photos || []).map((photo) => (
              <article key={photo.id} className="photo-card">
                <button className="photo-card-image" onClick={() => setExpandedPhoto({ name: photo.name, path: photo.markupPath || photo.path, previewType: 'image' })}>
                  {photo.markupThumbnailPath || photo.thumbnailPath
                    ? <StoredImage path={photo.markupThumbnailPath || photo.thumbnailPath} alt={photo.name} />
                    : <span>Preview loading</span>}
                </button>
                <strong>{photo.name}</strong>
                <textarea value={photo.note || ''} onChange={(event) => updatePhoto(photo.id, { note: event.target.value })} placeholder="Photo note" />
                <div className="row-actions">
                  <button className="ghost" onClick={() => downloadPhoto(photo)}>Download</button>
                  <PhotoMarkupButton photo={photo} projectId={project.id} onSave={(patch) => updatePhoto(photo.id, patch)} />
                  <button className="ghost danger-button" onClick={() => removePhoto(photo.id)}>Delete</button>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>
      {expandedPhoto && <ExpandedPartFileModal file={expandedPhoto} onClose={() => setExpandedPhoto(null)} />}
    </div>
  );
}

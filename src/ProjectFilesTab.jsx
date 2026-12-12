import React, { useEffect, useMemo, useRef, useState } from 'react';
import { FilePreview } from './FilePreview';
import { fileTrackerLabel, makeId } from './data';
import {
  acceptFromExtensions,
  deleteManagedFiles,
  extensionAllowed,
  fileCheckout,
  isHostSyncClient,
  linkedLocalFile,
  listLinkedFolderFiles,
  openStoredFile,
  openWithProgram,
  overwriteBytesFile,
  pickLinkedFilePath,
  pickLinkedFolderPath,
  prepareEditableFile,
  readStoredFile,
  saveBytesFile,
  savePickedFile,
} from './desktop';
import { fileHash } from './fileHash';
import { fileExtension } from './files';
import { fileHistoryPaths, projectRevisionSettings, pruneTrackedFiles, withLatestVersionNote } from './revisionHelpers';
import { BusyNotice } from './sharedUi';
import { isRemoteBuildBookClient } from './storage';
import { TEXT_EXTENSIONS, cloneLinkedFolderSnapshot, downloadStoredProjectFile, fileDownloadPath, integrityLabel, linkOwnerInfo, linkedOwnerIsThisComputer, linkedOwnerLabel } from './projectFileHelpers';

export function ProjectFilesTab({ project, template, revisionSettings, onUpdate }) {
  const [fileTrackerId, setFileTrackerId] = useState(template.fileTrackers[0]?.id || '');
  const [fileUploadNotes, setFileUploadNotes] = useState('');
  const [stagedAttachment, setStagedAttachment] = useState(null);
  const [fileError, setFileError] = useState('');
  const [fileBusy, setFileBusy] = useState(false);
  const [fileNotice, setFileNotice] = useState('');
  const [editSessions, setEditSessions] = useState({});
  const [selectedFileId, setSelectedFileId] = useState('');
  const [viewerScope, setViewerScope] = useState('latest');
  const [expandedFileGroups, setExpandedFileGroups] = useState({});
  const [replaceTargetFileId, setReplaceTargetFileId] = useState('');
  const autoIntegrityBusyRef = useRef(false);
  const editSessionsRef = useRef({});
  const hostSyncClient = isHostSyncClient();
  const projectFilesRef = useRef(project.files);
  const effectiveRevisionSettings = useMemo(
    () => projectRevisionSettings(project, revisionSettings),
    [project, revisionSettings],
  );

  useEffect(() => {
    projectFilesRef.current = project.files;
  }, [project.files]);

  useEffect(() => {
    editSessionsRef.current = editSessions;
  }, [editSessions]);

  useEffect(() => {
    const refreshCheckouts = () => {
      const paths = [...new Set(Object.values(editSessionsRef.current).map((session) => session.checkoutPath).filter(Boolean))];
      paths.forEach((path) => fileCheckout(path, 'heartbeat').catch(() => {}));
    };
    const timer = window.setInterval(refreshCheckouts, 30000);
    return () => {
      window.clearInterval(timer);
      const paths = [...new Set(Object.values(editSessionsRef.current).map((session) => session.checkoutPath).filter(Boolean))];
      paths.forEach((path) => fileCheckout(path, 'release').catch(() => {}));
    };
  }, [project.id]);

  const trackedItemKey = (file) => file.trackedItemId || file.id;
  const replaceTargetFile = project.files.find((file) => file.id === replaceTargetFileId) || null;
  const applyFileUpdate = async (nextFiles, options = {}) => {
    const { files, deletedPaths } = pruneTrackedFiles(nextFiles, effectiveRevisionSettings);
    onUpdate({ files });
    if (options.selectFileId) setSelectedFileId(options.selectFileId);
    if (deletedPaths.length) {
      try {
        await deleteManagedFiles(deletedPaths);
      } catch (error) {
        setFileError(String(error));
      }
    }
    return files;
  };
  const clearTrackedItemStorage = async (targetFiles) => {
    const deletePaths = [...new Set(targetFiles.flatMap((file) => fileHistoryPaths(file)))];
    if (deletePaths.length) {
      try {
        await deleteManagedFiles(deletePaths);
      } catch (error) {
        setFileError(String(error));
      }
    }
  };

  const attachProjectFile = async (pickedFile = null, linkedPath = '') => {
    const trackerId = replaceTargetFile?.trackerId || fileTrackerId;
    const tracker = template.fileTrackers.find((item) => item.id === trackerId);
    const trimmedPath = linkedPath.trim();
    if ((!trimmedPath && !pickedFile) || !tracker) return;

    const candidateName = pickedFile?.name || trimmedPath;
    if (!extensionAllowed(candidateName, tracker.extensions)) {
      setFileError(`This tracker only accepts: ${tracker.extensions}`);
      return;
    }

    setFileBusy(true);
    setFileError('');
    try {
      const owner = linkOwnerInfo();
      const stored = pickedFile
        ? await savePickedFile(pickedFile, `project-files/${project.id}/${tracker.id}`)
        : linkedLocalFile(trimmedPath);
      const contentHash = stored.path ? await fileHash(stored.path, !pickedFile && isHostSyncClient()).catch(() => '') : '';
      let baselinePath = '';
      let baselineHash = '';
      let baselineSize = 0;
      if (!pickedFile && trimmedPath) {
        const baseline = await saveBytesFile(
          stored.name,
          `project-files/${project.id}/${tracker.id}/linked-baseline`,
          await readStoredFile(trimmedPath, isHostSyncClient()),
        );
        baselinePath = baseline.path;
        baselineHash = await fileHash(baseline.path).catch(() => '');
        baselineSize = baseline.size || 0;
      }
      const trackedItemId = replaceTargetFile ? trackedItemKey(replaceTargetFile) : makeId('tracked-file');
      const baseFiles = replaceTargetFile
        ? project.files.map((file) => trackedItemKey(file) === trackedItemId ? { ...file, latest: false } : file)
        : project.files;
      await applyFileUpdate([
        ...baseFiles,
        {
          id: makeId('file'),
          trackedItemId,
          trackerId: tracker.id,
          name: stored.name,
          path: stored.path,
          sourcePath: pickedFile ? '' : trimmedPath,
          storageMode: pickedFile ? 'copy' : 'link',
          linkedOwnerDeviceId: pickedFile ? '' : owner.deviceId,
          linkedOwnerDeviceName: pickedFile ? '' : owner.deviceName,
          size: stored.size,
          contentHash,
          baselinePath,
          baselineHash,
          baselineSize,
          latest: true,
          notes: fileUploadNotes.trim(),
          createdAt: new Date().toISOString(),
        },
      ]);
      setFileUploadNotes('');
      setStagedAttachment(null);
      setReplaceTargetFileId('');
    } catch (error) {
      setFileError(String(error));
    } finally {
      setFileBusy(false);
    }
  };

  const selectLinkedProjectFile = async () => {
    setFileBusy(true);
    setFileError('');
    try {
      const selectedPath = await pickLinkedFilePath();
      if (selectedPath) setStagedAttachment({ type: 'link-file', path: selectedPath });
    } catch (error) {
      setFileError(String(error));
    } finally {
      setFileBusy(false);
    }
  };

  const selectLinkedProjectFolder = async () => {
    setFileBusy(true);
    setFileError('');
    try {
      const selectedPath = await pickLinkedFolderPath();
      if (selectedPath) setStagedAttachment({ type: 'link-folder', path: selectedPath });
    } catch (error) {
      setFileError(String(error));
    } finally {
      setFileBusy(false);
    }
  };

  const attachProjectFolder = async (pickedFiles = []) => {
    const trackerId = replaceTargetFile?.trackerId || fileTrackerId;
    const tracker = template.fileTrackers.find((item) => item.id === trackerId);
    const allPickedFiles = [...pickedFiles];
    const hasExtensionFilter = Boolean((tracker?.extensions || '').split(',').map((item) => item.trim()).filter(Boolean).length);
    const files = hasExtensionFilter ? allPickedFiles.filter((file) => extensionAllowed(file.name, tracker?.extensions || '')) : allPickedFiles;
    if (!tracker || !files.length) {
      setFileError(tracker?.extensions ? `No files in that folder match: ${tracker.extensions}` : 'No files found in that folder.');
      return;
    }

    setFileBusy(true);
    setFileError('');
    try {
      const now = new Date().toISOString();
      const firstPath = files[0]?.webkitRelativePath || files[0]?.name || 'Folder upload';
      const folderName = firstPath.split('/').filter(Boolean)[0] || 'Folder upload';
      const storedFiles = await Promise.all(files.map(async (file) => {
        const relativePath = file.webkitRelativePath || file.name;
        const relativeParts = relativePath.split('/').filter(Boolean);
        const childRelativePath = relativeParts.length > 1 ? relativeParts.slice(1).join('/') : file.name;
        const folderParts = childRelativePath.split('/').slice(0, -1);
        const library = ['project-files', project.id, tracker.id, folderName, ...folderParts].join('/');
        const stored = await savePickedFile(file, library);
        const contentHash = stored.path ? await fileHash(stored.path).catch(() => '') : '';
        return {
          id: makeId('folder-file'),
          name: relativeParts.length > 1 ? relativePath : stored.name,
          relativePath: childRelativePath,
          path: stored.path,
          size: stored.size,
          contentHash,
        };
      }));
      const folderRecord = {
        id: makeId('file'),
        trackedItemId: replaceTargetFile ? trackedItemKey(replaceTargetFile) : makeId('tracked-file'),
        trackerId: tracker.id,
        type: 'folder',
        name: folderName,
        path: '',
        sourcePath: '',
        storageMode: 'copy',
        size: storedFiles.reduce((total, file) => total + (file.size || 0), 0),
        contentHash: '',
        latest: true,
        notes: fileUploadNotes.trim(),
        folderFiles: storedFiles,
        createdAt: now,
      };
      await applyFileUpdate([
        ...(replaceTargetFile
          ? project.files.map((file) => trackedItemKey(file) === trackedItemKey(replaceTargetFile) ? { ...file, latest: false } : file)
          : project.files),
        folderRecord,
      ]);
      setFileUploadNotes('');
      setStagedAttachment(null);
      setReplaceTargetFileId('');
      if (hasExtensionFilter && files.length !== allPickedFiles.length) setFileError(`Uploaded folder "${folderName}" with ${files.length} matching files. Some files did not match this file type.`);
    } catch (error) {
      setFileError(String(error));
    } finally {
      setFileBusy(false);
    }
  };

  const attachLinkedProjectFolder = async (folderPath) => {
    const trackerId = replaceTargetFile?.trackerId || fileTrackerId;
    const tracker = template.fileTrackers.find((item) => item.id === trackerId);
    if (!tracker || !folderPath) return;
    setFileBusy(true);
    setFileError('');
    try {
      const owner = linkOwnerInfo();
      const allFiles = await listLinkedFolderFiles(folderPath);
      const hasExtensionFilter = Boolean((tracker.extensions || '').split(',').map((item) => item.trim()).filter(Boolean).length);
      const files = hasExtensionFilter ? allFiles.filter((file) => extensionAllowed(file.name, tracker.extensions)) : allFiles;
      if (!files.length) {
        setFileError(tracker.extensions ? `No files in that folder match: ${tracker.extensions}` : 'No files found in that folder.');
        return;
      }
      const now = new Date().toISOString();
      const folderName = folderPath.split(/[\\/]/).filter(Boolean).pop() || 'Linked folder';
      let trackedItemId = replaceTargetFile ? trackedItemKey(replaceTargetFile) : makeId('tracked-file');
      let folderFiles = await Promise.all(files.map(async (file) => ({
        id: makeId('folder-file'),
        name: file.relativePath || file.name,
        relativePath: file.relativePath || file.name,
        path: file.path,
        clientLocal: isHostSyncClient(),
        size: file.size || 0,
        contentHash: file.path ? await fileHash(file.path, isHostSyncClient()).catch(() => '') : '',
      })));
      folderFiles = await cloneLinkedFolderSnapshot(project.id, tracker.id, trackedItemId, folderName, folderFiles);
      await applyFileUpdate([
        ...(replaceTargetFile
          ? project.files.map((file) => trackedItemKey(file) === trackedItemKey(replaceTargetFile) ? { ...file, latest: false } : file)
          : project.files),
        {
          id: makeId('file'),
          trackedItemId,
          trackerId: tracker.id,
          type: 'folder',
          name: folderName,
          path: '',
          sourcePath: folderPath,
          storageMode: 'link',
          linkedOwnerDeviceId: owner.deviceId,
          linkedOwnerDeviceName: owner.deviceName,
          size: folderFiles.reduce((total, file) => total + (file.size || 0), 0),
          contentHash: '',
          latest: true,
          notes: fileUploadNotes.trim(),
          folderFiles,
          createdAt: now,
        },
      ]);
      setFileUploadNotes('');
      setStagedAttachment(null);
      setReplaceTargetFileId('');
      if (hasExtensionFilter && files.length !== allFiles.length) setFileError(`Linked folder "${folderName}" with ${files.length} matching files. Some files did not match this file type.`);
    } catch (error) {
      setFileError(String(error));
    } finally {
      setFileBusy(false);
    }
  };

  const loadStagedAttachment = () => {
    if (!stagedAttachment) return;
    if (stagedAttachment.type === 'upload-file') attachProjectFile(stagedAttachment.file);
    if (stagedAttachment.type === 'upload-folder') attachProjectFolder(stagedAttachment.files);
    if (stagedAttachment.type === 'link-file') attachProjectFile(null, stagedAttachment.path);
    if (stagedAttachment.type === 'link-folder') attachLinkedProjectFolder(stagedAttachment.path);
  };

  const beginReplaceFile = (file) => {
    setReplaceTargetFileId(file.id);
    setFileTrackerId(file.trackerId);
    setSelectedFileId(file.id);
  };

  const toggleLatest = (fileId) => {
    const target = project.files.find((file) => file.id === fileId);
    if (!target) return;
    const targetItemKey = trackedItemKey(target);
    onUpdate({
      files: project.files.map((file) =>
        file.id === fileId
          ? { ...file, latest: !file.latest }
          : trackedItemKey(file) === targetItemKey && !target.latest
            ? { ...file, latest: false }
            : file,
      ),
    });
  };

  const removeFile = async (fileId) => {
    const target = project.files.find((file) => file.id === fileId);
    if (!target) return;
    const itemKey = trackedItemKey(target);
    const remaining = project.files.filter((file) => file.id !== fileId);
    if (!remaining.some((file) => trackedItemKey(file) === itemKey)) {
      await clearTrackedItemStorage(project.files.filter((file) => trackedItemKey(file) === itemKey));
    } else {
      await clearTrackedItemStorage([target]);
    }
    onUpdate({ files: remaining });
  };
  const updateFile = (fileId, patch) => onUpdate({ files: project.files.map((file) => file.id === fileId ? { ...file, ...patch } : file) });
  const integrityCheckable = (file) => Boolean(file.path || file.type === 'folder') && (file.storageMode !== 'link' || linkedOwnerIsThisComputer(file));
  const autoIntegrityCheckable = (file) => file.latest && integrityCheckable(file);
  const visibleIntegrityStatus = (file) => (file.latest && ['changed', 'missing'].includes(file.integrityStatus) ? file.integrityStatus : '');
  const comparisonHash = (item) => item.baselineHash || item.contentHash || '';
  const checkAttachmentIntegrity = async (file) => {
    if (!integrityCheckable(file)) return;
    try {
      if (file.type === 'folder') {
        const checkedChildren = await Promise.all((file.folderFiles || []).map(async (child) => {
          try {
            const currentHash = await fileHash(child.path, file.storageMode === 'link' && isHostSyncClient());
            return {
              ...child,
              contentHash: child.contentHash || currentHash,
              integrityStatus: comparisonHash(child) && currentHash !== comparisonHash(child) ? 'changed' : 'ok',
              integrityCheckedAt: new Date().toISOString(),
            };
          } catch {
            return { ...child, integrityStatus: 'missing', integrityCheckedAt: new Date().toISOString() };
          }
        }));
        const statuses = checkedChildren.map((child) => child.integrityStatus);
        updateFile(file.id, {
          folderFiles: checkedChildren,
          integrityStatus: statuses.includes('missing') ? 'missing' : statuses.includes('changed') ? 'changed' : 'ok',
          integrityCheckedAt: new Date().toISOString(),
        });
        return;
      }

      const currentHash = await fileHash(file.path, file.storageMode === 'link' && isHostSyncClient());
      updateFile(file.id, {
        contentHash: file.contentHash || currentHash,
        integrityStatus: comparisonHash(file) && currentHash !== comparisonHash(file) ? 'changed' : 'ok',
        integrityCheckedAt: new Date().toISOString(),
      });
    } catch {
      updateFile(file.id, { integrityStatus: 'missing', integrityCheckedAt: new Date().toISOString() });
    }
  };

  const acceptCurrentFileVersion = async (file) => {
    if (!integrityCheckable(file)) return;
    try {
      if (file.storageMode === 'link') {
        const snapshot = await saveLinkedRevisionSnapshot(file);
        await applyFileUpdate(project.files.map((item) => item.id === file.id ? snapshot.latest : item).concat(snapshot.revision));
        if (snapshot.cleanupPaths.length) await deleteManagedFiles(snapshot.cleanupPaths);
        return;
      }
      if (file.type === 'folder') {
        const checkedChildren = await Promise.all((file.folderFiles || []).map(async (child) => {
          const currentHash = await fileHash(child.path, file.storageMode === 'link' && isHostSyncClient());
          return {
            ...child,
            contentHash: currentHash,
            baselineHash: currentHash,
            integrityStatus: 'ok',
            integrityCheckedAt: new Date().toISOString(),
          };
        }));
        updateFile(file.id, {
          folderFiles: checkedChildren,
          integrityStatus: 'ok',
          integrityCheckedAt: new Date().toISOString(),
        });
        return;
      }
      const currentHash = await fileHash(file.path, file.storageMode === 'link' && isHostSyncClient());
      updateFile(file.id, {
        contentHash: currentHash,
        baselineHash: currentHash,
        integrityStatus: 'ok',
        integrityCheckedAt: new Date().toISOString(),
      });
    } catch {
      updateFile(file.id, { integrityStatus: 'missing', integrityCheckedAt: new Date().toISOString() });
    }
  };

  const saveLinkedRevisionSnapshot = async (file, now = new Date()) => {
    const nextRevisionCheckAt = effectiveRevisionSettings.delayEnabled
      ? new Date(now.getTime() + effectiveRevisionSettings.delayMinutes * 60000).toISOString()
      : '';
    if (file.type === 'folder') {
      const liveFiles = await listLinkedFolderFiles(file.sourcePath || '');
      const matchingFiles = await Promise.all(liveFiles.map(async (child) => ({
        id: makeId('folder-file'),
        name: child.relativePath || child.name,
        relativePath: child.relativePath || child.name,
        path: child.path,
        clientLocal: file.storageMode === 'link' && isHostSyncClient(),
        size: child.size || 0,
        contentHash: child.path ? await fileHash(child.path, isHostSyncClient()).catch(() => '') : '',
      })));
      const snapshotFiles = await cloneLinkedFolderSnapshot(project.id, file.trackerId, trackedItemKey(file), file.name, matchingFiles);
      return {
        cleanupPaths: [...new Set((file.folderFiles || []).map((child) => child.baselinePath).filter(Boolean))],
        latest: {
          ...file,
          folderFiles: snapshotFiles,
          size: matchingFiles.reduce((total, child) => total + (child.size || 0), 0),
          integrityStatus: 'ok',
          integrityCheckedAt: now.toISOString(),
          nextRevisionCheckAt,
        },
        revision: {
          ...file,
          id: makeId('file'),
          latest: false,
          storageMode: 'copy',
          sourcePath: '',
          path: '',
          folderFiles: snapshotFiles.map((child) => ({
            ...child,
            path: child.baselinePath,
            contentHash: child.baselineHash || child.contentHash,
          })),
          createdAt: now.toISOString(),
          notes: withLatestVersionNote(file.notes, now),
        },
      };
    }

    const bytes = await readStoredFile(file.path, file.storageMode === 'link' && isHostSyncClient());
    const stored = await saveBytesFile(file.name, fileLibrary(file), bytes);
    const baseline = await saveBytesFile(file.name, `${fileLibrary(file)}/linked-baseline`, bytes);
    const currentHash = await fileHash(baseline.path).catch(() => file.contentHash || '');
    return {
      cleanupPaths: file.baselinePath ? [file.baselinePath] : [],
      latest: {
        ...file,
        contentHash: currentHash,
        baselinePath: baseline.path,
        baselineHash: currentHash,
        baselineSize: baseline.size || 0,
        integrityStatus: 'ok',
        integrityCheckedAt: now.toISOString(),
        nextRevisionCheckAt,
      },
      revision: {
        ...file,
        id: makeId('file'),
        latest: false,
        storageMode: 'copy',
        sourcePath: '',
        path: stored.path,
        size: stored.size,
        contentHash: currentHash,
        baselinePath: '',
        baselineHash: '',
        baselineSize: 0,
        createdAt: now.toISOString(),
        notes: withLatestVersionNote(file.notes, now),
      },
    };
  };

  const checkAllAttachmentIntegrity = async () => {
    const currentFiles = projectFilesRef.current;
    if (document.hidden || autoIntegrityBusyRef.current || !currentFiles.some(autoIntegrityCheckable)) return;
    autoIntegrityBusyRef.current = true;
    try {
      let nextFiles = [...currentFiles];
      const appended = [];
      const cleanupPaths = [];
      for (const file of currentFiles) {
        if (!autoIntegrityCheckable(file)) continue;
        if (file.nextRevisionCheckAt && Date.parse(file.nextRevisionCheckAt) > Date.now()) continue;
        try {
          if (file.type === 'folder') {
            const checkedChildren = await Promise.all((file.folderFiles || []).map(async (child) => {
              try {
                const currentHash = await fileHash(child.path, file.storageMode === 'link' && isHostSyncClient());
                return {
                  ...child,
                  contentHash: child.contentHash || currentHash,
                  integrityStatus: comparisonHash(child) && currentHash !== comparisonHash(child) ? 'changed' : 'ok',
                  integrityCheckedAt: new Date().toISOString(),
                };
              } catch {
                return { ...child, integrityStatus: 'missing', integrityCheckedAt: new Date().toISOString() };
              }
            }));
            const statuses = checkedChildren.map((child) => child.integrityStatus);
            const changed = statuses.includes('changed');
            if (file.storageMode === 'link' && changed) {
              const snapshot = await saveLinkedRevisionSnapshot({ ...file, folderFiles: checkedChildren });
              nextFiles = nextFiles.map((item) => item.id === file.id ? snapshot.latest : item);
              if (effectiveRevisionSettings.trackLinkedFiles) appended.push(snapshot.revision);
              cleanupPaths.push(...snapshot.cleanupPaths);
            } else {
              nextFiles = nextFiles.map((item) => item.id === file.id ? {
                ...file,
                folderFiles: checkedChildren,
                integrityStatus: statuses.includes('missing') ? 'missing' : changed ? 'changed' : 'ok',
                integrityCheckedAt: new Date().toISOString(),
              } : item);
            }
            continue;
          }
          const currentHash = await fileHash(file.path, file.storageMode === 'link' && isHostSyncClient());
          const changed = Boolean(comparisonHash(file) && currentHash !== comparisonHash(file));
          if (file.storageMode === 'link' && changed) {
            const snapshot = await saveLinkedRevisionSnapshot({ ...file, contentHash: file.contentHash || currentHash });
            nextFiles = nextFiles.map((item) => item.id === file.id ? snapshot.latest : item);
            if (effectiveRevisionSettings.trackLinkedFiles) appended.push(snapshot.revision);
            cleanupPaths.push(...snapshot.cleanupPaths);
          } else {
            nextFiles = nextFiles.map((item) => item.id === file.id ? {
              ...file,
              contentHash: file.contentHash || currentHash,
              integrityStatus: changed ? 'changed' : 'ok',
              integrityCheckedAt: new Date().toISOString(),
            } : item);
          }
        } catch {
          nextFiles = nextFiles.map((item) => item.id === file.id ? { ...file, integrityStatus: 'missing', integrityCheckedAt: new Date().toISOString() } : item);
        }
      }
      if (appended.length) await applyFileUpdate(nextFiles.concat(appended));
      else onUpdate({ files: nextFiles });
      if (cleanupPaths.length) await deleteManagedFiles([...new Set(cleanupPaths)]);
    } finally {
      autoIntegrityBusyRef.current = false;
    }
  };

  useEffect(() => {
    checkAllAttachmentIntegrity();
    const timer = window.setInterval(checkAllAttachmentIntegrity, 5 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, [project.id]);
  const downloadProjectFile = async (file) => {
    try {
      setFileError('');
      setFileNotice('');
      await downloadStoredProjectFile(file);
      setFileNotice(`${file.type === 'folder' ? 'Folder' : 'File'} downloaded: ${file.name}`);
    } catch (error) {
      setFileError(String(error));
    }
  };
  const fileLibrary = (file) => `project-files/${project.id}/${file.trackerId}`;
  const beginEdit = async (file) => {
    if (file.storageMode === 'link' && !linkedOwnerIsThisComputer(file)) {
      await downloadProjectFile(file);
      return;
    }
    if (file.type === 'folder') {
      setSelectedFileId(file.id);
      return;
    }
    if (!file.path) return;
    setFileBusy(true);
    setFileError('');
    let checkoutPath = '';
    try {
      if (file.storageMode !== 'link') {
        const checkout = await fileCheckout(file.path, 'acquire');
        if (!checkout.acquired) {
          throw new Error(checkout.message || `This file is checked out by ${checkout.lease?.deviceName || 'another computer'}.`);
        }
        checkoutPath = file.path;
        if (checkout.offline) setFileNotice(checkout.message);
      }
      const editable = file.storageMode === 'link'
        ? { name: file.name, path: file.path, size: file.size || 0, clientLocal: isHostSyncClient() }
        : await prepareEditableFile(file.path, file.name, `${fileLibrary(file)}/working/${file.id}`);
      const baseHash = editable.baseHash || await fileHash(editable.path, editable.clientLocal === true);
      if (editable.pending) {
        setFileNotice(`${file.name} has unsynchronized edits in this computer's working copy.`);
      }

      setEditSessions((current) => ({
        ...current,
        [file.id]: {
          path: editable.path,
          baseHash,
          name: file.name,
          trackerId: file.trackerId,
          trackedItemId: trackedItemKey(file),
          sourcePath: file.storageMode === 'link' ? file.path : '',
          clientLocal: editable.clientLocal === true,
          checkoutPath,
        },
      }));
      await openStoredFile(editable.path, editable.clientLocal === true);
    } catch (error) {
      if (checkoutPath) fileCheckout(checkoutPath, 'release').catch(() => {});
      setFileError(String(error));
    } finally {
      setFileBusy(false);
    }
  };

  const checkFileChanges = async (file, providedSession = editSessions[file.id], options = {}) => {
    if (!providedSession?.path) return false;
    try {
      if (file.nextRevisionCheckAt && Date.parse(file.nextRevisionCheckAt) > Date.now()) return false;
      const currentHash = await fileHash(providedSession.path, providedSession.clientLocal === true);
      if (currentHash === providedSession.baseHash) {
        if (!options.quiet) setFileError(`No saved changes found for ${file.name}.`);
        return false;
      }

      if (file.storageMode === 'link') {
        const now = new Date();
        const snapshot = await saveLinkedRevisionSnapshot(file, now);
        await applyFileUpdate(project.files.map((item) => item.id === file.id ? snapshot.latest : item).concat(snapshot.revision));
        if (snapshot.cleanupPaths.length) await deleteManagedFiles(snapshot.cleanupPaths);
        setEditSessions((current) => ({
          ...current,
          [file.id]: {
            ...providedSession,
            baseHash: currentHash,
          },
        }));
        if (!options.quiet) setFileError(`Updated linked file status for ${file.name}.`);
        return true;
      }

      const bytes = await readStoredFile(providedSession.path, providedSession.clientLocal === true);
      const now = new Date().toISOString();
      if (providedSession.versionFileId && providedSession.versionPath) {
        const stored = await overwriteBytesFile(providedSession.versionPath, bytes, file.name);
        const sessionItemKey = providedSession.trackedItemId || trackedItemKey(file);
        onUpdate({
          files: project.files.map((item) =>
            item.id === providedSession.versionFileId
              ? {
                ...item,
                path: stored.path,
                size: stored.size,
                contentHash: currentHash,
                latest: true,
                notes: withLatestVersionNote(item.notes || file.notes, new Date(now)),
                createdAt: now,
              }
              : trackedItemKey(item) === sessionItemKey
                ? { ...item, latest: false }
                : item,
          ),
        });
        setEditSessions((current) => ({
          ...current,
          [file.id]: {
            ...providedSession,
            baseHash: currentHash,
            versionPath: stored.path,
          },
        }));
        if (!options.quiet) setFileError(`Updated ${file.name} in the current edit session.`);
        return true;
      }

      const stored = await saveBytesFile(file.name, fileLibrary(file), bytes);
      let nextCheckoutPath = providedSession.checkoutPath || '';
      if (providedSession.checkoutPath && providedSession.checkoutPath !== stored.path) {
        await fileCheckout(providedSession.checkoutPath, 'release').catch(() => {});
        const checkout = await fileCheckout(stored.path, 'acquire');
        nextCheckoutPath = checkout.acquired ? stored.path : '';
      }
      const newFileId = makeId('file');
      const newFile = {
        ...file,
        id: newFileId,
        trackedItemId: trackedItemKey(file),
        path: stored.path,
        sourcePath: providedSession.sourcePath || file.sourcePath || '',
        storageMode: 'copy',
        size: stored.size,
        contentHash: currentHash,
        latest: true,
        notes: withLatestVersionNote(file.notes, new Date(now)),
        createdAt: now,
      };
      const itemKey = trackedItemKey(file);
      const resetFiles = project.files.map((item) => trackedItemKey(item) === itemKey ? { ...item, latest: false } : item);
      await applyFileUpdate([
        ...resetFiles,
        newFile,
      ], { selectFileId: newFileId });
      setEditSessions((current) => {
        const next = { ...current };
        delete next[file.id];
        next[newFileId] = {
          ...providedSession,
          baseHash: currentHash,
          name: file.name,
          trackerId: file.trackerId,
          trackedItemId: itemKey,
          versionFileId: newFileId,
          versionPath: stored.path,
          checkoutPath: nextCheckoutPath,
        };
        return next;
      });
      if (!options.quiet) setFileError(`Saved ${file.name} as a new latest version.`);
      return true;
    } catch (error) {
      if (!options.quiet) setFileError(String(error));
      return false;
    }
  };

  useEffect(() => {
    const onFocus = () => {
      Object.entries(editSessions).forEach(([fileId, session]) => {
        const file = project.files.find((item) => item.id === fileId);
        if (file) checkFileChanges(file, session, { quiet: true });
      });
    };

    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [editSessions, project.files]);

  const sortFiles = (files) => [...files].sort((a, b) => {
    if (a.latest !== b.latest) return a.latest ? -1 : 1;
    const dateA = Date.parse(a.createdAt || '') || 0;
    const dateB = Date.parse(b.createdAt || '') || 0;
    return dateB - dateA || a.name.localeCompare(b.name);
  });
  const grouped = template.fileTrackers.map((tracker) => ({
    tracker,
    files: sortFiles(project.files.filter((file) => file.trackerId === tracker.id)),
  })).filter((group) => group.files.length);
  const latestFiles = sortFiles(project.files.filter((file) => file.latest));
  const allFiles = grouped.flatMap((group) => group.files);
  const viewerFiles = viewerScope === 'latest' ? latestFiles : allFiles;
  const selectedFile = viewerFiles.find((file) => file.id === selectedFileId) || viewerFiles[0] || null;
  const previewSelectedFile = selectedFile && selectedFile.storageMode === 'link' && !linkedOwnerIsThisComputer(selectedFile)
    ? { ...selectedFile, path: fileDownloadPath(selectedFile), sourcePath: '' }
    : selectedFile;
  const selectedFileTracker = selectedFile ? template.fileTrackers.find((tracker) => tracker.id === selectedFile.trackerId) : null;
  const selectedExtension = fileExtension(selectedFile?.name || '');
  const fullViewerExtensions = new Set(['.pdf', '.stl', '.obj', '.dxf', ...TEXT_EXTENSIONS]);
  const viewerMode = selectedFile && (selectedFile.type === 'folder' || fullViewerExtensions.has(selectedExtension)) ? 'full' : 'compact';
  const fileBusyLabel = fileBusy ? 'Working on file operation...' : '';
  const stagedAttachmentName = stagedAttachment?.type === 'upload-file'
    ? stagedAttachment.file?.name
    : stagedAttachment?.type === 'upload-folder'
      ? stagedAttachment.files?.[0]?.webkitRelativePath?.split('/')[0] || stagedAttachment.files?.[0]?.name
      : stagedAttachment?.path?.split(/[\\/]/).filter(Boolean).pop();

  useEffect(() => {
    if (!selectedFile) {
      setSelectedFileId('');
      return;
    }
    if (!selectedFileId || !viewerFiles.some((file) => file.id === selectedFileId)) setSelectedFileId(selectedFile.id);
  }, [project.files, selectedFile, selectedFileId, viewerFiles]);

  return (
    <div className="files-workspace">
      <div className="file-list-pane">
        <section className="panel upload-card">
          <div className="upload-type-row">
            <select value={fileTrackerId} onChange={(event) => { setFileTrackerId(event.target.value); setReplaceTargetFileId(''); }}>
              {template.fileTrackers.map((tracker) => (
                <option key={tracker.id} value={tracker.id}>
                  {tracker.name}{tracker.extensions ? ` (${tracker.extensions})` : ''}
                </option>
              ))}
            </select>
            <input value={fileUploadNotes} onChange={(event) => setFileUploadNotes(event.target.value)} placeholder="Upload notes" />
          </div>
          {replaceTargetFile && (
            <div className="replace-file-notice">
              <span>Changing: {replaceTargetFile.name}</span>
              <button className="ghost" onClick={() => setReplaceTargetFileId('')}>Cancel Change</button>
            </div>
          )}
          <div className="upload-action-row">
            <div className="upload-buttons">
              <label className={`file-picker compact-picker upload-method ${stagedAttachment?.type === 'upload-file' ? 'selected' : ''}`}>
                <input
                  type="file"
                  accept={acceptFromExtensions(template.fileTrackers.find((tracker) => tracker.id === fileTrackerId)?.extensions || '')}
                  onChange={(event) => {
                    const pickedFile = event.target.files?.[0];
                    if (pickedFile) setStagedAttachment({ type: 'upload-file', file: pickedFile });
                    event.target.value = '';
                  }}
                />
                Upload File
              </label>
              <label className={`file-picker compact-picker upload-method ${stagedAttachment?.type === 'upload-folder' ? 'selected' : ''}`}>
                <input
                  type="file"
                  multiple
                  webkitdirectory=""
                  directory=""
                  onChange={(event) => {
                    const files = Array.from(event.target.files || []);
                    if (files.length) setStagedAttachment({ type: 'upload-folder', files });
                    event.target.value = '';
                  }}
                />
                Upload Folder
              </label>
              <button className={`upload-method ${stagedAttachment?.type === 'link-file' ? 'selected' : ''}`} onClick={selectLinkedProjectFile} disabled={fileBusy}>Link File</button>
              <button className={`upload-method ${stagedAttachment?.type === 'link-folder' ? 'selected' : ''}`} onClick={selectLinkedProjectFolder} disabled={fileBusy}>Link Folder</button>
            </div>
            <button className={stagedAttachment ? '' : 'secondary'} onClick={loadStagedAttachment} disabled={fileBusy || !stagedAttachment}>
              {fileBusy ? 'Loading...' : stagedAttachment?.type?.includes('folder') ? 'Load Folder' : 'Load File'}
            </button>
          </div>
          {hostSyncClient && <p className="settings-note">Linked files stay live only on the computer that linked them. Other computers receive downloadable snapshots.</p>}
          {stagedAttachment && (
            <div className="staged-attachment">
              <span title={stagedAttachmentName}>{stagedAttachmentName || 'Selected file'}</span>
              <button className="ghost" onClick={() => setStagedAttachment(null)}>Clear</button>
            </div>
          )}
          <BusyNotice label={fileBusyLabel} />
          {fileError && <p className="error-text">{fileError}</p>}
          {fileNotice && <p className="success-text">{fileNotice}</p>}
        </section>

        {grouped.length === 0 ? <section className="panel empty-panel">No files attached yet.</section> : grouped.map(({ tracker, files }) => {
          const expanded = !!expandedFileGroups[tracker.id];
          const latestInGroup = files.filter((file) => file.latest);
          const visibleFiles = expanded ? files : (latestInGroup.length ? latestInGroup : files.slice(0, 1));
          const olderCount = Math.max(0, files.length - visibleFiles.length);
          const hasHiddenFiles = files.length > (latestInGroup.length ? latestInGroup.length : 1);
          const latestIsLinked = (latestInGroup.length ? latestInGroup : files.slice(0, 1)).some((file) => file.storageMode === 'link');
          return (
          <section key={tracker.id} className="panel file-group">
            <div className="file-group-header">
              <div className="file-group-title-row">
                <h3>{tracker.name}</h3>
                {latestIsLinked && <span className="linked-status">Linked</span>}
              </div>
              <div className="file-group-actions">
                {hasHiddenFiles && (
                  <button
                    className="ghost"
                    onClick={() => setExpandedFileGroups((current) => ({ ...current, [tracker.id]: !current[tracker.id] }))}
                  >
                    {expanded ? 'Collapse' : 'Show all'}
                  </button>
                )}
              </div>
            </div>
            <div className="file-table">
              {visibleFiles.map((file) => (
                <div key={file.id} className="file-row">
                  <div className="file-row-left">
                    {(fileDownloadPath(file) || file.type === 'folder') && (
                      isRemoteBuildBookClient() || (file.storageMode === 'link' && !linkedOwnerIsThisComputer(file))
                        ? <button className="file-link-button" onClick={() => downloadProjectFile(file)} disabled={fileBusy}>Download</button>
                        : <button className="file-link-button" onClick={() => { setSelectedFileId(file.id); beginEdit(file); }} disabled={fileBusy}>Open</button>
                    )}
                    {!isRemoteBuildBookClient() && !(file.storageMode === 'link' && !linkedOwnerIsThisComputer(file)) && (fileDownloadPath(file) || file.type === 'folder') && <button className="file-download-button" onClick={() => downloadProjectFile(file)}>Download</button>}
                    <strong>{file.type === 'folder' ? `${file.name}, ${(file.folderFiles || []).length} files` : file.name}</strong>
                    {linkedOwnerLabel(file) && <span className="linked-owner-label">{linkedOwnerLabel(file)}</span>}
                    <div className="file-note-field">
                      <span>Note:</span>
                      <p>{file.notes || ''}</p>
                    </div>
                  </div>
                  <div className="file-row-right">
                    {visibleIntegrityStatus(file) && <span className={`integrity-pill ${file.integrityStatus}`}>{integrityLabel(file.integrityStatus)}</span>}
                    <span className="file-date">{file.createdAt ? new Date(file.createdAt).toLocaleDateString() : ''}</span>
                    {file.latest && <button className="ghost" onClick={() => beginReplaceFile(file)}>Change</button>}
                    <button className={file.latest ? 'latest-pill' : 'mark-latest-button'} onClick={() => { toggleLatest(file.id); setSelectedFileId(file.id); }}>{file.latest ? 'Latest' : 'Mark Latest'}</button>
                    <button className="file-delete-button" onClick={() => removeFile(file.id)} aria-label={`Delete ${file.name}`}>x</button>
                  </div>
                  {(file.path || file.type === 'folder' || editSessions[file.id] || tracker.programPath) && (
                    <div className="file-extra-actions">
                      {file.latest && file.integrityStatus === 'changed' && <button className="ghost" onClick={() => acceptCurrentFileVersion(file)}>Update</button>}
                      {file.path && tracker.programPath && linkedOwnerIsThisComputer(file) && <button className="ghost" onClick={() => openWithProgram(tracker.programPath, file.path)}>Launch</button>}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </section>
          );
        })}
      </div>
      <section className={`panel file-viewer-card ${viewerMode === 'compact' ? 'compact-viewer' : 'full-viewer'}`}>
        <div className="section-title">
          <h2>File Viewer</h2>
          <div className="viewer-scope-toggle">
            <button className={viewerScope === 'latest' ? 'active' : ''} onClick={() => setViewerScope('latest')}>Latest Files</button>
            <button className={viewerScope === 'all' ? 'active' : ''} onClick={() => setViewerScope('all')}>All Files</button>
          </div>
          {selectedFile?.path && selectedFileTracker?.programPath && linkedOwnerIsThisComputer(selectedFile) && <button className="ghost" onClick={() => openWithProgram(selectedFileTracker.programPath, selectedFile.path)}>Launch</button>}
        </div>
        {selectedFile ? (
          <>
            <select value={selectedFile.id} onChange={(event) => setSelectedFileId(event.target.value)}>
              {viewerFiles.map((file) => (
                <option key={file.id} value={file.id}>
                  {fileTrackerLabel(template.fileTrackers, file.trackerId)} - {file.name}
                </option>
              ))}
            </select>
            <div className="file-viewer-meta">
              <strong>{fileTrackerLabel(template.fileTrackers, selectedFile.trackerId)}</strong>
              <span>{selectedFile.name}</span>
            </div>
            <FilePreview file={previewSelectedFile} />
          </>
        ) : <p>No files available to preview yet.</p>}
      </section>
    </div>
  );
}

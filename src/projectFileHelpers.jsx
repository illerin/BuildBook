import React, { useEffect, useState } from 'react';
import {
  assetUrl,
  currentSyncConfig,
  downloadBytes,
  isHostSyncClient,
  readStoredFile,
  saveBytesFile,
} from './desktop';
import { fileHash } from './fileHash';
import { imageMimeType, safeName } from './files';
import { cssColor } from './theme';
import { createZip } from './zip';

export const TEXT_EXTENSIONS = ['.txt', '.md', '.json', '.ino', '.cpp', '.c', '.h', '.hpp', '.py', '.js', '.ts', '.tsx', '.jsx', '.html', '.css'];
const SHELL_THUMBNAIL_EXTENSIONS = ['.sldprt', '.sldasm', '.slddrw', '.dwg', '.step', '.stp'];
const EXTERNAL_VIEWER_MESSAGES = {
  '.dwg': 'DWG preview is not available inline. Open this file in a CAD app.',
  '.step': 'STEP preview is not available inline yet. Open this file in your 3D/CAD app.',
  '.stp': 'STEP preview is not available inline yet. Open this file in your 3D/CAD app.',
  '.xls': 'Excel preview is not available inline yet. Open this spreadsheet in Excel or export it as CSV for preview.',
};

export function linkOwnerInfo() {
  const config = currentSyncConfig();
  return {
    deviceId: config.deviceId || 'local',
    deviceName: config.deviceName || (config.mode === 'host' ? 'Host computer' : 'This computer'),
  };
}

export function linkedOwnerIsThisComputer(file) {
  if (file?.storageMode !== 'link') return true;
  if (!file.linkedOwnerDeviceId) return !isHostSyncClient();
  return file.linkedOwnerDeviceId === linkOwnerInfo().deviceId;
}

export function linkedOwnerLabel(file) {
  if (file?.storageMode !== 'link') return '';
  const owner = linkedOwnerIsThisComputer(file) ? linkOwnerInfo().deviceName : file.linkedOwnerDeviceName;
  return `Linked on ${owner || 'another computer'}`;
}

export function fileDownloadPath(file) {
  if (!file) return '';
  if (file.storageMode === 'link' && !linkedOwnerIsThisComputer(file)) return file.baselinePath || file.path || '';
  return file.path || file.baselinePath || '';
}

export async function cloneLinkedFolderSnapshot(projectId, trackerId, trackedItemId, folderName, files) {
  const snapshotFiles = await Promise.all((files || []).map(async (child) => {
    const relativePath = child.relativePath || child.name || 'file';
    const library = `project-files/${projectId}/${trackerId}/linked-baseline/${trackedItemId}/${folderName}/${relativePath.split('/').slice(0, -1).join('/')}`;
    const bytes = await readStoredFile(child.path, child.clientLocal === true);
    const stored = await saveBytesFile(relativePath.split('/').pop() || child.name || 'file', library, bytes);
    const hash = await fileHash(stored.path).catch(() => '');
    return {
      ...child,
      baselinePath: stored.path,
      baselineHash: hash,
      baselineSize: stored.size,
      contentHash: child.contentHash || hash,
    };
  }));
  return snapshotFiles;
}

export function integrityLabel(status) {
  if (status === 'changed') return 'Outdated';
  if (status === 'missing') return 'Missing';
  if (status === 'ok') return 'OK';
  return '';
}

export async function downloadStoredProjectFile(file) {
  if (!file || (!fileDownloadPath(file) && file.type !== 'folder')) return;
  if (file.type === 'folder') {
    const entries = await Promise.all((file.folderFiles || []).map(async (child) => ({
      name: child.relativePath || child.name,
      data: await readStoredFile(file.storageMode === 'link' && !linkedOwnerIsThisComputer(file) ? child.baselinePath || child.path : child.path),
    })));
    downloadBytes(`${safeName(file.name)}.zip`, createZip(entries), 'application/zip');
    return;
  }
  const bytes = await readStoredFile(fileDownloadPath(file), file.storageMode === 'link' && linkedOwnerIsThisComputer(file));
  downloadBytes(file.name, bytes, 'application/octet-stream');
}

const PROJECT_THUMBNAIL_PREFIX = 'buildbook-project-thumb:';

async function createImageThumbnailDataUrl(path, width = 480, height = 270) {
  const bytes = await readStoredFile(path);
  const blob = new Blob([bytes], { type: imageMimeType(path) });
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  context.fillStyle = cssColor('--surface-raised', '#30373f');
  context.fillRect(0, 0, width, height);
  const scale = Math.max(width / bitmap.width, height / bitmap.height);
  const drawWidth = bitmap.width * scale;
  const drawHeight = bitmap.height * scale;
  context.drawImage(bitmap, (width - drawWidth) / 2, (height - drawHeight) / 2, drawWidth, drawHeight);
  bitmap.close?.();
  return canvas.toDataURL('image/jpeg', 0.74);
}

export function ProjectThumbnail({ path, alt = '' }) {
  const cacheKey = path ? `${PROJECT_THUMBNAIL_PREFIX}${path}` : '';
  const [src, setSrc] = useState(() => {
    if (!cacheKey) return '';
    try {
      return localStorage.getItem(cacheKey) || '';
    } catch {
      return '';
    }
  });

  useEffect(() => {
    if (!path) {
      setSrc('');
      return undefined;
    }

    let active = true;
    const cached = (() => {
      try {
        return localStorage.getItem(cacheKey) || '';
      } catch {
        return '';
      }
    })();
    if (cached) {
      setSrc(cached);
      return undefined;
    }

    createImageThumbnailDataUrl(path)
      .then((dataUrl) => {
        if (!active) return;
        try {
          localStorage.setItem(cacheKey, dataUrl);
        } catch {
          // Ignore storage quota; the generated thumbnail still works this session.
        }
        setSrc(dataUrl);
      })
      .catch(() => {
        if (active) setSrc(isHostSyncClient() ? '' : assetUrl(path));
      });

    return () => {
      active = false;
    };
  }, [path, cacheKey]);

  if (!src) return null;
  return <img src={src} alt={alt} draggable={false} />;
}

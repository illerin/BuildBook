import React, { useEffect, useRef, useState } from 'react';
import NoteImageMarkupModal from './NoteImageMarkupModal';
import { assetUrl, openExternalUrl, readStoredFile } from './desktop';
import { fileLooksImage, firstDroppedFile } from './dropHelpers';
import { imageMimeType } from './files';
import {
  escapeHtml,
  hydrateRichTextForEditor,
  normalizeRichText,
  richTextStorageHtml,
  sanitizePastedRichText,
} from './richText';

export function RichTextEditor({ value, onChange, onUploadImage, placeholder = 'Write notes...' }) {
  const editorRef = useRef(null);
  const selectionRef = useRef(null);
  const fileInputRef = useRef(null);
  const objectUrlsRef = useRef([]);
  const [selectedImage, setSelectedImage] = useState(null);
  const [imageWidth, setImageWidth] = useState(100);
  const [markupSource, setMarkupSource] = useState('');
  const [textColor, setTextColor] = useState('#f3f6fb');
  const [highlightColor, setHighlightColor] = useState('#24558a');

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const normalized = normalizeRichText(value);
    if (richTextStorageHtml(editor.innerHTML) === normalized) return undefined;
    let active = true;
    hydrateRichTextForEditor(normalized)
      .then(({ html, objectUrls }) => {
        if (!active) {
          objectUrls.forEach((url) => URL.revokeObjectURL(url));
          return;
        }
        objectUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
        objectUrlsRef.current = objectUrls;
        editor.innerHTML = html;
      })
      .catch(() => {
        if (active) editor.innerHTML = normalized;
      });
    return () => {
      active = false;
    };
  }, [value]);

  useEffect(() => () => {
    objectUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
    objectUrlsRef.current = [];
  }, []);

  const rememberSelection = () => {
    const selection = window.getSelection();
    if (!selection?.rangeCount) return;
    selectionRef.current = selection.getRangeAt(0).cloneRange();
  };

  const restoreSelection = () => {
    const selection = window.getSelection();
    if (!selection) return;
    const range = selectionRef.current;
    if (range) {
      selection.removeAllRanges();
      selection.addRange(range);
    }
  };

  // Typing reports changes after a short pause instead of on every key: each
  // report saves the whole workspace, which is felt as stutter when it happens
  // per keystroke. The pending text is kept with the onChange it belongs to, so
  // it reaches the right note even if the editor is switched to another one.
  const pendingEmitRef = useRef(null);
  const emitTimerRef = useRef(0);

  const flushPendingChange = () => {
    window.clearTimeout(emitTimerRef.current);
    emitTimerRef.current = 0;
    const pending = pendingEmitRef.current;
    pendingEmitRef.current = null;
    if (pending) pending.onChange(richTextStorageHtml(pending.html));
  };

  const emitChange = () => {
    pendingEmitRef.current = { html: editorRef.current?.innerHTML || '', onChange };
    flushPendingChange();
  };

  const emitChangeSoon = () => {
    pendingEmitRef.current = { html: editorRef.current?.innerHTML || '', onChange };
    window.clearTimeout(emitTimerRef.current);
    emitTimerRef.current = window.setTimeout(flushPendingChange, 400);
  };

  // Nothing typed is lost when the editor goes away or the page is hidden.
  useEffect(() => {
    const flushWhenHidden = () => {
      if (document.visibilityState === 'hidden') flushPendingChange();
    };
    document.addEventListener('visibilitychange', flushWhenHidden);
    window.addEventListener('pagehide', flushPendingChange);
    return () => {
      document.removeEventListener('visibilitychange', flushWhenHidden);
      window.removeEventListener('pagehide', flushPendingChange);
      flushPendingChange();
    };
  }, []);

  const focusEmptyEditor = () => {
    const editor = editorRef.current;
    if (!editor || editor.textContent.trim() || editor.querySelector('img')) return;
    editor.innerHTML = '<p><br></p>';
    const paragraph = editor.querySelector('p') || editor;
    const selection = window.getSelection();
    const range = document.createRange();
    range.setStart(paragraph, 0);
    range.collapse(true);
    selection?.removeAllRanges();
    selection?.addRange(range);
    rememberSelection();
  };

  const selectImage = (image) => {
    editorRef.current?.querySelectorAll('img.rich-image-selected').forEach((item) => item.classList.remove('rich-image-selected'));
    image.classList.add('rich-image-selected');
    setSelectedImage(image);
    setImageWidth(Math.round(Number.parseFloat(image.style.width) || 100));
  };

  const updateImageWidth = (width) => {
    if (!selectedImage) return;
    selectedImage.style.width = `${width}%`;
    selectedImage.style.maxWidth = '100%';
    selectedImage.style.height = 'auto';
    setImageWidth(width);
    emitChange();
  };

  const exec = (command, commandValue = null) => {
    editorRef.current?.focus();
    restoreSelection();
    document.execCommand(command, false, commandValue);
    rememberSelection();
    emitChange();
  };

  const applyTextColor = (color) => {
    setTextColor(color);
    exec('foreColor', color);
  };

  const applyHighlightColor = (color) => {
    setHighlightColor(color);
    editorRef.current?.focus();
    restoreSelection();
    if (!document.execCommand('hiliteColor', false, color)) {
      document.execCommand('backColor', false, color);
    }
    rememberSelection();
    emitChange();
  };

  const createLink = () => {
    editorRef.current?.focus();
    restoreSelection();
    const rawUrl = window.prompt('Web link URL');
    if (!rawUrl) return;
    const url = /^(https?:|mailto:)/i.test(rawUrl.trim()) ? rawUrl.trim() : `https://${rawUrl.trim()}`;
    document.execCommand('createLink', false, url);
    const selection = window.getSelection();
    const anchor = selection?.anchorNode?.parentElement?.closest?.('a')
      || [...(editorRef.current?.querySelectorAll('a') || [])].find((item) => item.href === url || item.getAttribute('href') === url);
    if (anchor) {
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
    }
    rememberSelection();
    emitChange();
  };

  const insertSanitizedPaste = (html, plainText) => {
    const sanitized = sanitizePastedRichText(html, plainText);
    if (!sanitized) return false;
    editorRef.current?.focus();
    restoreSelection();
    document.execCommand('insertHTML', false, sanitized);
    rememberSelection();
    emitChange();
    return true;
  };

  const insertImage = async (source) => {
    if (!source) return;
    const stored = await onUploadImage(source);
    if (!stored?.path) return;
    let previewUrl = assetUrl(stored.path);
    try {
      const bytes = await readStoredFile(stored.path);
      if (bytes?.length) {
        previewUrl = URL.createObjectURL(new Blob([bytes], { type: imageMimeType(stored.path) }));
        objectUrlsRef.current.push(previewUrl);
      }
    } catch {
      // Keep stored-path preview URL if byte hydration fails.
    }
    editorRef.current?.focus();
    restoreSelection();
    const html = `<p><img src="${escapeHtml(previewUrl)}" alt="${escapeHtml(stored.name || 'Project note image')}" draggable="false" style="width:100%;max-width:100%;height:auto;border-radius:6px;" data-project-image-path="${escapeHtml(stored.path)}"></p><p><br></p>`;
    document.execCommand('insertHTML', false, html);
    rememberSelection();
    emitChange();
  };

  return (
    <div className="rich-editor">
      <div className="rich-toolbar">
        <button type="button" className="ghost" onMouseDown={(event) => event.preventDefault()} onClick={() => exec('bold')}>B</button>
        <button type="button" className="ghost" onMouseDown={(event) => event.preventDefault()} onClick={() => exec('italic')}>I</button>
        <button type="button" className="ghost" onMouseDown={(event) => event.preventDefault()} onClick={() => exec('underline')}>U</button>
        <button type="button" className="ghost" onMouseDown={(event) => event.preventDefault()} onClick={() => exec('insertUnorderedList')}>List</button>
        <button type="button" className="ghost" onMouseDown={(event) => event.preventDefault()} onClick={() => exec('formatBlock', '<h2>')}>H2</button>
        <button type="button" className="ghost" onMouseDown={(event) => event.preventDefault()} onClick={() => exec('formatBlock', '<p>')}>Text</button>
        <button type="button" className="ghost" onMouseDown={(event) => event.preventDefault()} onClick={createLink}>Link</button>
        <label className="rich-color-control" onMouseDown={rememberSelection}>
          Text color
          <input
            type="color"
            value={textColor}
            onChange={(event) => applyTextColor(event.target.value)}
            aria-label="Text color"
          />
        </label>
        <label className="rich-color-control" onMouseDown={rememberSelection}>
          Background
          <input
            type="color"
            value={highlightColor}
            onChange={(event) => applyHighlightColor(event.target.value)}
            aria-label="Text background color"
          />
        </label>
        <button type="button" className="ghost" onMouseDown={(event) => event.preventDefault()} onClick={() => fileInputRef.current?.click()}>Image</button>
        {selectedImage && (
          <div className="rich-image-tools">
            <span>Image size {imageWidth}%</span>
            <input type="range" min="5" max="100" step="5" value={imageWidth} onChange={(event) => updateImageWidth(Number(event.target.value))} />
            <button type="button" className="ghost" onMouseDown={(event) => event.preventDefault()} onClick={() => setMarkupSource(selectedImage.src)}>Markup</button>
          </div>
        )}
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          hidden
          onChange={async (event) => {
            await insertImage(event.target.files?.[0]);
            event.target.value = '';
          }}
        />
      </div>
      <div
        ref={editorRef}
        className="rich-area"
        contentEditable
        suppressContentEditableWarning
        data-placeholder={placeholder}
        onFocus={focusEmptyEditor}
        onInput={emitChangeSoon}
        onBlur={flushPendingChange}
        onDragOver={(event) => event.preventDefault()}
        onDragStart={(event) => {
          if (event.target?.tagName === 'IMG') event.preventDefault();
        }}
        onDrop={async (event) => {
          const file = firstDroppedFile(event, fileLooksImage);
          if (file) await insertImage(file);
          event.preventDefault();
        }}
        onPaste={async (event) => {
          const files = [...(event.clipboardData?.files || [])];
          const file = files.find(fileLooksImage);
          const html = event.clipboardData?.getData('text/html') || '';
          const htmlImage = html.match(/src=["'](data:image\/[^"']+)["']/i)?.[1];
          const plainText = event.clipboardData?.getData('text/plain') || '';
          if (!file && !htmlImage && !html && !plainText) return;
          event.preventDefault();
          if (file || htmlImage) {
            await insertImage(file || htmlImage);
            return;
          }
          insertSanitizedPaste(html, plainText);
        }}
        onClick={(event) => {
          if (event.target?.tagName === 'IMG') {
            selectImage(event.target);
            return;
          }
          if (event.target?.closest?.('a')) {
            event.preventDefault();
            openExternalUrl(event.target.closest('a').href);
          }
        }}
        onBlur={() => {
          rememberSelection();
          emitChange();
        }}
        onKeyUp={rememberSelection}
        onMouseUp={rememberSelection}
      />
      {markupSource && (
        <NoteImageMarkupModal
          source={markupSource}
          onCancel={() => setMarkupSource('')}
          onSave={async (dataUrl) => {
            if (selectedImage) {
              const stored = await onUploadImage(dataUrl);
              if (stored?.path) {
                let nextSrc = assetUrl(stored.path);
                try {
                  const bytes = await readStoredFile(stored.path);
                  if (bytes?.length) {
                    nextSrc = URL.createObjectURL(new Blob([bytes], { type: imageMimeType(stored.path) }));
                    objectUrlsRef.current.push(nextSrc);
                  }
                } catch {
                  // Keep stored-path preview URL if byte hydration fails.
                }
                selectedImage.src = nextSrc;
                selectedImage.setAttribute('data-project-image-path', stored.path);
              }
              emitChange();
            }
            setMarkupSource('');
          }}
        />
      )}
    </div>
  );
}

import React, { useState } from 'react';
import { flattenCategoryOptions, nestedCategoryLabel } from './categoryHelpers';
import { makeId } from './data';
import { saveRichTextImageSource } from './richText';
import { StoredImage } from './sharedUi';
import { RichTextEditor } from './RichTextEditor';

export function ProjectInstructionsTab({ project, parts, categories, onUpdate, onCreatePart }) {
  const [newPart, setNewPart] = useState({ name: '', quantity: 1, categoryId: 'cat-unassigned' });
  const [linkPart, setLinkPart] = useState({ partId: '', quantity: 1 });
  const photos = (project.photoFolders || []).flatMap((folder) => (folder.photos || []).map((photo) => ({ ...photo, folderName: folder.name })));
  const linkedParts = project.partIds.map((id) => parts.find((part) => part.id === id)).filter(Boolean);
  const availableParts = parts.filter((part) => !project.partIds.includes(part.id));
  const instructions = project.instructions || { intro: '', steps: [] };

  const updateInstructions = (patch) => onUpdate({ instructions: { ...instructions, ...patch } });
  const updateStep = (stepId, patch) => updateInstructions({
    steps: instructions.steps.map((step) => step.id === stepId ? { ...step, ...patch } : step),
  });

  const addStep = () => {
    updateInstructions({
      steps: [
        ...instructions.steps,
        { id: makeId('instruction-step'), title: `Step ${instructions.steps.length + 1}`, body: '', photoId: '' },
      ],
    });
  };

  const createInstructionPart = () => {
    if (!newPart.name.trim()) return;
    onCreatePart(project.id, newPart);
    setNewPart({ name: '', quantity: 1, categoryId: 'cat-unassigned' });
  };

  const linkInstructionPart = () => {
    if (!linkPart.partId) return;
    onUpdate({
      partIds: [...project.partIds, linkPart.partId],
      partQuantities: { ...(project.partQuantities || {}), [linkPart.partId]: Number(linkPart.quantity) || 1 },
    });
    setLinkPart({ partId: '', quantity: 1 });
  };

  return (
    <div className="instructions-layout">
      <section className="panel instruction-intro-panel">
        <h3>Intro</h3>
        <RichTextEditor value={instructions.intro || ''} onChange={(intro) => updateInstructions({ intro })} onUploadImage={(file) => saveRichTextImageSource(file, `project-instructions/${project.id}/intro`)} placeholder="Introduce the build, tools, safety notes, and final result..." />
      </section>
      <section className="panel instruction-parts-panel">
        <h3>Parts List</h3>
        <div className="instruction-parts-list">
          {linkedParts.map((part) => (
            <div key={part.id} className="instruction-part-row">
              <span>{part.name}</span>
              <strong>Qty {Number(project.partQuantities?.[part.id]) || 1}</strong>
            </div>
          ))}
        </div>
        <div className="instruction-link-part">
          <select value={linkPart.partId} onChange={(event) => setLinkPart((current) => ({ ...current, partId: event.target.value }))}>
            <option value="">Link part from library</option>
            {availableParts.map((part) => <option key={part.id} value={part.id}>{part.name}</option>)}
          </select>
          <input type="number" min="1" value={linkPart.quantity} onChange={(event) => setLinkPart((current) => ({ ...current, quantity: Number(event.target.value) || 1 }))} />
          <button onClick={linkInstructionPart} disabled={!linkPart.partId}>Link Part</button>
        </div>
        <div className="instruction-new-part">
          <input value={newPart.name} onChange={(event) => setNewPart((current) => ({ ...current, name: event.target.value }))} placeholder="Create and link part" />
          <input type="number" min="1" value={newPart.quantity} onChange={(event) => setNewPart((current) => ({ ...current, quantity: Number(event.target.value) || 1 }))} />
          <select value={newPart.categoryId} onChange={(event) => setNewPart((current) => ({ ...current, categoryId: event.target.value }))}>
            {flattenCategoryOptions(categories).map((category) => <option key={category.id} value={category.id}>{nestedCategoryLabel(category)}</option>)}
          </select>
          <button onClick={createInstructionPart}>Add Part</button>
        </div>
      </section>
      <section className="panel wide">
        <div className="section-title">
          <h3>Steps</h3>
          <button onClick={addStep}>{instructions.steps.length ? 'Add Another Step' : 'Add Step 1'}</button>
        </div>
        <div className="instruction-steps">
          {instructions.steps.map((step, index) => {
            const photo = photos.find((item) => item.id === step.photoId);
            return (
              <article key={step.id} className="instruction-step-card">
                <div className="instruction-step-number">Step {index + 1}</div>
                <input value={step.title || ''} onChange={(event) => updateStep(step.id, { title: event.target.value })} placeholder="Step header" />
                <select value={step.photoId || ''} onChange={(event) => updateStep(step.id, { photoId: event.target.value })}>
                  <option value="">No linked photo</option>
                  {photos.map((item) => <option key={item.id} value={item.id}>{item.folderName} / {item.name}</option>)}
                </select>
                {photo && <div className="instruction-step-photo"><StoredImage path={photo.markupPath || photo.path} alt={photo.name} /></div>}
                <RichTextEditor value={step.body || ''} onChange={(body) => updateStep(step.id, { body })} onUploadImage={(file) => saveRichTextImageSource(file, `project-instructions/${project.id}/steps`)} placeholder="Write this step like an Instructables build step..." />
              </article>
            );
          })}
        </div>
      </section>
    </div>
  );
}

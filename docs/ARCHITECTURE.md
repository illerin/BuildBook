# BuildBook Architecture and Contributor Guide

This is the starting point for programmers and AI coding agents working in the
BuildBook desktop repository. Read it with the root `AGENTS.md`, which contains
mandatory compatibility rules.

## Product Purpose

BuildBook is a Windows-first application for maintaining the working record of
electronics, fabrication, and hardware projects. Its core domain is:

- Projects with notes, checklists, tags, instructions, and photos
- A reusable parts library with categories, documents, and storage locations
- Project file tracking with latest-version selection and revision retention
- Supplier order imports
- Portable project export and full-workspace backup
- Optional browser access and host/client synchronization

BuildBook manages records and file references. It does not replace CAD,
firmware, spreadsheet, image-editing, or document-authoring applications.

## Coordinated Repositories

BuildBook was designed across three repositories:

- `BuildBook`: Windows desktop application (actively maintained)
- `BuildBook_Web`: containerized web application (no longer maintained)
- `BuildBook_Compatibility_Standards`: description of the portable formats

The desktop app now comes first. The standards repository remains the best
description of the import/export, backup/restore, manifest, and asset formats,
but it is a reference, not a gate: a desktop feature or security fix may break
compatibility with the web app. What must keep working is the user's own data.
Exports and backups written by earlier desktop versions must still load. See
`AGENTS.md` for the policy.

## Technology

- React 18 and plain JavaScript modules
- Vite 5
- Tauri 2
- Rust for persistence, filesystem access, LAN serving, and synchronization
- JSON state plus managed filesystem assets

## Entry Points

Frontend:

- `src/main.jsx` mounts React and imports global styles.
- `src/App.jsx` owns loading, saving, authentication, connection state,
  top-level routing, and conflict presentation.
- `src/AppViews.jsx` is the stable view-export facade.

Desktop:

- `src-tauri/src/main.rs` calls the library entry point.
- `src-tauri/src/lib.rs` configures Tauri plugins, the tray, window-close
  behavior, and the command registry.

## Runtime Modes

### Tauri standalone or host

`storage.js` calls Tauri commands to read and write local state. Host mode uses
the same authoritative state while serving clients.

### Tauri client

The device configuration has `mode: "client"`. State loads and saves through
host synchronization commands. The client keeps merge-base, conflict, and file
cache data.

### LAN browser client

The React bundle is served by Rust. `storage.js` uses HTTP API routes such as
`/api/state` instead of Tauri commands.

### Vite browser development

On Vite's development origin, state falls back to browser `localStorage`. This
is useful for UI work but does not exercise native filesystem behavior.

Runtime detection and shared request headers live in `src/runtime.js`.

## Frontend Structure

Application shell:

- `App.jsx`: bootstrapping, persistence, login, connection status, and routing
- `AppViews.jsx`: stable top-level view exports
- `sharedUi.jsx`: headers, busy state, and stored-image rendering
- `ConfirmDialog.jsx`: confirmation provider

Feature views:

- `ProjectsView.jsx`: project list, project workspace shell, export dialog
- `ProjectOverviewTab.jsx`, `ProjectInstructionsTab.jsx`, `ProjectPhotosTab.jsx`,
  `ProjectPartsTab.jsx`, `ProjectFilesTab.jsx`: one file per project tab
- `RichTextEditor.jsx`: the note and instruction editor
- `projectFileHelpers.jsx`: linked-file ownership, downloads, and thumbnails
  shared by the project list and the file tab
- `PartsView.jsx`: parts library list and filters
- `PartEditor.jsx`: new-part dialog and part editor
- `PartInfoModal.jsx`: read-only part details and preview image
- `PartCategories.jsx`: category tree and category manager
- `ImportsView.jsx`: supplier import batches and review
- `SearchView.jsx`: cross-workspace search
- `SettingsView.jsx`: settings page shell, workspace section, multi-computer
  setup, and LAN access
- `SettingsUpdates.jsx`, `SettingsBackup.jsx`, `SettingsStorage.jsx`,
  `SettingsReset.jsx`, `SettingsWebLogin.jsx`: one settings section each
- `RevisionSettingsModal.jsx`: tracked-file and revision settings editor
- `FilePreview.jsx`: file preview selection and rendering

Focused dialogs include `ThemeEditorModal.jsx`, `TemplatePreviewModal.jsx`,
`ProjectImportReview.jsx`, `SyncConflictReviewModal.jsx`, `LinkPartModal.jsx`,
and `NoteImageMarkupModal.jsx`.

Domain modules:

- `data.js`: default state, normalization, identifiers, and labels
- `storage.js`: runtime-aware state load/save
- `desktop.js`: frontend wrappers around native and host-file commands
- `theme.js`: editable fields, derived colors, and CSS variables
- `revisionHelpers.js`: retention, pruning, and tracked storage
- `projectNotes.js` and `projectNoteHelpers.js`: note sheets
- `richText*.js`: rich-text policy, storage, sanitization, and images
- `files.js`, `fileHash.js`, and `filePreviewParsers.js`: file utilities
- `supplierImport.js`: supplier parsing and normalization
- `searchHelpers.js`: shared workspace and Parts Library search used by the
  Search view and AI retrieval tools
- `projectAi.js`: device-local AI profiles, provider adapters, tool loop,
  project memory, audit history, and chat persistence
- `projectAiTools.js`: BuildBook environment manifest, permission-filtered AI
  tool schemas, project retrieval, and draft-only write proposals

Compatibility modules:

- `compatibility.js`
- `compatibilityProjectPackage.js`
- `compatibilityWebProject.js`
- `compatibilityBackup.js`
- `compatibilityAssets.js`
- `compatibilityNotes.js`
- `zip.js`

Apply the compatibility gate in `AGENTS.md` before editing these modules.

## Rust Backend Structure

`lib.rs` keeps Tauri setup and command registration small. Three modules hold
most of the implementation. They are ordinary modules, but each starts with
`use super::*` and `lib.rs` re-imports them with `use module::*`, so their
tightly coupled LAN/sync helpers still call each other by bare name:

- `sync.rs`: device configuration, pairing, synchronization, conflict handling,
  host-file operations, discovery, and sync tests
- `lan_server.rs`: browser authentication, routing, LAN APIs, static serving,
  and server lifecycle
- `local_files.rs`: managed uploads, editable copies, URL downloads, file
  pickers, reads, and external opening

Focused Rust modules:

- `state.rs`: state validation, atomic writes, and snapshots
- `storage.rs`: managed storage scanning, cleanup, and folder enumeration
- `file_access.rs`: path normalization, private-path guards, and OS opening
- `remote_paths.rs`: records file and program paths that entered the state over
  the network, so they are not trusted on this computer
- `lan.rs`: the HTTP transport (hyper on a small tokio runtime), its limits,
  request/response types, and query, header, and cookie helpers
- `thumbnails.rs`: Windows shell thumbnails

When adding a Tauri command:

1. Put it in the owning Rust source file.
2. Add it to `tauri::generate_handler!` in `lib.rs`.
3. Add or update its wrapper in `src/desktop.js`.
4. Verify success and failure behavior in the owning runtime mode.

## State Model

`DEFAULT_STATE` and `normalizeState` in `src/data.js` define in-memory state.
Major fields are:

- `version`
- `closeToTray`
- `lanServer`
- `webAuth`
- `theme`
- `categories`
- `template`
- `revisionSettings`
- `storageLocations`
- `projects`
- `parts`
- `importBatches`

Normalization fills defaults, repairs optional arrays and objects, normalizes
storage references, and preserves forward fields through object spreading where
possible. Do not bypass it when loading external or persisted state.

## Persistence and Managed Files

The backend resolves the application-data directory through Tauri. Important
contents are:

- `buildbook-state.json`: standalone/host state
- `buildbook-device.json`: device and sync configuration
- `buildbook-sync-base.json`: client merge base
- `buildbook-sync-conflict.json`: conflict host snapshot
- `buildbook-host-secrets.json`: the web login password hash and salt, the
  session signing secret, and the LAN access code. On a host these are never in
  `buildbook-state.json`: `write_app_state_inner` moves any it finds here, the
  desktop window receives and returns them beside the state
  (`read_app_state_envelope`, `write_app_state`), and no network route serves
  or accepts them. Network writes also cannot change `webAuth` or `lanServer`
  at all (`host_secrets::keep_host_settings`). A sync client is exempt; its
  state file mirrors its host. The save rules live in `state::StateFiles`,
  which works on plain paths so they are tested without a running app.
- `buildbook-remote-paths.json`: paths added to the state by browsers or paired
  devices (untrusted on this computer)
- `buildbook-revoked-sessions.json`: web sessions ended by logout, until they
  would have expired
- `state-backups/`: recent and weekly state snapshots
- `uploads/`: managed project and library assets
- `working/`: editable and cached working files

State writes validate a JSON-object root, write and flush a temporary file, and
replace the prior state under a process lock.

Saves from the desktop window and from LAN browsers name the revision they were
based on (`write_app_state` `baseRevision`, `X-BuildBook-Base-Revision`). A save
based on an older revision is refused instead of overwriting newer data.

The application distinguishes managed files, externally linked files, and
client cache files. Private state and device files must never be exposed through
user file actions or LAN file APIs.

## Save Flow

1. `App.jsx` loads through `loadAppState`.
2. `storage.js` selects Tauri, sync client, LAN browser, or localStorage.
3. Loaded state passes through `normalizeState`.
4. Views call the application `updateState` callback.
5. `App.jsx` serializes saves and tracks connection status.
6. The selected runtime persists locally or sends changes to the host.

Avoid feature-specific direct state writes.

## Synchronization

One host is authoritative. Clients pair with a temporary code and receive
per-device credentials.

Synchronization tracks host revision, the common base, pending local changes,
connection status, conflict snapshots, and file checkout leases.

Independent entity changes can merge. Conflicting values require review.
Project note conflicts receive special handling to avoid silently discarding
text. Linked paths are computer-owned and must not be assumed to exist on
another device.

## LAN Server

The Rust server provides the built React application and APIs for state,
authentication, synchronization, files, downloads, storage, and status.

`lan.rs` owns the connection handling: hyper parses HTTP, and `ServerLimits`
bounds header time, body time and size, open connections, and concurrent
handlers. Route handlers in `lan_server.rs` are plain blocking functions that
receive the method, path, headers, and a `LanStream`; they read the body only
after checking access, and answer with `send_response`. Do not parse HTTP by
hand or read a body before the access check; a caller without access gets the
small limits from `LanStream::limit_body`.

Mutating requests require the BuildBook request header. Every route names who
it is for with an `Access` class (`AccessCode`, `Browser`, `SyncDevice`,
`DeviceOrBrowser`) and calls `require_access`; the token, session, and
paired-device rules live in `access_error`. Add a route by picking a class, not
by writing a new check.

Direct LAN access is for trusted networks, not public exposure. Read
`SECURITY.md` before changing authentication or network behavior.

## Compatibility Rules

These areas define the file formats. A change here may break compatibility with
the unmaintained web app when there is a reason to, but must keep older desktop
exports and backups readable. Check that, and say so in the change summary,
before changing:

- Project import/export
- Full backup/restore
- Portable manifest names or fields
- Archive asset paths or reference semantics
- Portable photos, notes, instructions, documents, or revision history
- Capability flags
- Chunked or resumable restore behavior

Preserve unknown valid forward-compatible fields. Do not silently drop
unsupported valid data.

## Security Invariants

- Never serve private state or configuration files as user assets.
- Canonicalize filesystem paths before checking allowed roots.
- Constrain destructive file actions to managed storage roots.
- Keep URL-download validation and blocked-address checks intact.
- Keep application headers on mutating LAN routes.
- Decide "local" from the TCP peer address, never from the `Host` header alone.
- Compare a requested path as text against the allowed set before resolving it;
  resolving a network path contacts that server.
- Record paths from every network state write with
  `remote_paths::record_network_write` before saving.
- Hold `sync_config_lock` across any host-side read-modify-write of the device
  settings.
- Do not weaken token, session, pairing, or per-device checks.
- Do not expose the direct LAN server as an internet-grade service.

## Development and Validation

Install and run:

```powershell
npm install
npm run tauri dev
```

Frontend-only development:

```powershell
npm run dev
```

Validation:

```powershell
npm test
npm run build
cargo test --manifest-path src-tauri/Cargo.toml
cargo fmt --manifest-path src-tauri/Cargo.toml -- --check
git diff --check
```

For UI changes, exercise the affected workflow in Tauri. Vite browser testing
does not cover native files, Windows thumbnails, tray behavior, updates, or
desktop synchronization.

## Where to Make Common Changes

- Projects: `ProjectsView.jsx` and the `Project*Tab.jsx` file for the tab
- Parts and categories: `PartsView.jsx`, `PartEditor.jsx`, `PartCategories.jsx`,
  `categoryHelpers.js`
- Imports: `ImportsView.jsx`, `supplierImport.js`
- Settings and network UI: `SettingsView.jsx`
- Themes: `theme.js`, `ThemeEditorModal.jsx`
- State defaults and normalization: `data.js`
- Runtime persistence: `storage.js`
- Native command wrappers: `desktop.js`
- Native files: `local_files.rs`, `file_access.rs`
- LAN HTTP behavior: `lan_server.rs`, `lan.rs`
- Sync and conflicts: `sync.rs`
- Storage cleanup: `storage.rs`
- Portable packages and backups: compatibility modules, after standards review

## Rules for Programmers and AI Agents

1. Read `AGENTS.md` and this guide before editing.
2. Inspect current implementation before proposing abstractions.
3. Keep changes inside the owning feature boundary.
4. Preserve unknown state and portable fields where supported.
5. Do not revert unrelated worktree changes.
6. Add tests in proportion to behavioral risk.
7. Run relevant tests, builds, formatting, and whitespace checks.
8. Report validation that could not be run.
9. Update this guide when ownership, runtime modes, or invariants change.

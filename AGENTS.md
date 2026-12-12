# BuildBook Desktop Repo Instructions

BuildBook is a Windows desktop application for tracking hardware projects,
parts, project files, photos, instructions, backups, and optional host/client
synchronization.

Before changing code:
- Read `docs/ARCHITECTURE.md` for product purpose, runtime modes, module
  ownership, persistence, security invariants, and validation commands.
- Read `docs/USER_GUIDE.md` when changing user-facing workflows or terminology.
- Keep this file authoritative for compatibility gates and repository-specific
  agent rules.

Repository status:
- Desktop app (this repo, actively maintained):
  C:\Users\Work\Documents\GitHub\BuildBook
- Web app (no longer maintained; the owner uses only the desktop app):
  C:\Users\Work\Documents\GitHub\BuildBook_Web
- Compatibility standards (written for desktop/web interchange; now a reference,
  not a gate): C:\Users\Work\Documents\GitHub\BuildBook_Compatibility_Standards

Compatibility policy:
- The desktop app comes first. When staying compatible with the web app or the
  standards repo would block a wanted feature, or would keep a security or
  data-safety problem in place, break compatibility and make the desktop change.
- Do not stop to update the standards repo or the web app, and do not ask for
  permission each time. Do say so in your summary when a change breaks the
  shared contract, so the break is a known decision and not an accident.
- Where nothing is gained by breaking it, keep following the standards repo. It
  is still the best description of the existing formats.

What must still be protected is the user's own data, independent of the web app:
- Project exports and full backups written by earlier desktop versions must
  still import and restore. If a change would make old files unreadable, say so
  explicitly and ask before doing it.
- Keep unknown fields preserved on import/export whenever possible, and do not
  silently drop valid data. If preservation is not possible, fail explicitly.

Changes that touch these areas count as format changes; check old files still
load and mention the change in your summary:
- project export or import
- full backup or restore
- buildbook-package.json, buildbook-backup.json, backup.json
- project-manifest.json, project-data.json
- manifest field names, asset archive paths, asset reference semantics
- project photo, instruction, note-image, part-document, or file-history
  portability
- capability flags and the chunked/resumable restore protocol

`npm test` runs compatibility smoke checks against fixtures from the standards
repo. If a deliberate format change makes one fail, update the check and the
fixture expectation together and explain why; do not delete the check.

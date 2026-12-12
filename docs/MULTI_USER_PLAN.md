# Multi-User Plan (shelved)

Status: not started, not scheduled. Written down on 2026-12-12 so the idea and
its constraints are not lost. Nothing in this file describes current behaviour.

## The use case

A makers lab runs one BuildBook host. Members create accounts and use it from a
browser.

- The lab owns one **host library** of parts. Members can see it and link its
  parts into their projects. They cannot change it.
- Each member has a **private workspace**: their own projects and their own
  extra parts. Nobody else sees it, including the host owner.
- Members share a project with each other either by export and import (works
  today) or, later, by sending it directly to another member's workspace.

## Why it is not a small change

Today a browser downloads the whole workspace as one JSON document and saves
the whole document back. There is one workspace, one login, and every signed-in
browser is effectively the owner. Multi-user needs the host, not the page, to
decide what each person receives and may change.

## What has to be built

### 1. Accounts

- A host-only accounts file: user id, name, password hash (PBKDF2, as now),
  role (`owner` or `member`), disabled flag.
- Sign-up: either the owner creates accounts, or self-registration behind a lab
  join code. Self-registration needs rate limits and an account cap.
- Sessions carry the user id. Logout and revocation already exist per session.
- Owner screens: list users, reset password, disable, delete (and what happens
  to a deleted member's workspace).

### 2. One workspace per member

- Each member's data is its own state file and its own storage folder on the
  host, for example `workspaces/<user id>/`.
- Every state read and write, file read, upload, thumbnail and download takes
  the workspace of the signed-in user. No request may name a workspace itself.
- Revision checks, snapshots and the remote-path list become per workspace.
- Per-member storage quota, so one member cannot fill the host disk.

### 3. The shared host library

- The host library stays in the owner's workspace. Members receive it
  read-only, merged into what their page shows, and marked as host-owned.
- A member's own parts live in their workspace only. Part ids must not clash
  with host ids; ids are already random UUIDs with a prefix, which is enough.
- A member's project may link a host part. That link is by id, so:
  - if the owner deletes or changes the part, the member's project must still
    show something sensible (keep a small snapshot of name and image with the
    link);
  - host part images and documents must be readable by members, but only those
    the library references.
- Members saving must never be able to write host-library records. The host
  drops or rejects them; hiding the edit buttons is not the control.
- Categories: members see host categories; decide whether they can add their
  own (simplest: yes, private to them).

### 4. Sharing a project between members

- Stage one: export and import, unchanged.
- Later: "Send to user". The host builds the same project package an export
  produces and imports it into the recipient's workspace, where it appears as
  a pending item they accept or decline. This reuses the export and import
  code and its dedupe of parts, and gives the recipient a copy, not a live
  shared project.
- Live co-editing of one project is out of scope. It needs per-record merging,
  which the single-document design does not have.

### 5. Things that must be decided at that point

- Does the owner's desktop app show members at all (usage, disk space) without
  showing their content?
- Do backups include member workspaces? A full backup that restores the owner
  but not the members is a trap; one that includes them lets the owner read
  them.
- Paired computers (host/client sync) stay owner-only, or members get them too.
  Recommended: owner-only.
- AI features and their API keys: per member, never shared.
- HTTPS. With many people's passwords crossing the network, plain HTTP is no
  longer acceptable. The hyper server makes TLS possible; certificates for a
  LAN address are the hard part.
  Deferred on 2026-12-12 until multi-user is built: a self-signed certificate
  makes every phone show a warning, which is not worth it for a single owner
  on a home network. The other route is a user-supplied certificate for a real
  domain name.

## Suggested order

1. Move host secrets out of the workspace document (see below).
2. Accounts and sessions with a user id; everyone still uses the one workspace.
3. Per-member workspaces, with no shared library yet.
4. Read-only host library merged into member views.
5. Quotas, owner admin screens, HTTPS.
6. "Send to user".

Each step is usable on its own and leaves a single-user install unchanged.

## What is already in place

- One access check (`require_access` with `Access` classes). It answers yes or
  no today; it becomes the place that returns who the caller is.
- Sessions have ids and can be revoked on the host.
- Saves carry a revision and are refused when stale.
- Project export and import with part dedupe.
- File access is limited to paths the workspace references.

## Structure worth changing before then

**Host secrets live inside the workspace document.** (Done on 2026-12-12; see
`buildbook-host-secrets.json` in `ARCHITECTURE.md`.) The web login password
hash, its salt, the session signing secret and the LAN access code are fields
of the same JSON a browser downloads and saves. So today any browser that can
read the workspace can read them, and one that can save can replace them. With
a single owner this is a weakness; with members it is fatal. They belong in a
host-only file that no network route returns or accepts.

**State access is global.** Functions find "the" state file from the app
handle. Multi-user needs them to take a workspace. This is mechanical and can
wait; doing it early has no benefit for a single user.

**Whole-document saves.** Per-record saves would make sharing and merging far
easier, but it is a rewrite of how the app persists data and is not justified
by this feature alone.

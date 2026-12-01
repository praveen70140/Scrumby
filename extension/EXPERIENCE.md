# Scrimba extension experience

The activity bar opens one navigation view. Students have Learn, Browse courses,
and Workspaces. Teachers have Studio, Your courses, and Workspaces. Account and
settings live in the footer. Detailed work opens in one reusable Scrimba editor;
the lesson companion opens beside editable project files.

## Student workflow

1. Browse or search by title, description, topic, and level.
2. Open a course and enroll. The ordered outline shows completion separately
   from viewing history.
3. Open a lesson. Playback starts paused so the user controls when it begins.
4. Choose **Try this code** to create an independent workspace at the exact
   playback timestamp. Continuing the video never overwrites these files.
5. Resume from Learn to restore the associated workspace and its saved playback
   position when available. Viewing history is local to the signed-in account on
   this device. Course completion remains server-side.
6. Challenges pause playback, preserve check output, distinguish environment and
   timeout failures, and wait for **Continue lesson** after completion.

Workspace options support renaming, revealing files, opening another window,
and moving an inactive workspace to Trash with an explicit confirmation. Code
origin time and saved playback position remain separate concepts.

Downloads go into a temporary directory and become available only after required
assets and the recording validate. Cache manifests hash every downloaded file.
A valid cached revision can be opened on a connection failure; authorization
failures never trigger offline fallback. Optional camera failures are recorded
without hiding required screen/audio failures.

## Teacher workflow

1. Create a course with a persistent form. Add a named lesson and runtime.
   Stable client creation IDs allow a failed response/local setup to be retried
   without creating a second server record.
2. Prepare the starter project and open recording setup. Changing editor folders
   restores setup after extension activation; it does not record automatically.
3. Configure an optional app preview. Choose screen and enabled microphone/camera
   in the browser capture page. A countdown precedes capture. Only the browser's
   capture acknowledgement enables the recording indicator.
4. Add chapter/challenge forms at fixed timestamps while recording continues.
   The form belongs to that recording, so a stale form cannot modify a new take.
5. Stop once. Saving and media processing are explicit states. Existing takes
   are copied to the lesson's `takes/` folder before replacement.
6. Review the video, outline, capture summary, and publication readiness. Media
   conversion and publication failures remain recoverable from lesson details.
7. Publish a revision. Upload progress reports bytes per file. The server checks
   each asset size and atomically changes the active lesson keys only after the
   revision is complete. Existing verified uploads are reused on retry; published
   assets use conditional writes and are never intentionally overwritten.

Lesson lists support drag reordering plus Move up/down controls. Server deletion
explicitly preserves local projects and recordings. Missing server records are
shown as local-only courses rather than deleting files.

## Setup for this branch

This release changes both the extension and API. Generate the Prisma client and
apply the included additive migration before using course lists/publication:

```bash
bun run --cwd backend prisma generate
bun run --cwd backend prisma migrate deploy
bun run build
```

Restart the backend and Extension Development Host together. The revision upload
API requires an asset manifest; older extension builds must be upgraded with it.
Existing published lesson keys remain readable through a legacy download path.
The migration preserves existing courses, recordings, and progress.

## Verification

```bash
bun run --cwd extension test
node --test backend/auth.test.cjs backend/account.test.cjs backend/experience.test.cjs
bun run build
```

Additional manual checks in an Extension Development Host:

- Student first-use, enrollment, resume, and two separate workspace histories.
- Teacher setup across folder reload, browser picker cancellation, input denial,
  countdown, live controls, browser disconnection, saving, and conversion retry.
- Course/lesson creation under a lost response and local template-copy failure.
- Drag and keyboard reordering, server deletion, and local-file preservation.
- Offline verified-cache playback, corrupt cache, and expired-session recovery.
- Publication interrupted before/after uploads and before final acknowledgement.
- Keyboard navigation, reduced motion, light/dark/high-contrast themes, narrow
  companion widths, and fullscreen on supported/unsupported editor builds.

## Scope boundaries

Account-wide playback synchronization, recording pause across all capture streams,
and post-recording marker editing were future capabilities in the design plan.
They are not exposed as working controls. Local history, uninterrupted recording,
and marker creation during the active take are the supported behavior.

The browser recording page is an external permission surface; it cannot inherit
an editor's live theme automatically. The extension's sidebar, forms, companion,
and app-preview controls use VS Code theme colors.

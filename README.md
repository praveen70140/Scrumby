# Scrimba Clone

This repository contains a clone of the Scrimba learning platform, featuring a VS Code extension and a backend service to create, record, and play interactive coding lessons.

## Extension workspace

Scrimba now has one navigation sidebar and a reusable workspace for learning and
teaching. Students can browse courses, resume viewing, and manage editable lesson
workspaces. Teachers can create courses, prepare capture, review takes, and publish
verified recording revisions.

See [the extension experience guide](extension/EXPERIENCE.md) for the workflows,
branch migration steps, recovery behavior, and verification checklist. Upgrade the
API and extension together and apply the additive lesson-revisions migration.

## Prerequisites

- [Bun](https://bun.sh/) (used as the primary package manager and runtime)
- [Docker](https://www.docker.com/) & Docker Compose (for PostgreSQL and RustFS)
- [Node.js](https://nodejs.org/) (for VS Code extension tools)
- [VS Code](https://code.visualstudio.com/)

## Project Structure

- `backend/`: The backend API server, handling database interactions and file uploads.
- `extension/`: The VS Code extension that records typing, terminal interactions, and plays them back.
- `packages/`: Shared utilities and code across the workspace.

## Getting Started

### 1. Install Dependencies

Install all dependencies from the root directory using Bun:

```bash
bun install
```

### 2. Setup Docker Services (Database & Storage)

The backend requires a PostgreSQL database and an S3-compatible storage service (RustFS is used for local development).

1. Create your Docker environment file by copying the template:
   ```bash
   cp .env.docker.example .env.docker
   ```
2. Start the services using Docker Compose:
   ```bash
   docker compose up -d
   ```
   *(This starts PostgreSQL on port `5434` and the RustFS S3 API/Console on ports `9000`/`9001`)*

### 3. Configure the Backend

The backend needs environment variables and a database schema.

1. Ensure the `backend/.env` file exists and has the correct `DATABASE_URL`, `JWT_SECRET`, and `S3_*` credentials matching your `.env.docker`. `JWT_SECRET` signs registration and login tokens; use a long random value outside local development.
2. Generate the Prisma client and run migrations:
   ```bash
   cd backend
   bunx prisma generate
   bunx prisma migrate dev
   ```

### 4. Run the Backend

Start the backend API locally on your host machine (outside of Docker) in development mode:

```bash
# From the root directory:
bun run dev:backend

# Or from the backend directory:
cd backend
bun run --watch src/index.ts
```

### 5. Run the VS Code Extension in Debug Mode

To test and develop the VS Code extension:

1. Build the extension and backend (or run the build script from the root):
   ```bash
   bun run build
   ```
2. Open the project root or the `extension/` folder in VS Code.
3. Press `F5` to open the "Run and Debug" panel. This will compile the TypeScript code and launch a new VS Code window (the **Extension Development Host**) with the extension loaded.
4. In the Extension Development Host window, you can run commands from the Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`) by searching for `Scrim:`. You should also see the Scrimba icon in the Activity Bar.

*(Tip: To automatically recompile the extension when you make changes, you can run `bun run tsc -w` inside the `extension` folder).*

## Other Important Details

- **RustFS Console**: You can view the mock S3 storage by visiting `http://localhost:9001` in your browser. Log in using `RUSTFS_ACCESS_KEY` and `RUSTFS_SECRET_KEY` defined in `.env.docker`.
- **Database**: We use Prisma as our ORM. If you modify the schema (`backend/prisma/schema.prisma`), remember to run `bunx prisma migrate dev` to update your local database.
- **Monorepo setup**: This project uses Bun workspaces. You can see the configuration in `package.json`. Shared code is located in the `packages/` directory and referenced via `workspace:*`.

## Product model

The product uses three terms deliberately:

- A **lesson checkpoint** is a point in the recorded lesson. Teachers can place a challenge checkpoint while recording.
- A **workspace snapshot** is the editable project created from the exact file state at that checkpoint. The snapshot opens in the current window, beside the lesson video, using a saved lesson workspace.
- **Git fork** is an optional local implementation detail. Students can use **Scrim: Initialize Git in Snapshot**; otherwise the snapshot is a normal folder and they can run Git commands manually in its terminal.

When playback reaches a challenge checkpoint, playback pauses and the extension creates a workspace snapshot automatically. It writes `CHALLENGE.md` and `.scrim-challenge.json` beside the project files. The teacher decides whether the challenge can be skipped and may provide a visible test command. Students can run the test from the workspace or use **Scrim: Check Challenge**.

## Why Nix

Each course template carries a `flake.nix`. The flake is the environment contract for the snapshot: it declares the language runtime, packages, and development commands instead of relying on whatever happens to be installed on the student’s machine. The extension does not replay the teacher’s arbitrary terminal history. Each fork gets a `.vscode/settings.json` terminal profile. The saved lesson workspace selects that profile at workspace scope, so the initial terminal and new default terminals launch directly into the active fork’s Nix environment. An explicit path flake includes untracked files after Git initialization. Students can also run **Scrim: Open Course Terminal** to reopen it. Existing terminals retain their original fork environment and show that fork in their name; switching forks creates or reveals the matching terminal.

This choice follows the research behind Nix and NixOS. Dolstra and colleagues describe a purely functional configuration model in which packages and configuration are built from a declarative specification and stored immutably, reducing the hidden machine state that usually makes environments hard to reproduce. See [NixOS: A Purely Functional Linux Distribution](https://nixos.org/~eelco/pubs/nixos-icfp2008-submitted.pdf), the [Nix research index](https://nixos.org/research/), and the practical [How Nix Works](https://nixos.org/guides/how-nix-works/) guide.

For the first version, Linux is the supported host. The snapshot code uses portable path handling and ordinary subprocess execution so WSL support remains possible later. `flake.nix` and lockfiles are course-managed; the extension warns students to leave them unchanged while solving a challenge.

## Learning workspaces and recovery

Teachers open their lesson's `starter` folder directly; students open their timestamp snapshot folder directly in the same window. The Explorer contains a single project root. There is no generated multi-root workspace or visible session folder. Switching folders can reload the extension host; activation restores the video paused beside the editable files. Session files live outside the project in `~/.scrimba/sessions/`, keyed by the full snapshot path. Student edits are preserved. Selecting a snapshot seeks to its creation time; reopening its folder restores its last playback position and handled challenges. Playback is saved once per second, so an abrupt crash can lose up to a second of progress. Older managed lesson workspaces migrate to their active snapshot folder on activation, preserving saved progress and leaving their files intact. Internal Scrimba metadata and the generated terminal launcher are hidden in the Explorer; Nix environment files remain visible.

Create or click a lesson in My Courses to open its teacher folder. Starting a recording from another folder first opens the correct teacher folder; the recording setup screen reopens after that transition. The course terminal command also works in the opened teacher folder.
The video stays paused at challenge checkpoints. The panel below it offers hints, checks, completion, and teacher-permitted skipping without blocking editing with modal dialogs. Checks use the active snapshot’s Nix environment and never fall back to host tools. **Scrim: Open Snapshot in Separate Window** opens the actual snapshot folder in another window. Saved progress belongs to the snapshot folder; windows on the same snapshot share its saved session. Workspace trust is required before course terminals or challenge commands execute.

Before recording, the teacher’s starter flake is locked with Nix and its development shell is launched to verify that the requested packages are usable. Its `flake.lock` is captured with the initial files and reconstructed with later edits at the selected timestamp. Student launches refuse lockfile updates. The Go 1.22 template uses `nixos-24.05`, which supplies that toolchain, rather than a moving unstable branch. Repairing an existing teacher folder does not rewrite its saved recordings; record the lesson again to include the repaired environment in future snapshots. Older lessons without a lockfile remain editable and playable, but their Nix terminals and checks require the teacher to prepare and record a locked environment. The extension reports missing Nix, unavailable Nix store/daemon, and missing environment files. Downloads and builds appear in the integrated terminal.

During F5 development, use the default same-window fork flow to remain in the Extension Development Host. For normal use, install the extension in the editor/profile students use; a workspace recommendation does not install it automatically. The separate Scrimba editor has its own extension directory. No VS Code source rebuild is required for these workspace changes.

Run the extension regression checks with `bun run --cwd extension test`, then build with `bun run build:extension`. For a manual check, play a lesson, fork at a known timestamp, verify the video is paused beside the snapshot, open a second terminal with **+**, switch snapshots, and reopen the snapshot folder to verify saved playback and edits. Linux is the primary supported host; native Windows requires a WSL extension host with Nix installed there.

## Reset development deployments

Close the running backend and Extension Development Host before resetting.
These commands delete development data immediately, with no confirmation prompt:

```bash
bun run reset:backend
bun run reset:extension
```

The backend reset deletes this Compose project's containers and volumes, including
all database users, courses, progress, and uploaded objects. It recreates PostgreSQL
and RustFS, regenerates Prisma, forces a TypeScript rebuild, applies migrations,
creates the storage bucket, and starts the API in the foreground. Migration
credentials and the published database port come from Compose; `backend/.env`
must also point to that database and use the configured RustFS credentials.

The extension reset deletes extension/shared build outputs, `.vscode-test`, and
all of `~/.scrimba` (local courses, recordings, downloads, and workspace snapshots).
It rebuilds and bundles the extension. Press F5 afterward to start a fresh host;
the extension erases its saved login token on that first activation. If SecretStorage
is unavailable, the marker remains so clearing the token can be retried.

Both scripts remove and reinstall the shared Bun workspace dependencies using
the existing lockfile and an empty temporary download cache. They preserve source
files, `.env` files, and unrelated editor data. Run either script from any directory
using its absolute path, or use the `bun run` commands from the project root.

## Patched VS Code with video fullscreen

The `vscode/` directory contains pinned Code - OSS fullscreen patches and a GitHub
Actions build/release workflow. See [the fullscreen build instructions](vscode/README.md)
for the pin, upstream pipeline references, release artifacts, and patch validation.

For custom Nix runtimes, live environment logs, and the development account switcher, see [the extension experience guide](extension/EXPERIENCE.md#runtime-setup-and-location).

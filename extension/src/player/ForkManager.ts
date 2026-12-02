import * as vscode from 'vscode';
import { randomUUID } from 'crypto';
import { WorkspaceManager } from '../workspace/WorkspaceManager';
import { ScrimSession } from '../core/ScrimSession';
import { StateHydrator } from './StateHydrator';
import { ensureSnapshotParentTrust } from '../workspace/WorkspaceTrust';

export interface SnapshotChallenge {
  id: string;
  prompt: string;
  hint?: string;
  testCmd?: string;
  allowSkip?: boolean;
  timeLimitS?: number;
}

/** Creates local, editable workspace snapshots from lesson checkpoints. */
export class ForkManager {
  public openFork?: (uri: vscode.Uri) => Promise<void>;

  constructor(private session: ScrimSession, private context: vscode.ExtensionContext) {}

  public async createFork(challenge?: SnapshotChallenge): Promise<vscode.Uri> {
    if (!await ensureSnapshotParentTrust()) {
      throw new Error('Trust the snapshot parent folder in VS Code before creating a snapshot.');
    }
    const lessonId = this.session.lessonMeta.id;
    const timestampMs = this.session.currentTimeMs;
    const relTimeMs = Math.max(0, timestampMs - (this.session.lessonMeta.screenStartMs || 0));
    const labelTime = ScrimSession.formatTime(relTimeMs);
    const suffix = randomUUID().slice(0, 8);
    const forkId = `snapshot_${labelTime.replace(':', 'm')}s_${suffix}`;
    const virtualFiles = StateHydrator.hydrate(this.session.initialFiles, this.session.events, relTimeMs);
    const forkUri = await WorkspaceManager.createFork(lessonId, forkId, virtualFiles, timestampMs, { challenge, lessonPath: this.session.lessonDir, courseId: this.session.lessonMeta.courseId, screenStartMs: this.session.lessonMeta.screenStartMs });

    this.session.activeFork = {
      forkId,
      label: challenge ? `Challenge workspace at ${labelTime}` : `Workspace snapshot at ${labelTime}`,
      timestampMs,
      forkPath: forkUri.fsPath,
      kind: 'workspace-snapshot',
      challengeId: challenge?.id,
    };
    await this.openActiveFork();
    return forkUri;
  }

  public async openActiveFork(): Promise<void> {
    if (this.session.activeFork) {
      if (!this.openFork) throw new Error('The lesson workspace is not ready.');
      await this.openFork(vscode.Uri.file(this.session.activeFork.forkPath));
    }
  }

  public clearActiveFork(): void { this.session.activeFork = null; }
}

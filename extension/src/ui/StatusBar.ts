import * as vscode from 'vscode';
import { ScrimSession } from '../core/ScrimSession';
import { StateManager } from '../core/StateManager';

export class StatusBar implements vscode.Disposable {
  private item: vscode.StatusBarItem;
  private disposables: vscode.Disposable[] = [];
  private ticker: NodeJS.Timeout;

  constructor(
    private session: ScrimSession,
    private stateManager: StateManager
  ) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 90);
    this.item.show();
    
    this.disposables.push(this.stateManager.onDidTransition(() => this.update()));
    
    this.ticker = setInterval(() => this.update(), 1000);
    this.update();
  }

  public show(): void {
    this.item.show();
  }

  public hide(): void {
    this.item.hide();
  }

  private update(): void {
    // The status bar is an indicator and navigation affordance, never a playback control.
    this.item.command = 'scrim.home';
    this.item.color = undefined;

    if (this.session.activeFork && !this.session.isRecording) {
      const snapshot = this.session.activeFork;
      this.item.text = '$(git-branch) Scrumby: Snapshot';
      this.item.tooltip = `${this.session.lessonMeta.courseId} · ${this.session.lessonMeta.title}\n${snapshot.label}\nClick to return to the previous directory.`;
      this.item.command = 'scrim.returnToLesson';
      return;
    }

    this.item.text = '$(book) Scrumby';
    this.item.tooltip = 'Open Scrumby';
    if (!['idle', 'ready', 'failed', 'recording'].includes(this.session.recordingPhase)) {
      this.item.text = `$(sync~spin) Scrumby: ${this.session.recordingPhase}`;
      this.item.command = 'scrim.startRecording';
      this.item.tooltip = 'Return to recording setup and progress';
    }
    if (this.session.isRecording) {
      this.item.text = '$(record) Scrumby: Recording';
      this.item.tooltip = 'Open recording controls.';
      this.item.command = 'scrim.startRecording';
      this.item.color = new vscode.ThemeColor('errorForeground');
    }
  }

  public dispose(): void {
    clearInterval(this.ticker);
    for (const d of this.disposables) { d.dispose(); }
    this.item.dispose();
  }
}

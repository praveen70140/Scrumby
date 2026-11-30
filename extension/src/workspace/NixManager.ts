import * as vscode from 'vscode';
import * as path from 'path';
import { configureCourseFolder, requireEnvironment, terminalLaunch } from './CourseEnvironment';

/** Real integrated terminals whose process starts in the selected Nix shell. */
export class NixManager implements vscode.Disposable {
  public async activate(workspacePath: string): Promise<void> {
    if (!vscode.workspace.isTrusted) return;
    try {
      await requireEnvironment(workspacePath);
      const existing = vscode.window.terminals.find(t => !t.exitStatus && t.creationOptions &&
        'env' in t.creationOptions && t.creationOptions.env?.SCRIM_WORKSPACE === workspacePath);
      if (existing) { existing.show(true); return; }
      await configureCourseFolder(workspacePath, `Snapshot ${path.basename(workspacePath)}`);
      const launch = terminalLaunch(workspacePath);
      const terminal = vscode.window.createTerminal({
        name: `Course: ${path.basename(workspacePath)}`,
        cwd: workspacePath,
        shellPath: launch.path,
        shellArgs: launch.args,
        env: { SCRIM_WORKSPACE: workspacePath },
      });
      terminal.show(true);
    } catch (error: any) {
      const action = await vscode.window.showWarningMessage(error.message, 'Retry Course Terminal');
      if (action) await vscode.commands.executeCommand('scrim.openCourseTerminal');
    }
  }

  // Terminals belong to the student and survive extension host restarts.
  public dispose(): void {}
}

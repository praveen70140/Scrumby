import * as vscode from 'vscode';
import * as fs from 'fs/promises';
import { Paths } from '../utils/Paths';

/**
 * Guides the user to VS Code's trust UI before snapshot tooling is used.
 * VS Code owns the trust decision; extensions cannot grant trust silently.
 */
export async function ensureSnapshotParentTrust(): Promise<boolean> {
  if (vscode.workspace.isTrusted) return true;

  const parent = Paths.getWorkspacesDir();
  await fs.mkdir(parent, { recursive: true });
  const choice = await vscode.window.showWarningMessage(
    `Snapshots are stored in ${parent}. Trust this snapshot parent folder in VS Code before using course tooling.`,
    'Manage Workspace Trust'
  );
  if (choice !== 'Manage Workspace Trust') return false;

  await vscode.commands.executeCommand('workbench.action.manageTrust');
  return vscode.workspace.isTrusted;
}

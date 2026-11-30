import * as vscode from 'vscode';
import type { Recorder } from './Recorder';

/** Recheck the recording after prompts: stopping or switching lessons can invalidate it. */
export async function addChallengeHere(getActiveRecorder: () => Pick<Recorder, 'addChallenge'> | undefined): Promise<void> {
  const recorder = getActiveRecorder();
  if (!recorder) {
    const action = await vscode.window.showWarningMessage(
      'Start a recording in this window before adding a challenge. Wait for the red REC timer, then run Add Challenge Here again.',
      'Start Recording'
    );
    if (action === 'Start Recording') await vscode.commands.executeCommand('scrim.startRecording');
    return;
  }
  const prompt = await vscode.window.showInputBox({ prompt: 'Challenge prompt', ignoreFocusOut: true });
  if (!prompt?.trim()) return;
  const testCmd = await vscode.window.showInputBox({
    prompt: 'Test command to verify challenge (leave empty for manual check)',
    placeHolder: 'e.g. go test -count=1 -v .', ignoreFocusOut: true,
  });
  if (testCmd === undefined) return;
  const hint = await vscode.window.showInputBox({ prompt: 'Optional hint (leave empty for none)', ignoreFocusOut: true });
  if (hint === undefined) return;
  const skipChoice = await vscode.window.showQuickPick(['No, require completion', 'Yes, allow skipping'], {
    placeHolder: 'Can students skip this challenge?', ignoreFocusOut: true,
  });
  if (skipChoice === undefined) return;
  if (getActiveRecorder() !== recorder) {
    await vscode.window.showWarningMessage('The recording ended or changed before the challenge was added. Start recording and try again.');
    return;
  }
  recorder.addChallenge('ch-' + Date.now(), prompt.trim(), testCmd.trim(), hint.trim(), skipChoice === 'Yes, allow skipping');
  await vscode.window.showInformationMessage('Challenge added at the current recording time. Continue recording your explanation or solution.');
}

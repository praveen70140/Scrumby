import * as vscode from 'vscode';
import { ExperiencePanel } from './ExperiencePanel';
import { experienceDocument } from './Html';

export class Sidebar implements vscode.WebviewViewProvider, vscode.Disposable {
  private view?: vscode.WebviewView;
  private listener: vscode.Disposable;
  private sending = false;
  constructor(private context: vscode.ExtensionContext, private experience: ExperiencePanel) {
    this.listener = experience.onDidChange(() => { void this.update(); });
  }
  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [this.context.extensionUri] };
    view.webview.html = experienceDocument(view.webview, this.context.extensionUri, true);
    const messages = view.webview.onDidReceiveMessage(async message => {
      try {
        if (message.type === 'ready') { await this.experience.refresh(); await this.update(); }
        if (message.type === 'dev-switch') await this.experience.switchDevelopmentAccount(message.userId);
        if (message.type === 'navigate') await this.experience.show(message.route);
        const commands: Record<string, string> = { login: 'scrim.login', register: 'scrim.register', player: 'scrim.returnToLesson' };
        if (message.type === 'action' && commands[message.action]) await vscode.commands.executeCommand(commands[message.action]);
      } catch (error: any) { view.webview.postMessage({ type: 'error', message: error.message }); }
    });
    view.onDidDispose(() => { messages.dispose(); this.view = undefined; });
    void this.update();
  }
  private async update(): Promise<void> {
    if (!this.view || this.sending) return;
    this.sending = true;
    try { const profile = await this.experience.identity(); this.view?.webview.postMessage({ type: 'state', profile, status: this.experience.status(), route: this.experience.currentRoute(), development: await this.experience.developmentAccounts() }); }
    catch (error: any) { this.view?.webview.postMessage({ type: 'error', message: error.message }); }
    finally { this.sending = false; }
  }
  dispose(): void { this.listener.dispose(); }
}

import * as vscode from 'vscode';
import { ApiClient } from '../api/ApiClient';
import { Auth } from '../api/Auth';
import { accountCard, accountDocument, escapeHtml } from './AccountHtml';

export class MyAccountViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private generation = 0;
  private readonly authListener: vscode.Disposable;

  constructor(private readonly api: ApiClient, private readonly auth: Auth) {
    this.authListener = auth.onDidChange(() => { void this.refresh(); });
  }

  public resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [] };
    const messages = view.webview.onDidReceiveMessage(async message => {
      if (!message || typeof message !== 'object') return;
      try {
        if (message.type === 'manage') await vscode.commands.executeCommand('scrim.manageAccount');
        if (message.type === 'logout') await vscode.commands.executeCommand('scrim.logout');
        if (message.type === 'retry') await this.refresh();
      } catch (error) {
        void vscode.window.showErrorMessage(error instanceof Error ? error.message : 'Unable to complete the account action.');
      }
    });
    const visibility = view.onDidChangeVisibility(() => { if (view.visible) void this.refresh(); });
    view.onDidDispose(() => {
      messages.dispose();
      visibility.dispose();
      if (this.view === view) { this.view = undefined; this.generation++; }
    });
    void this.refresh();
  }

  public async refresh(): Promise<void> {
    const view = this.view;
    if (!view) return;
    const generation = ++this.generation;
    view.webview.html = this.html('<p class="hint" role="status">Loading your account…</p>');
    try {
      const token = await this.auth.getToken();
      if (!token) {
        if (generation === this.generation) view.webview.html = this.html('<p class="hint">Please log in to view your account.</p>');
        return;
      }
      const user = await this.api.getAccount();
      if (generation !== this.generation || token !== await this.auth.getToken()) return;
      view.webview.html = this.html(`${accountCard(user)}<div class="actions">
        <button id="manage">Manage Account</button><button id="logout" class="secondary">Log Out</button>
      </div>`);
    } catch (error) {
      if (generation !== this.generation) return;
      const message = error instanceof Error ? error.message : 'Unable to load your account.';
      view.webview.html = this.html(`<p class="message error" role="alert">${escapeHtml(message)}</p><div class="actions"><button id="retry">Try Again</button><button id="logout" class="secondary">Log Out</button></div>`);
    }
  }

  private html(body: string): string {
    return accountDocument('My Account', `<main>${body}</main>`, `
      const vscode = acquireVsCodeApi();
      for (const type of ['manage', 'logout', 'retry']) {
        document.getElementById(type)?.addEventListener('click', () => vscode.postMessage({ type }));
      }
    `, 'body { font-size: 12px; } main { padding: 6px; } .actions { display: grid; gap: 6px; margin-top: 8px; } button { padding: 6px 10px; }');
  }

  public dispose(): void {
    this.generation++;
    this.authListener.dispose();
  }
}

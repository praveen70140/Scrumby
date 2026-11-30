import * as vscode from 'vscode';
import { AccountProfile, ApiClient } from '../api/ApiClient';
import { Auth } from '../api/Auth';
import { accountCard, accountDocument, escapeHtml } from './AccountHtml';

export class ManageAccountPanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private sessionToken: string | undefined;
  private pending: vscode.WebviewPanel | undefined;
  private readonly authListener: vscode.Disposable;

  constructor(private readonly api: ApiClient, private readonly auth: Auth, private readonly ready: Promise<void>) {
    this.authListener = auth.onDidChange(() => {
      const panel = this.panel;
      if (!panel) return;
      void auth.getToken().then(token => {
        if (this.panel === panel && (!token || token !== this.sessionToken)) panel.dispose();
      }).catch(() => { if (this.panel === panel) panel.dispose(); });
    });
  }

  public async show(): Promise<void> {
    await this.ready;
    const token = await this.auth.getToken();
    if (!token) {
      void vscode.window.showInformationMessage('Please log in to manage your account.');
      return;
    }
    if (this.panel) { this.panel.reveal(vscode.ViewColumn.One); return; }
    const panel = vscode.window.createWebviewPanel('scrim.manageAccount', 'Scrimba: Manage Account', vscode.ViewColumn.One, {
      enableScripts: true, localResourceRoots: [], retainContextWhenHidden: true,
    });
    this.panel = panel;
    this.sessionToken = token;
    const messages = panel.webview.onDidReceiveMessage(message => this.handleMessage(panel, message));
    panel.onDidDispose(() => {
      messages.dispose();
      if (this.panel === panel) this.panel = undefined;
    });
    await this.load(panel, token);
  }

  private async load(panel: vscode.WebviewPanel, token: string): Promise<void> {
    panel.webview.html = accountDocument('Manage Account', '<main><p role="status">Loading your account…</p></main>', '', 'main { padding: 32px; }');
    try {
      const user = await this.api.getAccount();
      if (this.panel !== panel || token !== await this.auth.getToken()) return;
      panel.webview.html = this.html(user);
    } catch (error) {
      if (this.panel !== panel) return;
      panel.webview.html = accountDocument('Manage Account', `<main><h1>Manage Account</h1><p class="message error" role="alert">${escapeHtml(error instanceof Error ? error.message : 'Unable to load your account.')}</p><button id="retry">Try Again</button></main>`, `
        const vscode = acquireVsCodeApi();
        document.getElementById('retry').addEventListener('click', () => vscode.postMessage({ type: 'retry' }));
      `, 'main { max-width: 660px; padding: 32px; margin: auto; }');
    }
  }

  private async handleMessage(panel: vscode.WebviewPanel, message: unknown): Promise<void> {
    if (this.panel !== panel || !message || typeof message !== 'object') return;
    const data = message as Record<string, unknown>;
    const action = data.type;
    if (!['profile', 'password', 'delete', 'retry'].includes(action as string)) return;
    if (this.pending) {
      if (this.pending !== panel) await panel.webview.postMessage({ type: 'result', action, ok: false, message: 'An account request is still in progress. Please try again shortly.' });
      return;
    }
    this.pending = panel;
    try {
      const token = await this.auth.getToken();
      if (!token || token !== this.sessionToken) throw new Error('Your session has changed. Reopen Manage Account to continue.');
      if (action === 'retry') { await this.load(panel, token); return; }
      const text = (key: string) => typeof data[key] === 'string' ? data[key] as string : '';
      const currentPassword = text('currentPassword');
      const errors: Record<string, string> = {};
      if (!currentPassword) errors.currentPassword = 'Enter your current password.';
      const username = text('username').trim();
      const email = text('email').trim();
      const newPassword = text('newPassword');
      if (action === 'profile') {
        if (!/^[A-Za-z0-9_]{3,30}$/.test(username)) errors.username = 'Use 3–30 letters, numbers, or underscores.';
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) errors.email = 'Enter a valid email address.';
      }
      if (action === 'password') {
        if (newPassword.length < 8 || Buffer.byteLength(newPassword, 'utf8') > 72) errors.newPassword = 'Use at least 8 characters and no more than 72 UTF-8 bytes.';
        if (newPassword !== text('confirmPassword')) errors.confirmPassword = 'Passwords do not match.';
      }
      if (action === 'delete' && text('confirmation') !== 'DELETE') errors.confirmation = 'Type DELETE to confirm.';
      if (Object.keys(errors).length) {
        await panel.webview.postMessage({ type: 'result', action, ok: false, errors, message: 'Please check the highlighted fields.' });
        return;
      }
      if (action === 'delete') {
        const result = await this.api.deleteAccount(currentPassword);
        if (!result?.success) throw new Error('The server did not confirm account deletion. Please try again.');
        if (token === await this.auth.getToken()) await this.auth.clearToken();
        if (this.panel === panel) panel.dispose();
        void vscode.window.showInformationMessage('Your Scrimba account has been deleted.');
      } else {
        const result = await this.api.updateAccount(action === 'profile' ? { username, email, currentPassword } : { newPassword, currentPassword });
        if (!result?.token || !result.user) throw new Error('The server did not return your updated account. Please try again.');
        // A response from an old session must never sign an account back in.
        if (token !== await this.auth.getToken()) return;
        this.sessionToken = result.token;
        await this.auth.setToken(result.token);
        if (this.panel === panel) await panel.webview.postMessage({ type: 'result', action, ok: true, user: result.user, message: action === 'password' ? 'Password changed.' : 'Account details saved.' });
      }
    } catch (error) {
      if (this.panel === panel) await panel.webview.postMessage({ type: 'result', action, ok: false, message: error instanceof Error ? error.message : 'Unable to complete this request. Please try again.' });
    } finally {
      this.pending = undefined;
    }
  }

  public dispose(): void {
    this.authListener.dispose();
    this.panel?.dispose();
  }

  private html(user: AccountProfile): string {
    const field = (form: string, name: string, label: string, type = 'password', value = '', attributes = '') => `
      <div class="field"><label for="${form}-${name}">${label}</label>
      <input id="${form}-${name}" name="${name}" type="${type}" value="${escapeHtml(value)}" required aria-describedby="${form}-${name}-error" ${attributes}>
      <p class="field-error" id="${form}-${name}-error"></p></div>`;
    const currentPassword = (form: string) => field(form, 'currentPassword', 'Current password', 'password', '', 'autocomplete="current-password"');
    const status = (form: string) => `<p id="${form}-status" class="message" role="status" tabindex="-1" hidden></p>`;
    return accountDocument('Manage Account', `<main><h1>Manage Account</h1><p class="hint">Update your details and keep your account secure.</p>
      ${accountCard(user)}
      <section><h2>Account details</h2><form id="profile" novalidate>
        ${status('profile')}
        ${field('profile', 'username', 'Username', 'text', user.username, 'autocomplete="username" minlength="3" maxlength="30"')}
        ${field('profile', 'email', 'Email', 'email', user.email, 'autocomplete="email" maxlength="254"')}
        ${currentPassword('profile')}
        <button type="submit">Save Changes</button>
      </form></section>
      <section><h2>Change password</h2><p class="hint">Use at least 8 characters and no more than 72 UTF-8 bytes.</p><form id="password" novalidate>
        ${status('password')}${currentPassword('password')}
        ${field('password', 'newPassword', 'New password', 'password', '', 'autocomplete="new-password" minlength="8"')}
        ${field('password', 'confirmPassword', 'Confirm new password', 'password', '', 'autocomplete="new-password"')}
        <button type="submit">Change Password</button>
      </form></section>
      <section class="danger"><h2>Delete account</h2>
        <p class="hint">This permanently deletes your account, enrollments, and learning progress.${user.role === 'teacher' ? ' Your courses and lessons, including student enrollments and progress on those courses, will also be deleted.' : ''} This cannot be undone.</p>
        <form id="delete" novalidate>${status('delete')}${currentPassword('delete')}
        ${field('delete', 'confirmation', 'Type DELETE to confirm', 'text', '', 'autocomplete="off"')}
        <button type="submit" class="delete-button">Delete Account</button>
      </form></section>
    </main>`, `
      const vscode = acquireVsCodeApi();
      let busy = false;
      const forms = [...document.querySelectorAll('form')];
      function setBusy(value) {
        busy = value;
        document.querySelectorAll('button[type="submit"]').forEach(button => { button.disabled = value; });
        forms.forEach(form => form.setAttribute('aria-busy', String(value)));
      }
      function status(form, ok, message, errors = {}) {
        form.querySelectorAll('.field-error').forEach(node => { node.textContent = ''; });
        form.querySelectorAll('input').forEach(input => input.removeAttribute('aria-invalid'));
        for (const [name, text] of Object.entries(errors)) {
          const input = document.getElementById(form.id + '-' + name);
          const target = document.getElementById(form.id + '-' + name + '-error');
          if (input) input.setAttribute('aria-invalid', 'true');
          if (target) target.textContent = text;
        }
        const node = document.getElementById(form.id + '-status');
        node.hidden = !message;
        node.textContent = message;
        node.className = ok ? 'message' : 'message error';
        const first = form.querySelector('[aria-invalid="true"]');
        if (first) first.focus();
        else if (message) node.focus();
      }
      forms.forEach(form => form.addEventListener('submit', event => {
        event.preventDefault();
        if (busy) return;
        const data = Object.fromEntries(new FormData(form));
        const errors = {};
        if (!data.currentPassword) errors.currentPassword = 'Enter your current password.';
        if (form.id === 'profile') {
          data.username = data.username.trim(); data.email = data.email.trim();
          if (!/^[A-Za-z0-9_]{3,30}$/.test(data.username)) errors.username = 'Use 3–30 letters, numbers, or underscores.';
          if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(data.email) || data.email.length > 254) errors.email = 'Enter a valid email address.';
        }
        if (form.id === 'password') {
          if (data.newPassword.length < 8 || new TextEncoder().encode(data.newPassword).length > 72) errors.newPassword = 'Use at least 8 characters and no more than 72 UTF-8 bytes.';
          if (data.newPassword !== data.confirmPassword) errors.confirmPassword = 'Passwords do not match.';
        }
        if (form.id === 'delete' && data.confirmation !== 'DELETE') errors.confirmation = 'Type DELETE to confirm.';
        if (Object.keys(errors).length) { status(form, false, 'Please check the highlighted fields.', errors); return; }
        status(form, true, 'Saving…');
        setBusy(true);
        vscode.postMessage({ ...data, type: form.id });
      }));
      window.addEventListener('message', event => {
        const data = event.data;
        if (!data || data.type !== 'result') return;
        setBusy(false);
        const form = document.getElementById(data.action);
        if (!form) return;
        status(form, data.ok, data.message, data.errors);
        if (data.ok) {
          form.querySelectorAll('input[type="password"]').forEach(input => { input.value = ''; });
          if (data.user) {
            document.querySelector('.identity strong').textContent = data.user.username;
            document.getElementById('profile-username').value = data.user.username;
            document.getElementById('profile-email').value = data.user.email;
          }
        }
      });
    `, `
      main { width: min(100%, 660px); padding: 40px 24px; margin: auto; }
      h1 { font-size: 28px; margin: 0 0 8px; } h2 { font-size: 19px; margin-top: 0; }
      section { margin-top: 28px; padding: 24px 0 0; border-top: 1px solid var(--vscode-widget-border, var(--vscode-descriptionForeground)); }
      .field { margin-bottom: 18px; } .field label { display: block; font-weight: 600; margin-bottom: 8px; }
      input { width: 100%; padding: 10px 12px; border: 1px solid var(--vscode-input-border, var(--vscode-widget-border, transparent)); border-radius: 5px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); }
      .field-error { margin: 5px 0 0; color: var(--vscode-errorForeground); font-size: 12px; line-height: 1.5; }
      .field-error:empty { display: none; } input[aria-invalid="true"] { border-color: var(--vscode-inputValidation-errorBorder); }
      .danger h2 { color: var(--vscode-errorForeground); }
      .delete-button { background: var(--vscode-inputValidation-errorBackground); color: var(--vscode-errorForeground); border-color: var(--vscode-inputValidation-errorBorder); }
      .delete-button:hover { background: var(--vscode-list-hoverBackground); }
      @media (max-width: 480px) { main { padding: 28px 18px; } form button { width: 100%; } }
    `);
  }
}

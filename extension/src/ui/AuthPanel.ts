import * as vscode from 'vscode';
import { randomBytes } from 'crypto';
import { ApiClient } from '../api/ApiClient';
import { Auth } from '../api/Auth';

type AuthMode = 'signup' | 'login';

/** Account forms communicate with the backend through the extension host only. */
export class AuthPanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private mode: AuthMode = 'login';
  private submitting: vscode.WebviewPanel | undefined;

  constructor(
    private readonly api: ApiClient,
    private readonly auth: Auth,
    private readonly ready: Promise<void>
  ) {}

  public show(mode: AuthMode): void {
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.One);
      if (this.submitting || this.mode === mode) return;
    } else {
      const panel = vscode.window.createWebviewPanel('scrim.account', 'Scrumby', vscode.ViewColumn.One, {
        enableScripts: true,
        localResourceRoots: [],
        retainContextWhenHidden: false,
      });
      this.panel = panel;
      const messages = panel.webview.onDidReceiveMessage(message => this.handleMessage(panel, message));
      panel.onDidDispose(() => {
        messages.dispose();
        if (this.panel === panel) this.panel = undefined;
      });
    }
    this.mode = mode;
    this.panel.title = mode === 'signup' ? 'Scrumby: Sign Up' : 'Scrumby: Login';
    this.panel.webview.html = this.getHtml(mode);
  }

  private async handleMessage(panel: vscode.WebviewPanel, message: unknown): Promise<void> {
    if (this.panel !== panel || !message || typeof message !== 'object') return;
    if (this.submitting) {
      if (this.submitting !== panel) {
        await panel.webview.postMessage({ type: 'error', errors: {}, message: 'An account request is still in progress. Please wait, then try again.' });
      }
      return;
    }
    const data = message as Record<string, unknown>;
    if (data.type === 'switch') {
      this.show(this.mode === 'signup' ? 'login' : 'signup');
      return;
    }
    if (data.type !== 'submit') return;
    const mode = this.mode;
    const errors: Record<string, string> = {};
    const text = (key: string) => typeof data[key] === 'string' ? data[key] as string : '';
    const password = text('password');
    const email = text('email').trim();
    const username = text('username').trim();
    const identifier = text('identifier').trim();
    const role = text('role');
    if (!password) errors.password = 'Enter your password.';
    if (mode === 'signup') {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) errors.email = 'Enter a valid email address.';
      if (!/^[A-Za-z0-9_]{3,30}$/.test(username)) errors.username = 'Use 3–30 letters, numbers, or underscores.';
      if (password.length < 8 || Buffer.byteLength(password, 'utf8') > 72) errors.password = 'Use at least 8 characters and no more than 72 UTF-8 bytes.';
      if (password !== text('confirmPassword')) errors.confirmPassword = 'Passwords do not match.';
      if (role !== 'student' && role !== 'teacher') errors.role = 'Choose Student or Teacher.';
    } else if (!identifier || identifier.length > 254) {
      errors.identifier = 'Enter your email or username.';
    }
    if (Object.keys(errors).length) {
      await panel.webview.postMessage({ type: 'error', errors, message: 'Please check the highlighted fields.' });
      return;
    }

    this.submitting = panel;
    try {
      await this.ready;
      const result = mode === 'signup'
        ? await this.api.register(email, username, password, role as 'student' | 'teacher')
        : await this.api.login(identifier, password);
      if (!result?.token) throw new Error('The server did not return a session. Please try again.');
      await this.auth.setToken(result.token);
      this.panel?.dispose();
      void vscode.window.showInformationMessage(mode === 'signup' ? 'Your Scrumby account is ready.' : 'Welcome back to Scrumby!');
    } catch (error) {
      if (this.panel === panel) {
        await panel.webview.postMessage({
          type: 'error', errors: {},
          message: error instanceof Error ? error.message : 'Unable to connect. Please try again.',
        });
      }
    } finally {
      this.submitting = undefined;
    }
  }

  public dispose(): void {
    this.panel?.dispose();
  }

  private getHtml(mode: AuthMode): string {
    const signup = mode === 'signup';
    const nonce = randomBytes(18).toString('base64');
    const field = (name: string, label: string, type: string, autocomplete: string, attributes = '') => `
      <div class="field">
        <label for="${name}">${label}</label>
        <input id="${name}" name="${name}" type="${type}" autocomplete="${autocomplete}" required aria-describedby="${name}-error" ${attributes}>
        ${type === 'password' ? `<button type="button" class="password-toggle" id="${name}-visibility" aria-controls="${name}" aria-pressed="false">Show password</button>` : ''}
        <p class="field-error" id="${name}-error"></p>
      </div>`;
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; form-action 'none'; base-uri 'none';">
  <title>${signup ? 'Sign Up' : 'Login'} | Scrumby</title>
  <style nonce="${nonce}">
    * { box-sizing: border-box; }
    body { margin: 0; color: var(--vscode-foreground); background: var(--vscode-editor-background); font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); }
    main { width: min(100%, 660px); margin: 0 auto; padding: 48px 24px; }
    h1 { font-size: 28px; margin: 0 0 10px; }
    .intro, .hint { color: var(--vscode-descriptionForeground); line-height: 1.6; }
    .intro { margin: 0 0 28px; }
    .field { margin-bottom: 18px; }
    label, legend { font-weight: 600; }
    .field > label { display: block; margin-bottom: 8px; }
    input:not([type="radio"]) { width: 100%; padding: 11px 12px; border: 1px solid var(--vscode-input-border, var(--vscode-widget-border, transparent)); border-radius: 5px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); font: inherit; }
    input:focus-visible, button:focus-visible { outline: 2px solid var(--vscode-focusBorder); outline-offset: 3px; }
    input[aria-invalid="true"] { border-color: var(--vscode-inputValidation-errorBorder); }
    .password-toggle {border:0;background:transparent;color:var(--vscode-textLink-foreground);padding:4px 0;font-size:12px}
    .field-error { color: var(--vscode-errorForeground); font-size: 12px; line-height: 1.5; margin: 5px 0 0; }
    .field-error:empty { display: none; }
    fieldset { padding: 0; margin: 26px 0; border: 0; min-width: 0; }
    legend { padding: 0; font-size: 16px; }
    .hint { font-size: 12px; margin: 8px 0 14px; }
    .cards { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
    .card { cursor: pointer; display: block; height: 100%; padding: 18px; border: 2px solid var(--vscode-widget-border, var(--vscode-descriptionForeground)); border-radius: 8px; background: var(--vscode-sideBar-background); }
    .card:has(input:checked) { border-color: var(--vscode-focusBorder); background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
    .card:focus-within { outline: 2px solid var(--vscode-focusBorder); outline-offset: 3px; }
    .card input { accent-color: var(--vscode-focusBorder); margin: 0 8px 0 0; }
    .card strong { font-size: 16px; }
    .card ul { padding-left: 18px; margin: 14px 0 0; font-weight: 400; line-height: 1.6; }
    .card li + li { margin-top: 8px; }
    .error { margin: 0 0 18px; padding: 12px; border: 1px solid var(--vscode-inputValidation-errorBorder); background: var(--vscode-inputValidation-errorBackground); color: var(--vscode-errorForeground); line-height: 1.5; }
    button { font: inherit; cursor: pointer; border-radius: 5px; }
    #submit { width: 100%; padding: 12px; background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: 1px solid transparent; font-weight: 600; }
    #submit:hover { background: var(--vscode-button-hoverBackground); }
    button:disabled { opacity: .65; cursor: wait; }
    .switch { text-align: center; margin-top: 22px; color: var(--vscode-descriptionForeground); }
    #switch { padding: 2px 4px; border: 0; background: transparent; color: var(--vscode-textLink-foreground); text-decoration: underline; }
    @media (max-width: 480px) { main { padding: 28px 18px; } .cards { grid-template-columns: 1fr; } }
  </style>
</head>
<body>
  <main>
    <h1>${signup ? 'Create your Scrumby account' : 'Welcome back to Scrumby'}</h1>
    <p class="intro">${signup ? 'Choose how you want to use Scrumby and start your journey.' : 'Log in to continue to your courses and workspace.'}</p>
    <form id="account-form" novalidate>
      <div id="form-error" class="error" role="alert" tabindex="-1" hidden></div>
      ${signup
        ? field('email', 'Email', 'email', 'email', 'maxlength="254"') + field('username', 'Username', 'text', 'username', 'minlength="3" maxlength="30" pattern="[A-Za-z0-9_]{3,30}"')
        : field('identifier', 'Email or username', 'text', 'username', 'maxlength="254"')}
      ${field('password', 'Password', 'password', signup ? 'new-password' : 'current-password', signup ? 'minlength="8"' : '')}
      ${signup ? `<p class="hint">Use at least 8 characters. Usernames use 3–30 letters, numbers, or underscores.</p>
      ${field('confirmPassword', 'Confirm password', 'password', 'new-password')}
      <fieldset aria-describedby="role-hint role-error">
        <legend>How would you like to use Scrumby?</legend>
        <p class="hint" id="role-hint">Choose one role for your account.</p>
        <div class="cards">
          <label class="card">
            <input type="radio" name="role" value="student" required checked><strong>Student</strong>
            <ul><li>Browse the course catalog and enroll in courses</li><li>Watch interactive lessons and track your progress</li><li>Practice challenges and save workspace snapshots</li></ul>
          </label>
          <label class="card">
            <input type="radio" name="role" value="teacher" required><strong>Teacher</strong>
            <ul><li>Create and manage your own courses</li><li>Record coding lessons and add challenges</li><li>Publish lessons for students to learn from</li></ul>
          </label>
        </div>
        <p class="field-error" id="role-error"></p>
      </fieldset>` : ''}
      <button type="submit" id="submit">${signup ? 'Sign Up' : 'Login'}</button>
    </form>
    <p class="switch">${signup ? 'Already have an account?' : 'New to Scrumby?'} <button id="switch" type="button">${signup ? 'Login' : 'Sign Up'}</button></p>
  </main>
  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const signup = ${signup};
    const form = document.getElementById('account-form');
    const submit = document.getElementById('submit');
    const switchButton = document.getElementById('switch');
    const errorBox = document.getElementById('form-error');
    for (const name of ['password','confirmPassword']) {
      const toggle = document.getElementById(name + '-visibility');
      if (toggle) toggle.addEventListener('click', () => {
        const input = document.getElementById(name), show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        toggle.textContent = show ? 'Hide password' : 'Show password';
        toggle.setAttribute('aria-pressed', String(show));
      });
    }
    let busy = false;
    function setBusy(value) {
      busy = value;
      submit.disabled = value;
      switchButton.disabled = value;
      form.setAttribute('aria-busy', String(value));
      submit.textContent = value ? (signup ? 'Creating account…' : 'Logging in…') : (signup ? 'Sign Up' : 'Login');
    }
    function showErrors(errors, message) {
      document.querySelectorAll('.field-error').forEach(node => { node.textContent = ''; });
      form.querySelectorAll('input').forEach(input => input.removeAttribute('aria-invalid'));
      for (const [name, text] of Object.entries(errors)) {
        const target = document.getElementById(name + '-error');
        if (target) target.textContent = text;
        const input = document.getElementById(name);
        if (input) input.setAttribute('aria-invalid', 'true');
      }
      errorBox.textContent = message;
      errorBox.hidden = !message;
      const first = form.querySelector('[aria-invalid="true"]');
      if (first) first.focus();
      else if (message) errorBox.focus();
    }
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (busy) return;
      const data = Object.fromEntries(new FormData(form));
      const errors = {};
      if (!data.password) errors.password = 'Enter your password.';
      if (signup) {
        data.email = data.email.trim();
        data.username = data.username.trim();
        if (!/^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(data.email)) errors.email = 'Enter a valid email address.';
        if (!/^[A-Za-z0-9_]{3,30}$/.test(data.username)) errors.username = 'Use 3–30 letters, numbers, or underscores.';
        if (data.password.length < 8 || new TextEncoder().encode(data.password).length > 72) errors.password = 'Use at least 8 characters and no more than 72 UTF-8 bytes.';
        if (data.password !== data.confirmPassword) errors.confirmPassword = 'Passwords do not match.';
        if (!['student', 'teacher'].includes(data.role)) errors.role = 'Choose Student or Teacher.';
      } else if (!data.identifier.trim()) errors.identifier = 'Enter your email or username.';
      showErrors(errors, Object.keys(errors).length ? 'Please check the highlighted fields.' : '');
      if (Object.keys(errors).length) return;
      setBusy(true);
      vscode.postMessage({ ...data, type: 'submit' });
    });
    switchButton.addEventListener('click', () => { if (!busy) vscode.postMessage({ type: 'switch' }); });
    window.addEventListener('message', event => {
      if (event.data.type === 'error') {
        setBusy(false);
        showErrors(event.data.errors || {}, event.data.message || 'Something went wrong. Please try again.');
      }
    });
  </script>
</body>
</html>`;
  }
}

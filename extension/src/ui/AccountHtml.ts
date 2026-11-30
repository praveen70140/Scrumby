import { randomBytes } from 'crypto';
import { AccountProfile } from '../api/ApiClient';

export function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function accountCard(user: AccountProfile): string {
  const teacher = user.role === 'teacher';
  const icon = teacher
    ? '<rect x="3" y="3" width="18" height="13" rx="2"/><path d="M8 21l4-5 4 5M7 8h10M7 11h6"/>'
    : '<path d="M2 9l10-5 10 5-10 5zM6 11v6c4 3 8 3 12 0v-6M22 9v7"/>';
  return `<div class="account-card">
    <div class="avatar" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${icon}</svg></div>
    <div class="identity"><strong>${escapeHtml(user.username)}</strong><span>${escapeHtml(teacher ? 'Teacher' : user.role === 'student' ? 'Student' : user.role)}</span></div>
  </div>`;
}

export function accountDocument(title: string, body: string, script: string, styles = ''): string {
  const nonce = randomBytes(18).toString('base64');
  return `<!DOCTYPE html><html lang="en"><head>
    <meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; form-action 'none'; base-uri 'none';">
    <title>${escapeHtml(title)}</title>
    <style nonce="${nonce}">
      * { box-sizing: border-box; }
      body { margin: 0; font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); color: var(--vscode-foreground); background: transparent; }
      .account-card { display: flex; align-items: center; gap: 8px; padding: 8px; border: 1px solid var(--vscode-widget-border, var(--vscode-descriptionForeground)); border-radius: 6px; background: var(--vscode-sideBar-background); }
      .avatar { width: 32px; height: 32px; flex: 0 0 32px; display: grid; place-items: center; border-radius: 50%; color: var(--vscode-textLink-foreground); background: var(--vscode-textBlockQuote-background); }
      .avatar svg { width: 20px; height: 20px; }
      .identity { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
      .identity strong { overflow-wrap: anywhere; font-size: 13px; }
      .identity span { font-size: 11px; }
      .identity span, .hint { color: var(--vscode-descriptionForeground); }
      .hint { line-height: 1.6; }
      button, input { font: inherit; }
      button { cursor: pointer; padding: 10px 14px; border: 1px solid transparent; border-radius: 5px; background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
      button:hover { background: var(--vscode-button-hoverBackground); }
      button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
      button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
      button:disabled { opacity: .65; cursor: wait; }
      button:focus-visible, input:focus-visible { outline: 2px solid var(--vscode-focusBorder); outline-offset: 3px; }
      .message { line-height: 1.6; padding: 12px; margin: 12px 0; border: 1px solid var(--vscode-widget-border, var(--vscode-descriptionForeground)); }
      .error { color: var(--vscode-errorForeground); border-color: var(--vscode-inputValidation-errorBorder); background: var(--vscode-inputValidation-errorBackground); }
      ${styles}
    </style></head><body>${body}<script nonce="${nonce}">${script}</script></body></html>`;
}

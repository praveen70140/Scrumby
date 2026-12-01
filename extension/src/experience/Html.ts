import * as vscode from 'vscode';
import { randomBytes } from 'crypto';

export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

export function experienceDocument(webview: vscode.Webview, root: vscode.Uri, sidebar = false): string {
  const nonce = randomBytes(18).toString('base64');
  const resource = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(root, 'media', 'experience', name));
  return `<!doctype html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;">
  <link rel="stylesheet" href="${resource('experience.css')}"><title>Scrimba</title></head>
  <body class="${sidebar ? 'sidebar' : ''}"><div id="app"><p role="status">Opening your workspace…</p></div>
  <script nonce="${nonce}" src="${resource(sidebar ? 'sidebar.js' : 'experience.js')}"></script></body></html>`;
}

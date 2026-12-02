import * as vscode from 'vscode';
import { randomBytes } from 'crypto';
import { ScrimSession } from '../core/ScrimSession';
import { escapeHtml } from '../experience/Html';

export class BrowserPreviewPanel implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private url = '';
  constructor(private context: vscode.ExtensionContext, private session: ScrimSession) {}
  showLive(value: string): void {
    const parsed = new URL(value);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('Use an HTTP or HTTPS preview URL without credentials.');
    this.url = parsed.href;
    if (!this.panel) {
      this.panel = vscode.window.createWebviewPanel('scrumbyBrowser', 'App preview', vscode.ViewColumn.Beside, { enableScripts: true, retainContextWhenHidden: true });
      this.panel.webview.onDidReceiveMessage(async message => {
        if (message?.type === 'external') await vscode.env.openExternal(vscode.Uri.parse(this.url));
        if (message?.type === 'navigate' && typeof message.url === 'string') {
          try { this.showLive(message.url); } catch (error: any) { this.panel?.webview.postMessage({ type: 'error', message: error.message }); }
        }
        if (message?.type === 'terminal') await vscode.commands.executeCommand('scrim.openCourseTerminal');
      });
      this.panel.onDidDispose(() => { this.panel = undefined; });
    }
    const nonce = randomBytes(18).toString('base64');
    this.panel.webview.html = `<!doctype html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src ${escapeHtml(parsed.origin)}; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';"><style>
      body{padding:0;margin:0;font:13px var(--vscode-font-family);color:var(--vscode-foreground);background:var(--vscode-editor-background);display:flex;flex-direction:column;height:100vh}form{display:flex;gap:8px;padding:10px;flex-wrap:wrap}input{flex:1;min-width:140px;padding:6px;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border)}button{padding:6px 10px;border:0;background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground);cursor:pointer}iframe{width:100%;border:0;flex:1;background:white}p{padding:0 12px;font-size:12px;color:var(--vscode-descriptionForeground)}button:focus-visible,input:focus-visible{outline:2px solid var(--vscode-focusBorder);outline-offset:2px}[hidden]{display:none!important}
      </style></head><body><form id="address"><label for="url" hidden>Preview URL</label><input id="url" type="url" value="${escapeHtml(this.url)}" aria-label="Preview URL" required><button type="submit">Go</button><button type="button" id="refresh">Refresh</button><button type="button" id="external">Open in browser</button></form><p id="status" role="status">Loading app preview…</p><p>If the preview stays blank, the server may be unavailable or the page may block embedding. <button id="terminal">Open course terminal</button></p><iframe id="frame" title="Live application preview" src="${escapeHtml(this.url)}"></iframe><script nonce="${nonce}">
      const vscode=acquireVsCodeApi(),frame=document.getElementById('frame'),status=document.getElementById('status');
      document.getElementById('address').onsubmit=e=>{e.preventDefault();vscode.postMessage({type:'navigate',url:document.getElementById('url').value});};
      document.getElementById('refresh').onclick=()=>{status.textContent='Reloading app preview…';frame.src=frame.src;};
      document.getElementById('external').onclick=()=>vscode.postMessage({type:'external'});
      document.getElementById('terminal').onclick=()=>vscode.postMessage({type:'terminal'});
      frame.onload=()=>{status.textContent='Preview frame loaded. If content is unavailable, open it in your browser.';};
      frame.onerror=()=>{status.textContent='Could not load this app. Check the server and URL, or open it in your browser.';};
      window.addEventListener('message',e=>{if(e.data.type==='error')status.textContent=e.data.message;});
      </script></body></html>`;
    this.panel.reveal(undefined, true);
  }
  showRecordedVideo(): void { void vscode.commands.executeCommand('scrim.returnToLesson'); }
  dispose(): void { this.panel?.dispose(); }
}

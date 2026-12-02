import * as vscode from 'vscode';
import { ScrimSession } from '../core/ScrimSession';
import { Player } from '../player/Player';
import * as path from 'path';
import * as fs from 'fs/promises';
import { Paths } from '../utils/Paths';
import { escapeHtml } from '../experience/Html';
import { LocalServer } from '../player/LocalServer';

export class PlayerPanel {
  private panel: vscode.WebviewPanel | undefined;
  private server: LocalServer;
  private challenge: any;
  private shownLesson?: string;
  private canAddChallenges = false;

  constructor(
    private context: vscode.ExtensionContext,
    private session: ScrimSession,
    private player: Player
  ) {
    this.server = new LocalServer();
  }

  public async show(lessonDir: string, reload = false): Promise<void> {
    try { this.canAddChallenges = (await vscode.commands.executeCommand<string>('getContextKeyValue', 'scrim.userRole')) === 'teacher'; }
    catch { this.canAddChallenges = false; }
    if (!reload && this.panel && this.shownLesson === lessonDir) {
      this.panel.webview.postMessage({ command: 'context', workspace: this.session.activeFork?.label, originMs: this.session.activeFork?.timestampMs, state: this.session.playerState });
      this.panel.reveal(vscode.ViewColumn.Two, true);
      return;
    }
    this.shownLesson = lessonDir;
    const port = await this.server.start(lessonDir);

    let forks: any[] = [];
    try {
      const forksDir = Paths.getForksDir(this.session.lessonMeta.id);
      const forkDirs = await fs.readdir(forksDir, { withFileTypes: true });
      for (const f of forkDirs) {
        if (f.isDirectory()) {
          try {
            const meta = JSON.parse(await fs.readFile(path.join(forksDir, f.name, '.fork-meta.json'), 'utf-8'));
            if (typeof meta.timestamp_ms === 'number' && Number.isFinite(meta.timestamp_ms)) {
              forks.push({ id: f.name, t: meta.timestamp_ms, label: meta.label || f.name });
            }
          } catch {}
        }
      }
    } catch {}

    if (this.panel) {
      this.panel.title = this.session.lessonMeta.title || 'Lesson';
      this.panel.webview.html = this.getHtml(port, lessonDir, forks);
      this.panel.reveal(vscode.ViewColumn.Two);
      return;
    }

    this.panel = vscode.window.createWebviewPanel(
      'scrumbyPlayer',
      this.session.lessonMeta.title || 'Lesson',
      vscode.ViewColumn.Two,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.file(this.context.extensionPath),
          vscode.Uri.file(lessonDir)
        ]
      }
    );

    this.panel.webview.html = this.getHtml(port, lessonDir, forks);

    this.panel.webview.onDidReceiveMessage((message) => {
      switch (message.command) {
        case 'ready':
          this.seekVideo(this.session.currentTimeMs);
          this.showChallenge(this.challenge);
          if (this.session.playerState === 'PLAYING') this.playVideo();
          else this.pauseVideo();
          break;
        case 'checkChallenge': void this.player.checkChallenge().catch(e => vscode.window.showErrorMessage(e.message)); break;
        case 'addChallenge':
          this.player.pause();
          if (Number.isFinite(message.timeMs)) this.session.currentTimeMs = Number(message.timeMs);
          void vscode.commands.executeCommand('scrim.addChallenge', Number.isFinite(message.timeMs) ? Number(message.timeMs) : undefined).then(undefined, error => vscode.window.showErrorMessage(error?.message ?? String(error)));
          break;
        case 'completeChallenge': void this.player.completeChallenge().catch(e => vscode.window.showErrorMessage(e.message)); break;
        case 'skipChallenge': void this.player.completeChallenge(true).catch(e => vscode.window.showErrorMessage(e.message)); break;
        case 'play': this.player.play(); break;
        case 'pause': this.player.pause(); break;
        case 'seek': this.player.seekTo(message.timeMs); break;
        case 'fork':
          this.session.currentTimeMs = message.timeMs;
          void this.player.fork().catch(error => vscode.window.showErrorMessage(`Could not create workspace snapshot: ${error?.message ?? error}`));
          break;
        case 'timeupdate':
          this.player.updateTime(message.timeMs);
          break;
        case 'ended': this.player.pause(); break;
        case 'completeLesson': case 'nextLesson':
          void vscode.commands.executeCommand('scrim.markComplete', this.session.lessonMeta.courseId, this.session.lessonMeta.id, message.command === 'nextLesson')
            .then(() => this.panel?.webview.postMessage({ command: 'lessonCompleted' }), error => this.panel?.webview.postMessage({ command: 'operationError', message: error.message }));
          break;
        case 'home': void vscode.commands.executeCommand('scrim.home'); break;
        case 'terminal': void vscode.commands.executeCommand('scrim.openCourseTerminal'); break;
        case 'continueChallenge': this.player.play(); this.panel?.webview.postMessage({ command: 'dismissChallengeResult' }); break;
        case 'openFork': {
          if (typeof message.forkId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(message.forkId)) return;
          const forkPath = path.join(Paths.getForksDir(this.session.lessonMeta.id), message.forkId);
          void vscode.commands.executeCommand('scrim.openFork', vscode.Uri.file(forkPath)).then(undefined, e => vscode.window.showErrorMessage(`Could not open snapshot: ${e.message}`));
          break;
        }
      }
    });

    this.panel.onDidDispose(() => {
      this.panel = undefined;
      this.shownLesson = undefined;
      this.server.stop();
    });
  }

  public showChallenge(challenge: any): void {
    this.challenge = challenge;
    this.panel?.webview.postMessage({ command: 'challenge', challenge });
  }

  public showChallengeResult(passed: boolean, output: string, category?: string): void {
    this.panel?.webview.postMessage({ command: 'challengeResult', passed, output, category });
  }

  public showChallengeCompletion(skipped = false): void {
    this.panel?.webview.postMessage({ command: 'challengeCompleted', skipped });
  }
  public showChecking(checking: boolean): void { this.panel?.webview.postMessage({ command: 'checking', checking }); }

  public addWorkspaceSnapshot(snapshot: { id: string; t: number; label: string }): void {
    this.panel?.webview.postMessage({ command: 'workspaceSnapshotCreated', snapshot });
  }

  public dispose(): void {
    this.panel?.dispose();
    this.server.stop();
  }

  public playVideo(): void {
    if (this.panel) this.panel.webview.postMessage({ command: 'play', state: this.session.playerState });
  }

  public pauseVideo(): void {
    if (this.panel) this.panel.webview.postMessage({ command: 'pause' });
  }

  public seekVideo(timeMs: number): void {
    if (this.panel) this.panel.webview.postMessage({ command: 'seek', timeMs });
  }

  private getHtml(port: number, lessonDir: string, forks: any[]): string {
    const videoUri = `http://127.0.0.1:${port}/screen.mp4?t=${Date.now()}`;
    const audioUri = `http://127.0.0.1:${port}/audio.ogg?t=${Date.now()}`;
    const webcamUri = `http://127.0.0.1:${port}/webcam.mp4?t=${Date.now()}`;
    const cspSource = this.panel!.webview.cspSource;

    const challenges = this.session.events.filter(e => e.type === 'challenge');

    const duration = this.session.lessonMeta.durationMs || 100000;
    const startTimeMs = this.session.lessonMeta.screenStartMs || 0;

    const serializeForInlineScript = (value: unknown): string =>
      JSON.stringify(value)
        .replace(/</g, '\\u003c')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');

    return `
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; media-src http://127.0.0.1:${port} ${cspSource} https: vscode-webview-resource: blob: data:; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
        <style>
          :root { --accent: var(--vscode-progressBar-background, #7c75e8); --bg: #111; --panel: var(--vscode-editorWidget-background); --fg: var(--vscode-foreground); }
          body { font-family: var(--vscode-font-family); color: var(--fg); padding: 0; margin: 0; background: black; display: flex; flex-direction: column; height: 100vh; overflow: auto; }
          .video-container { flex: 1; min-height: 160px; display: flex; align-items: center; justify-content: center; background: var(--bg); position: relative; }
          video#vid { width: 100%; height: 100%; object-fit: contain; outline: none; }
          video#webcam { max-width: 25%; max-height: 28%; position: absolute; bottom: 80px; right: 20px; width: 240px; border-radius: 8px; box-shadow: 0 4px 12px rgba(0,0,0,0.5); z-index: 10; background: #000; pointer-events: none; }
          audio { display: none; }
          #challengePanel, #challengeResult { flex-shrink: 0; max-height: 30vh; overflow: auto; margin: 0; }
          #challengePanel button { padding: 6px 10px; margin: 6px 6px 0 0; border: 0; background: var(--vscode-button-background); color: var(--vscode-button-foreground); cursor: pointer; }
          #challengePanel p { white-space: pre-wrap; }


          /* Controls Overlay */
          .controls-overlay { position: absolute; bottom: 0; left: 0; right: 0; background: linear-gradient(transparent, rgba(0,0,0,0.85)); padding: 10px 20px; opacity: 1; transition: opacity 0.3s; display: flex; flex-direction: column; gap: 8px; z-index: 20; }
          .video-container:hover .controls-overlay, .controls-overlay.active { opacity: 1; }

          /* Timeline */
          .timeline-wrapper { position: relative; height: 20px; display: flex; align-items: center; cursor: pointer; }
          .timeline-track { position: relative; width: 100%; height: 4px; background: rgba(255,255,255,0.2); border-radius: 2px; transition: height 0.1s; }
          .timeline-wrapper:hover .timeline-track { height: 6px; }
          .timeline-progress { position: absolute; left: 0; top: 0; height: 100%; background: var(--accent); border-radius: 2px; pointer-events: none; }
          .timeline-thumb { position: absolute; top: 50%; width: 12px; height: 12px; background: var(--accent); border-radius: 50%; transform: translate(-50%, -50%); pointer-events: none; display: none; }
          .timeline-wrapper:hover .timeline-thumb { display: block; }

          /* Markers */
          .marker { position: absolute; top: 50%; transform: translate(-50%, -50%); cursor: pointer; z-index: 2; }
          .marker.challenge { width: 8px; height: 8px; background: #FFD700; transform: translate(-50%, -50%) rotate(45deg); }
          .marker.fork { width: 10px; height: 10px; background: #b56cff; border: 2px solid #fff; border-radius: 50%; box-shadow: 0 0 0 2px rgba(181,108,255,0.35), 0 0 8px rgba(181,108,255,0.8); z-index: 4; }
          .marker.fork:hover { transform: translate(-50%, -50%) scale(1.3); }

          /* Tooltip */
          .tooltip { position: absolute; bottom: 100%; margin-bottom: 8px; left: 50%; transform: translateX(-50%); background: rgba(0,0,0,0.9); color: #fff; padding: 6px 10px; border-radius: 4px; font-size: 12px; white-space: nowrap; pointer-events: none; opacity: 0; transition: opacity 0.2s; border: 1px solid rgba(255,255,255,0.1); z-index: 10; display: flex; flex-direction: column; align-items: center; gap: 6px; }
          .tooltip::after { content: ''; position: absolute; top: 100%; left: 0; right: 0; height: 12px; background: transparent; }
          .marker:hover .tooltip, .tooltip:hover { opacity: 1; pointer-events: auto; }

          /* Control Buttons */
          .controls-row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
          .controls-left, .controls-right { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

          .btn { background: none; border: none; color: white; cursor: pointer; padding: 4px; display: flex; align-items: center; justify-content: center; opacity: 0.85; transition: opacity 0.2s, color 0.2s; }
          .btn:hover { opacity: 1; color: var(--accent); }
          .btn svg { width: 22px; height: 22px; fill: currentColor; }

          .time-display { font-size: 13px; font-variant-numeric: tabular-nums; opacity: 0.9; margin-left: 5px; }

          .speed-select { background: transparent; color: white; border: none; font-size: 13px; cursor: pointer; opacity: 0.85; font-weight: 500; }
          .speed-select option { background: #222; color: white; }
          .speed-select:hover { opacity: 1; color: var(--accent); }

          .volume-group { display: flex; align-items: center; gap: 5px; }
          .volume-slider { width: 60px; opacity: 1; transition: width 0.2s, opacity 0.2s; overflow: hidden; display: flex; align-items: center; }
          .volume-group:hover .volume-slider { width: 60px; opacity: 1; }
          .volume-slider input { width: 100%; margin: 0; cursor: pointer; accent-color: white; }

          /* Central Play Icon Overlay */
          .center-play { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%) scale(1.5); width: 60px; height: 60px; background: rgba(0,0,0,0.5); border-radius: 50%; display: flex; align-items: center; justify-content: center; pointer-events: none; opacity: 0; transition: opacity 0.2s, transform 0.2s; color: white; }
          .center-play.animating { opacity: 1; transform: translate(-50%, -50%) scale(2); transition: opacity 0s, transform 0s; }
          .center-play svg { width: 32px; height: 32px; fill: currentColor; margin-left: 4px; }
          .lesson-header {display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 16px;background:var(--vscode-editor-background);flex-shrink:0}
          .lesson-header small{font-size:10px;letter-spacing:1.5px;color:var(--vscode-descriptionForeground)}.lesson-header h1{font-size:15px;margin:2px 0;font-weight:600}
          .workspace-context,.player-notice,.lesson-outline{padding:12px 16px;background:var(--vscode-editorWidget-background);flex-shrink:0;max-height:35vh;overflow:auto;color:var(--vscode-foreground)}
          .workspace-context p,.player-notice p{margin:4px 0 8px;color:var(--vscode-descriptionForeground);font-size:12px}
          body>section button,header button,.workspace-context button,.lesson-outline button{background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:0;border-radius:4px;padding:6px 10px;cursor:pointer;margin:4px 6px 0 0}
          button:focus-visible,select:focus-visible,input:focus-visible,summary:focus-visible{outline:2px solid var(--vscode-focusBorder);outline-offset:2px}
          button:disabled{opacity:.5;cursor:wait}#accessibleSeek{position:absolute;width:1px;height:1px;opacity:0;pointer-events:none;overflow:hidden}.video-container{min-height:200px}.lesson-outline summary{cursor:pointer}.lesson-outline button{display:block;background:transparent;color:var(--vscode-textLink-foreground);text-align:left}.player-notice pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px} [hidden]{display:none!important}
          @media(max-width:450px){.controls-overlay{padding:8px}.controls-left,.controls-right{gap:5px}.btn svg{width:18px;height:18px}.time-display{font-size:11px}video#webcam{bottom:120px;right:10px}.volume-group{display:none}}
          @media(prefers-reduced-motion:reduce){*{transition:none!important;animation:none!important}}
        </style>
      </head>
      <body>
        <header class="lesson-header"><div><small>LESSON</small><h1>${escapeHtml(this.session.lessonMeta.title || 'Coding lesson')}</h1></div><button onclick="vscode.postMessage({command:'home'})">Library</button></header>
        <div class="workspace-context" id="workspaceContext" ${this.session.activeFork ? '' : 'hidden'}><strong id="workspaceName">${escapeHtml(this.session.activeFork?.label)}</strong><span id="workspaceOrigin"> · Code from ${ScrimSession.formatTime(Math.max(0, (this.session.activeFork?.timestampMs ?? startTimeMs) - startTimeMs))}</span><p>Your edits stay in this workspace while you watch.</p><button onclick="vscode.postMessage({command:'terminal'})">Open course terminal</button></div>
        <div id="playerError" class="player-notice" role="alert" hidden></div>
        <div class="video-container" id="videoContainer">
          <video id="vid" src="${videoUri}"></video>
          <video id="webcam" ${this.session.lessonMeta.hasWebcam ? `src="${webcamUri}"` : 'hidden'} muted playsinline></video>
          <audio id="audio" ${this.session.lessonMeta.hasAudio ? `src="${audioUri}"` : ''}></audio>

          <div class="center-play" id="centerPlay">
            <svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>
          </div>

          <div class="controls-overlay" id="controlsOverlay">
            <div class="timeline-wrapper" aria-hidden="true" id="timeline" onclick="seek(event)">
              <div class="timeline-track" id="timelineTrack">
                <div class="timeline-progress" id="progress"></div>
                <div class="timeline-thumb" id="thumb"></div>
                <!-- Markers get injected here -->
              </div>
            </div>

            <input id="accessibleSeek" type="range" min="0" max="${duration}" value="0" step="1000" aria-label="Seek in lesson" oninput="seekToTime(Number(this.value))">
            <div class="controls-row">
              <div class="controls-left">
                <button class="btn" id="playBtn" onclick="togglePlay()" aria-label="Play or pause (Space)" title="Play/Pause (Space)">
                  <svg id="playIcon" viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>
                  <svg id="pauseIcon" viewBox="0 0 24 24" style="display:none;"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>
                </button>

                <button class="btn" onclick="seekToTime(vid.currentTime*1000-5000)" aria-label="Back five seconds" title="Back five seconds">−5s</button>
                <button class="btn" onclick="seekToTime(vid.currentTime*1000+5000)" aria-label="Forward five seconds" title="Forward five seconds">+5s</button>
                <div class="volume-group">
                  <button class="btn" onclick="toggleMute()" aria-label="Mute or unmute" title="Mute/Unmute">
                    <svg id="volOnIcon" viewBox="0 0 24 24"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>
                    <svg id="volOffIcon" viewBox="0 0 24 24" style="display:none;"><path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"/></svg>
                  </button>
                  <div class="volume-slider">
                    <input type="range" aria-label="Volume" id="volSlider" min="0" max="1" step="0.05" value="1" oninput="changeVolume(this.value)">
                  </div>
                </div>

                <span class="time-display" id="timeDisplay">0:00 / 0:00</span>
              </div>

              <div class="controls-right">
                <button class="btn" onclick="fork()" title="Create your own editable copy of the code at this moment" style="font-size: 13px; font-weight: 500; border: 1px solid rgba(255,255,255,0.3); border-radius: 4px; padding: 2px 8px;">
                  <svg viewBox="0 0 24 24" style="width: 16px; height: 16px; margin-right: 4px;"><path d="M15 4c-1.1 0-2 .9-2 2 0 .53.22 1.01.57 1.34l-3.08 3.08c-.33-.35-.81-.57-1.34-.57s-1.01.22-1.34.57L4.73 7.34C5.08 7.01 5.3 6.53 5.3 6c0-1.1-.9-2-2-2s-2 .9-2 2 .9 2 2 2c.53 0 1.01-.22 1.34-.57l3.08 3.08c-.35.33-.57.81-.57 1.34s.22 1.01.57 1.34l-3.08 3.08C4.33 16.22 3.85 16 3.33 16c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2c0-.53-.22-1.01-.57-1.34l3.08-3.08c.33.35.81.57 1.34.57s1.01-.22 1.34-.57l3.08 3.08c-.35.33-.57.81-.57 1.34 0 1.1.9 2 2 2s2-.9 2-2-.9-2-2-2c-.53 0-1.01.22-1.34.57l-3.08-3.08c.35-.33.57-.81.57-1.34s-.22-1.01-.57-1.34l3.08-3.08c.33.35.81.57 1.34.57 1.1 0 2-.9 2-2s-.9-2-2-2z"/></svg>
                  Take Snapshot
                </button>
                ${this.canAddChallenges ? `<button class="btn" onclick="vscode.postMessage({command:'addChallenge',timeMs:startTimeMs + vid.currentTime * 1000})" title="Add a challenge at the current recording position" style="font-size: 13px; font-weight: 500; border: 1px solid rgba(255,255,255,0.3); border-radius: 4px; padding: 2px 8px;">Add Challenge</button>` : ''}

                <select class="speed-select" aria-label="Playback speed" id="speedSelect" onchange="changeSpeed(this.value)" title="Playback Speed">
                  <option value="0.75">0.75x</option>
                  <option value="1" selected>1x</option>
                  <option value="1.25">1.25x</option>
                  <option value="1.5">1.5x</option>
                  <option value="2">2x</option>
                </select>

                <button class="btn" onclick="toggleFullscreen()" aria-label="Fullscreen (F)" title="Fullscreen (f)">
                  <svg viewBox="0 0 24 24"><path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/></svg>
                </button>
              </div>
            </div>
          </div>
        </div>

        <section id="challengePanel" hidden style="padding:16px;background:var(--vscode-editorWidget-background);color:var(--vscode-foreground)">
          <strong>Challenge</strong><p id="challengePrompt"></p>
          <details id="challengeHint"><summary>Hint</summary><p></p></details>
          <button id="checkChallenge">Check answer</button>
          <button id="completeChallenge">Mark complete</button>
          <button id="skipChallenge">Skip challenge</button>
        </section>
        <section class="player-notice" id="challengeFeedback" hidden><strong id="challengeSummary" role="status"></strong><details><summary>Check output</summary><pre id="challengeResult"></pre></details><button id="continueChallenge" hidden onclick="vscode.postMessage({command:'continueChallenge'})">Continue lesson</button></section>
        <section class="player-notice" id="lessonEnd" hidden><h2>You reached the end</h2><p>Your workspace and edits are kept. Save completion when you’re ready.</p><button id="completeLesson" onclick="finishLesson(false)">Mark complete</button><button id="nextLesson" onclick="finishLesson(true)">Complete & continue</button><p id="completionStatus" role="status"></p></section>
        <details class="lesson-outline"><summary>Lesson outline & workspaces</summary><div id="outline"></div></details>
        <script>
          const vscode = acquireVsCodeApi();
          const vid = document.getElementById('vid');
          const webcam = document.getElementById('webcam');
          const audio = document.getElementById('audio');

          webcam.addEventListener('error', () => webcam.style.display = 'none');

          const durationMs = ${duration};
          const startTimeMs = ${startTimeMs};
          const challenges = ${serializeForInlineScript(challenges)};
          const forks = ${serializeForInlineScript(forks)};
          const settings = vscode.getState() || {};
          vid.volume = Number.isFinite(settings.volume) ? Math.max(0,Math.min(1,settings.volume)) : 1;
          vid.muted = settings.muted === true;
          vid.playbackRate = [0.75,1,1.25,1.5,2].includes(settings.speed) ? settings.speed : 1;
          audio.volume=vid.volume;audio.muted=vid.muted;audio.playbackRate=vid.playbackRate;webcam.playbackRate=vid.playbackRate;
          document.getElementById('speedSelect').value = String(vid.playbackRate);
          document.getElementById('volSlider').value = String(vid.volume);
          function saveSettings() { vscode.setState({volume:vid.volume,muted:vid.muted,speed:vid.playbackRate}); }
          function playerError(message) { const el=document.getElementById('playerError'); el.hidden=false;el.textContent=message; }
          vid.addEventListener('error', () => playerError('This video could not be played. Return to the library and retry the lesson download.'));
          audio.addEventListener('error', () => { if (${!!this.session.lessonMeta.hasAudio}) playerError('Audio is unavailable. Check the recording or retry the lesson download.'); });
          function finishLesson(next) { document.getElementById('completeLesson').disabled=true;document.getElementById('nextLesson').disabled=true;vscode.postMessage({command:next?'nextLesson':'completeLesson'}); }
          function updateOutline() {
            const outline=document.getElementById('outline');outline.replaceChildren();
            const entries=[...challenges.map(c=>({label:'Challenge: '+c.prompt,t:c.t})),...forks.map(f=>({label:'Workspace: '+f.label,t:f.t-startTimeMs,id:f.id}))].sort((a,b)=>a.t-b.t);
            for(const entry of entries){const button=document.createElement('button');button.textContent=fmt(entry.t)+' · '+entry.label;button.onclick=()=>entry.id?vscode.postMessage({command:'openFork',forkId:entry.id}):seekToTime(entry.t);outline.appendChild(button);}
          }
          updateOutline();

          const track = document.getElementById('timelineTrack');
          const prog = document.getElementById('progress');
          const thumb = document.getElementById('thumb');
          const timeDisp = document.getElementById('timeDisplay');
          const playIcon = document.getElementById('playIcon');
          const pauseIcon = document.getElementById('pauseIcon');
          const centerPlay = document.getElementById('centerPlay');
          let isDragging = false;
          let targetTimeMs = ${this.session.currentTimeMs};
          let shouldPlay = ${this.session.playerState === 'PLAYING'};
          function applyPlayback() {
            if (vid.readyState === 0) return;
            const seconds = Math.max(0, (targetTimeMs - startTimeMs) / 1000);
            if (Math.abs(vid.currentTime - seconds) > 0.05) vid.currentTime = seconds;
            if (shouldPlay) vid.play().catch(() => {});
            else vid.pause();
          }
          function showChallenge(challenge) {
            document.getElementById('challengePanel').hidden = !challenge;
            if (!challenge) return;
            document.getElementById('challengeFeedback').hidden = true;
            document.getElementById('challengeHint').open = false;
            document.getElementById('challengePrompt').textContent = challenge.prompt;
            document.getElementById('challengeHint').hidden = !challenge.hint;
            document.querySelector('#challengeHint p').textContent = challenge.hint || '';
            document.getElementById('checkChallenge').hidden = !challenge.test_cmd;
            document.getElementById('completeChallenge').hidden = !!challenge.test_cmd;
            document.getElementById('skipChallenge').hidden = !challenge.allow_skip;
            for (const id of ['checkChallenge','completeChallenge','skipChallenge']) document.getElementById(id).disabled=false;
            document.getElementById('continueChallenge').hidden=true;
          }
          for (const command of ['checkChallenge', 'completeChallenge', 'skipChallenge']) {
            document.getElementById(command).onclick = () => { document.getElementById(command).disabled = true; vscode.postMessage({ command }); };
          }


          function updateSync() {
            const webcamSec = Math.max(0, vid.currentTime + ${this.session.lessonMeta.webcamOffsetMs ?? 0} / 1000);
            const audioSec = Math.max(0, vid.currentTime + ${this.session.lessonMeta.audioOffsetMs ?? 0} / 1000);
            if (webcam.readyState > 0 && Math.abs(webcam.currentTime - webcamSec) > 0.5) webcam.currentTime = webcamSec;
            if (audio.readyState > 0 && Math.abs(audio.currentTime - audioSec) > 0.5) audio.currentTime = audioSec;
          }

          // Format mm:ss
          function fmt(ms) {
            const sec = Math.floor(Math.max(0, ms) / 1000);
            return Math.floor(sec/60) + ':' + (sec%60).toString().padStart(2,'0');
          }

          // Initialize markers
          function addMarker(arr, cls, getLabel, getTime, onClick) {
            arr.forEach(item => {
              const t = getTime(item);
              if (t < 0 || t > durationMs) return;
              const p = (t / durationMs) * 100;
              const el = document.createElement('div');
              el.className = 'marker ' + cls;
              el.style.left = p + '%';
              el.dataset.snapshotId = item.id || '';

              const tt = document.createElement('div');
              tt.className = 'tooltip';
              tt.textContent = getLabel(item);
              el.appendChild(tt);

              el.onclick = (e) => {
                e.stopPropagation();
                if (onClick) onClick(item, t);
                else seekToTime(t);
              };
              track.appendChild(el);
            });
          }
          addMarker(challenges, 'challenge', c => 'Challenge: ' + c.prompt, c => c.t);
          const openSnapshot = f => vscode.postMessage({ command: 'openFork', forkId: f.id });
          const snapshotLabel = f => f.label + ' · Click to open this workspace';
          forks.sort((a, b) => a.t - b.t);
          addMarker(forks, 'fork', snapshotLabel, f => f.t - startTimeMs, openSnapshot);

          function addWorkspaceSnapshot(f) {
            const existing = track.querySelector('[data-snapshot-id="' + f.id + '"]');
            if (existing) return;
            addMarker([f], 'fork', snapshotLabel, item => item.t - startTimeMs, openSnapshot);
          }

          function updateTimeUI() {
            const accessibleSeek=document.getElementById('accessibleSeek');accessibleSeek.value=String(vid.currentTime*1000);accessibleSeek.setAttribute('aria-valuetext',fmt(vid.currentTime*1000)+' of '+fmt(durationMs));
            const relTimeMs = vid.currentTime * 1000;
            if (!isDragging) {
              const p = (relTimeMs / durationMs) * 100;
              prog.style.width = p + '%';
              thumb.style.left = p + '%';
            }
            timeDisp.innerText = fmt(relTimeMs) + ' / ' + fmt(durationMs);
          }

          vid.addEventListener('timeupdate', () => {
            updateTimeUI();
            const absTimeMs = startTimeMs + vid.currentTime * 1000;
            vscode.postMessage({ command: 'timeupdate', timeMs: absTimeMs });
            updateSync();
          });

          vid.addEventListener('play', () => {
            playIcon.style.display = 'none';
            pauseIcon.style.display = 'block';
            webcam.play().catch(()=>{});
            audio.play().catch(()=>{});
            vscode.postMessage({ command: 'play' });
          });

          vid.addEventListener('pause', () => {
            playIcon.style.display = 'block';
            pauseIcon.style.display = 'none';
            webcam.pause();
            audio.pause();
            vscode.postMessage({ command: 'pause' });
          });

          vid.addEventListener('ended', () => {
            document.getElementById('lessonEnd').hidden = false;
            vscode.postMessage({ command: 'ended' });
          });

          function togglePlay() {
            if (!document.getElementById('challengePanel').hidden) return;
            if (vid.paused) vid.play().catch(error=>playerError('Playback could not start: '+error.message));
            else vid.pause();
          }

          function seekToTime(ms) {
            document.getElementById('lessonEnd').hidden = true;
            vid.currentTime = Math.max(0, Math.min(durationMs, ms)) / 1000;
            updateSync();
          }

          function seek(e) {
            const rect = track.getBoundingClientRect();
            const percent = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            seekToTime(percent * durationMs);
          }

          function fork() {
            vid.pause();
            vscode.postMessage({ command: 'fork', timeMs: startTimeMs + vid.currentTime * 1000 });
          }

          function changeSpeed(val) { vid.playbackRate = parseFloat(val); audio.playbackRate=vid.playbackRate;webcam.playbackRate=vid.playbackRate;saveSettings(); }

          function toggleMute() {
            vid.muted = !vid.muted;
            audio.muted = vid.muted;
            saveSettings();
            document.getElementById('volOnIcon').style.display = vid.muted || vid.volume===0 ? 'none' : 'block';
            document.getElementById('volOffIcon').style.display = vid.muted || vid.volume===0 ? 'block' : 'none';
            if (!vid.muted && vid.volume === 0) { vid.volume = 0.5; audio.volume = 0.5; document.getElementById('volSlider').value = 0.5; }
          }
          function changeVolume(val) {
            vid.volume = val;
            audio.volume = val;
            vid.muted = (val == 0);
            audio.muted = (val == 0);
            saveSettings();
            document.getElementById('volOnIcon').style.display = vid.muted ? 'none' : 'block';
            document.getElementById('volOffIcon').style.display = vid.muted ? 'block' : 'none';
          }

          function toggleFullscreen() {
            const container = document.getElementById('videoContainer');
            const task = !document.fullscreenElement ? container.requestFullscreen() : document.exitFullscreen();
            Promise.resolve(task).catch(() => playerError('Fullscreen is unavailable in this editor. You can maximize the lesson editor group instead.'));
          }

          // Center play animation
          document.getElementById('videoContainer').addEventListener('click', (e) => {
            if (e.target.closest('.controls-overlay')) return;
            togglePlay();
            centerPlay.innerHTML = vid.paused ? '<svg viewBox="0 0 24 24"><path d="M6 19h4V5H6v14zm8-14v14h4V5h-4z"/></svg>' : '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>';
            centerPlay.classList.add('animating');
            setTimeout(() => centerPlay.classList.remove('animating'), 50);
          });

          // Keyboard shortcuts
          window.addEventListener('keydown', (e) => {
            const tag = (e.target && e.target.tagName) || '';
            if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
            if (e.ctrlKey || e.metaKey || e.altKey || e.target?.closest('button,summary')) return;
            if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
            else if (e.code === 'ArrowLeft') seekToTime(vid.currentTime*1000 - 5000);
            else if (e.code === 'ArrowRight') seekToTime(vid.currentTime*1000 + 5000);
            else if (e.code === 'KeyF') toggleFullscreen();
          });

          // Scrubbing logic
          const timelineWrap = document.getElementById('timeline');
          timelineWrap.addEventListener('mousedown', (e) => {
            isDragging = true;
            seek(e);
          });
          window.addEventListener('mousemove', (e) => {
            if (!isDragging) return;
            const rect = track.getBoundingClientRect();
            const percent = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
            prog.style.width = (percent * 100) + '%';
            thumb.style.left = (percent * 100) + '%';
            seekToTime(percent * durationMs);
          });
          window.addEventListener('mouseup', () => { isDragging = false; });

          window.addEventListener('message', event => {
            const msg = event.data;
            if (msg.command === 'play') { targetTimeMs = startTimeMs + vid.currentTime * 1000; shouldPlay = true; applyPlayback(); }
            if (msg.command === 'pause') { shouldPlay = false; vid.pause(); }
            if (msg.command === 'seek') { targetTimeMs = msg.timeMs; applyPlayback(); }
            if (msg.command === 'challenge') showChallenge(msg.challenge);
            if (msg.command === 'challengeResult') {
              document.getElementById('challengeFeedback').hidden = false;
              document.getElementById('challengeSummary').textContent = msg.passed ? 'Passed — nice work.' : msg.category === 'environment' ? 'Couldn’t run the check.' : msg.category === 'timeout' ? 'The check timed out.' : 'Check failed. Edit your code and try again.';
              document.getElementById('challengeResult').textContent = msg.output;
              document.getElementById('checkChallenge').disabled = false;
            }
            if (msg.command === 'workspaceSnapshotCreated') { addWorkspaceSnapshot(msg.snapshot); forks.push(msg.snapshot); updateOutline(); }
            if (msg.command === 'context') { const el=document.getElementById('workspaceContext');el.hidden=!msg.workspace;document.getElementById('workspaceName').textContent=msg.workspace||'';document.getElementById('workspaceOrigin').textContent=' · Code from '+fmt(Math.max(0,(msg.originMs||startTimeMs)-startTimeMs)); }
            if (msg.command === 'checking') { document.getElementById('checkChallenge').disabled=msg.checking;document.getElementById('checkChallenge').textContent=msg.checking?'Checking…':'Check answer'; }
            if (msg.command === 'challengeCompleted') { document.getElementById('challengeFeedback').hidden=false;document.getElementById('challengeSummary').textContent=msg.skipped?'Challenge skipped.':'Challenge complete.';document.getElementById('continueChallenge').hidden=false; }
            if (msg.command === 'dismissChallengeResult') document.getElementById('challengeFeedback').hidden=true;
            if (msg.command === 'lessonCompleted') document.getElementById('completionStatus').textContent='Completion saved to your account.';
            if (msg.command === 'operationError') { playerError(msg.message); document.getElementById('completeLesson').disabled=false;document.getElementById('nextLesson').disabled=false; }

          });

          // Initial trigger
          updateTimeUI();
          vid.addEventListener('loadedmetadata', applyPlayback);
          applyPlayback();
          vscode.postMessage({ command: 'ready' });
        </script>
      </body>
      </html>
    `;
  }
}

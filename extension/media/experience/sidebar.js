const vscode = acquireVsCodeApi();
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let selected = 'learn', previous = '';
const app = document.getElementById('app');
function render(message) {
  const profile = message.profile, status = message.status;
  const teacher = profile?.role === 'teacher';
  const state = JSON.stringify([profile, status?.recordingPhase, status?.lesson?.id, status?.workspace?.label, status?.playerState, selected]);
  if (state === previous) return; previous = state;
  if (!profile) { app.innerHTML = '<div class="welcome"><div class="eyebrow">Scrimba</div><h2>Watch. Try. Build.</h2><p>Learn beside your editor, then make the code your own.</p><button class="primary" data-action="login">Sign in</button><button class="quiet" data-action="register">Create account</button></div>'; return; }
  const items = teacher ? [['studio', 'Studio'], ['courses', 'Your courses']] : [['learn', 'Learn'], ['browse', 'Browse courses']];
  items.push(['workspaces', 'Workspaces']);
  app.innerHTML = `<div class="brand">Scrimba</div><nav class="nav" aria-label="Scrimba">${items.map(([page, name]) => `<button data-page="${page}" ${selected === page ? 'aria-current="page"' : ''}>${name}</button>`).join('')}</nav>${status?.lesson?.id ? `<section class="current"><div class="eyebrow">${teacher && status.recordingPhase !== 'idle' ? esc(status.recordingPhase) : 'Current lesson'}</div><strong>${esc(status.lesson.title)}</strong><p><small>${esc(status.workspace?.label || '')}</small></p><div class="actions">${teacher && !['idle', 'ready', 'failed'].includes(status.recordingPhase) ? '<button data-page="record">Return to recording</button>' : '<button data-action="player">Return to lesson</button>'}</div></section>` : ''}<footer><strong>${esc(profile.username)}</strong><small>${teacher ? 'Teacher studio' : 'Student workspace'}</small><button class="link" data-page="settings">Account & settings</button></footer><p id="error" role="alert" class="muted"></p>`;
}
let latest;
window.addEventListener('message', event => {
  if (event.data.type === 'state') { latest = event.data; render(latest); }
  if (event.data.type === 'error') { app.innerHTML = `<div class="notice error" role="alert">${esc(event.data.message)}</div><button data-action="retry">Try again</button><button data-action="login">Sign in</button>`; previous = ''; }
});
app.addEventListener('click', event => {
  const button = event.target.closest('button'); if (!button) return;
  if (button.dataset.page) { selected = button.dataset.page; if (latest) render(latest); vscode.postMessage({ type: 'navigate', route: { page: selected, ...(selected === 'record' ? { courseId: latest.status.lesson.courseId, lessonId: latest.status.lesson.id } : {}) } }); }
  if (button.dataset.action === 'retry') vscode.postMessage({ type: 'ready' });
  else if (button.dataset.action) vscode.postMessage({ type: 'action', action: button.dataset.action });
});
vscode.postMessage({ type: 'ready' });

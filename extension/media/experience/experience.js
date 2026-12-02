/* The extension host owns data and operations. This document owns navigation, focus, and drafts. */
const vscode = acquireVsCodeApi();
const stored = vscode.getState() || {};
let route = stored.route || { page: 'learn' }, history = stored.history || [], drafts = stored.drafts || {}, positions = stored.positions || {};
let skipDraft = false;
let data = {}, courseDetail, busy = false, notice = '', noticeError = false, operation = '', filter = stored.filter || { query: '', level: '', tag: '' }, markerTime, markerRecording;
const app = document.getElementById('app');
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const time = ms => { const seconds = Math.floor(Math.max(0, ms || 0) / 1000); return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0'); };
const key = () => [route.page, route.courseId, route.lessonId].join(':');
const persist = () => vscode.setState({ route, history, drafts, positions, filter });
const button = (label, action, values = {}, kind = '', disabled = false) => `<button class="${kind}" data-action="${esc(action)}" data-values="${esc(JSON.stringify(values))}" ${disabled ? 'disabled' : ''}>${esc(label)}</button>`;
const nav = (label, page, values = {}, kind = '') => `<button class="${kind}" data-route="${esc(JSON.stringify({ page, ...values }))}">${esc(label)}</button>`;
const badge = (text, good = false) => `<span class="badge${good ? ' good' : ''}">${esc(text)}</span>`;
const icon = (name, label = '') => `<span class="icon icon-${name}" aria-hidden="true">${label}</span>`;
const empty = (title, text, action = '') => `<div class="empty"><h2>${esc(title)}</h2><p>${esc(text)}</p>${action}</div>`;
const title = (eyebrow, heading, description = '', actions = '') => `<header class="top"><div class="heading"><div class="eyebrow">${esc(eyebrow)}</div><h1 tabindex="-1" id="page-title">${esc(heading)}</h1>${description ? `<p class="muted">${esc(description)}</p>` : ''}</div><div class="toolbar">${actions}</div></header>`;
const section = (name, content) => `<section class="section"><h2>${esc(name)}</h2>${content}</section>`;
const fields = (label, name, value = '', hint = '', type = 'text', required = false) => `<div class="field"><label>${esc(label)}<input name="${esc(name)}" type="${type}" value="${esc(value)}" ${required ? 'required' : ''} maxlength="${name === 'title' ? 200 : 2000}">${hint ? `<small>${esc(hint)}</small>` : ''}</label></div>`;
const area = (label, name, value = '', hint = '') => `<div class="field"><label>${esc(label)}<textarea name="${esc(name)}" maxlength="${name === 'customFlake' ? 128000 : 10000}">${esc(value)}</textarea>${hint ? `<small>${esc(hint)}</small>` : ''}</label></div>`;
const select = (label, name, choices, value = '') => `<div class="field"><label>${esc(label)}<select name="${esc(name)}">${choices.map(([v, text]) => `<option value="${esc(v)}" ${v === value ? 'selected' : ''}>${esc(text)}</option>`).join('')}</select></label></div>`;
const hidden = (name, value) => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`;
const form = (action, content, label) => `<form data-form="${esc(action)}">${content}<div class="actions"><button type="submit" class="primary">${esc(label)}</button><span class="muted">${action.startsWith('create') ? 'Draft kept on this device until submitted.' : ''}</span></div></form>`;
function rememberForm() {
  const current = app.querySelector('form[data-form]');
  if (current && !skipDraft) drafts[key()] = Object.fromEntries(Array.from(current.elements).filter(e => e.name).map(e => [e.name, e.type === 'checkbox' ? e.checked : e.value]));
  positions[key()] = window.scrollY;
  skipDraft = false;
  persist();
}
function restoreForm() {
  const draft = drafts[key()];
  if (!draft) return;
  for (const element of app.querySelectorAll('form [name]')) if (Object.hasOwn(draft, element.name) && element.type !== 'hidden') {
    if (element.type === 'checkbox') element.checked = draft[element.name]; else element.value = draft[element.name];
  }
}
function go(next, addHistory = true) {
  rememberForm();
  if (addHistory) history.push(route);
  route = next; notice = ''; operation = '';
  if (['challenge'].includes(route.page)) {
    route.markerTimeMs = data.status?.elapsedMs || 0; route.recordingStartedAt = data.status?.recordingStartedAt;
  }
  persist();
  render(true);
  vscode.postMessage({ type: 'navigate', route });
}
function course() { return data.courses?.find(c => c.id === route.courseId) || (courseDetail?.id === route.courseId ? courseDetail : undefined) || data.enrollments?.find(e => e.course.id === route.courseId)?.course; }
function lesson() { return course()?.lessons?.find(l => l.id === route.lessonId); }
function lessonState(l) {
  if (data.status?.recordingPhase && data.status.lesson?.id === l.id && !['idle', 'ready'].includes(data.status.recordingPhase)) return data.status.recordingPhase;
  if (l.recording?.phase === 'failed') return 'Needs attention';
  if (l.recording?.phase === 'processing') return 'Processing';
  if (l.published && l.recording?.revision && l.recording.revision !== l.recording.publishedRevision) return 'Unpublished changes';
  if (l.published) return 'Published';
  return l.ready ? 'Ready for review' : l.recorded ? 'Processing' : 'Draft';
}
function courseCard(c, teacher = false) {
  const enrollment = data.enrollments?.find(e => e.course.id === c.id);
  return `<article class="card course-card" tabindex="0" data-card-route="${esc(JSON.stringify({ page: 'course', courseId: c.id }))}"><div class="meta">${c.level ? badge(c.level) : ''}${teacher ? badge(c.published ? 'Published' : 'Draft', c.published) : ''}</div><h2>${esc(c.title)}</h2><p class="muted">${esc(c.description || 'Open this course to explore its lessons.')}</p><div class="chips">${(c.tags || []).map(t => badge(t)).join('')}</div>${enrollment ? `<small>${enrollment.completedCount} of ${enrollment.totalCount} lessons completed</small><progress value="${enrollment.completedCount}" max="${enrollment.totalCount || 1}" aria-label="Course completion"></progress>` : ''}</article>`;
}
function learn() {
  const recent = data.recent?.[0];
  const resume = recent ? `<div class="hero"><div class="eyebrow">Continue learning</div><h2>${esc(recent.title)}</h2><p class="muted">Saved at ${time(recent.positionMs)} · Viewing history is saved on this device.</p><div class="actions">${button('Continue at ' + time(recent.positionMs), 'resume', recent, 'primary')}${nav('View snapshots', 'workspaces', {}, 'link')}</div></div>` : empty('Make the code your own', 'Find a course, watch a lesson, and open an editable copy of the code at any moment.', nav('Browse courses', 'browse', {}, 'primary'));
  return title('Your learning workspace', 'Pick up where you left off', 'A lesson to watch. A project to explore.', nav('Browse courses', 'browse', {}, 'quiet')) + resume + section('Your courses', data.enrollments?.length ? `<div class="grid">${data.enrollments.map(e => courseCard(e.course)).join('')}</div>` : '<p class="muted">Courses you enroll in will appear here.</p>') + (data.workspaces?.length ? section('Recent snapshots', workspaceRows(data.workspaces.slice(0, 3))) : '');
}
function browse() {
  const q = filter.query.toLowerCase();
  const courses = (data.catalog || []).filter(c => (!filter.level || c.level === filter.level) && (!filter.tag || c.tags?.includes(filter.tag)) && [c.title, c.description, c.level, ...(c.tags || [])].join(' ').toLowerCase().includes(q));
  const tags = [...new Set((data.catalog || []).flatMap(c => c.tags || []))].sort();
  return title('Course library', 'Find your next project', 'Search by title, topic, or level.') + `<div class="filters"><label class="sr-only" for="search">Search courses</label><input id="search" data-filter="query" type="search" placeholder="Search courses…" value="${esc(filter.query)}"><label class="sr-only" for="level-filter">Filter by level</label><select id="level-filter" data-filter="level"><option value="">All levels</option>${['beginner', 'intermediate', 'advanced'].map(l => `<option ${filter.level === l ? 'selected' : ''}>${l}</option>`).join('')}</select><label class="sr-only" for="tag-filter">Filter by topic</label><select id="tag-filter" data-filter="tag"><option value="">All topics</option>${tags.map(t => `<option ${filter.tag === t ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select></div><div class="meta"><small role="status">${courses.length} ${courses.length === 1 ? 'course' : 'courses'}</small>${filter.query || filter.level || filter.tag ? '<button class="link" data-clear-filters>Clear filters</button>' : ''}</div><div class="section">${courses.length ? `<div class="grid">${courses.map(c => courseCard(c)).join('')}</div>` : empty('No courses here yet', filter.query || filter.level || filter.tag ? 'Try another search or clear your filters.' : 'Published courses will appear here.', button('Refresh courses', 'refresh'))}</div>`;
}
function studentCourse(c) {
  if (!c) return empty('Opening course…', 'Getting the lesson outline.', button('Try again', 'refresh'));
  const enrolled = data.enrollments?.find(e => e.course.id === c.id);
  const lessons = c.lessons || [];
  const next = enrolled?.course.lessons.find(l => !l.completed) || lessons.find(l => l.published);
  return title('Course', c.title, c.description || '', enrolled && next ? button(enrolled.completedCount ? 'Continue course' : 'Start first lesson', 'play', { courseId: c.id, lessonId: next.id }, 'primary') : !enrolled ? button('Enroll', 'enroll', { courseId: c.id }, 'primary') : badge('Course completed', true)) + `<div class="meta">${c.level ? badge(c.level) : ''}${(c.tags || []).map(t => badge(t)).join('')}</div>` + section('Lesson outline', lessons.length ? lessons.map((l, i) => {
    const completed = enrolled?.course.lessons.find(item => item.id === l.id)?.completed;
    return `<div class="row"><div class="time muted">${String(i + 1).padStart(2, '0')}</div><div class="row-main"><h3>${esc(l.title)}</h3><small>${l.duration_ms ? time(l.duration_ms) + ' · ' : ''}${completed ? 'Completed' : enrolled ? 'Ready to watch' : 'Enroll to watch'}${l.has_challenge ? ' · Includes a challenge' : ''}</small></div>${enrolled ? button(completed ? 'Review' : 'Watch', 'play', { courseId: c.id, lessonId: l.id }, 'quiet') : ''}</div>`;
  }).join('') : empty('Lessons are being prepared', 'Check back when the teacher publishes the first lesson.'));
}
function workspaceRows(snapshots) {
  return snapshots.map(w => `<article class="row snapshot-card" tabindex="0" data-card-action="workspace" data-card-values="${esc(JSON.stringify(w))}"><div class="row-main"><h3>${esc(w.label)}</h3><small>${esc(w.lessonTitle)} · ${time(w.timestampMs - w.screenStartMs)}${w.challenge ? ' · Challenge' : ''}</small><small>${esc(w.courseTitle)}${w.updatedAt ? ' · Last opened ' + esc(new Date(w.updatedAt).toLocaleDateString()) : ''}</small><details><summary>Snapshot options</summary><div class="actions">${button('Open in separate window', 'separate-workspace', w, 'quiet')}${button('Reveal folder', 'reveal-workspace', w, 'quiet')}${button('Move snapshot to Trash', 'delete-workspace', w, 'danger')}</div><form data-inline-form="rename-workspace">${hidden('id', w.id)}${hidden('lessonId', w.lessonId)}<label>Snapshot name<input name="label" maxlength="120" required value="${esc(w.label)}"></label><div class="actions"><button type="submit">Save name</button></div></form></details></div>${button('Open snapshot', 'workspace', w, 'quiet')}</article>`).join('');
}
function workspaces() {
  const groups = new Map();
  for (const w of data.workspaces || []) { const k = w.lessonId; groups.set(k, [...(groups.get(k) || []), w]); }
  return title('Your editable code', 'Snapshots', 'Each snapshot keeps your code separate from the recorded lesson.', button('Refresh', 'refresh', {}, 'quiet')) + (groups.size ? [...groups.values()].map(ws => section(ws[0].lessonTitle, workspaceRows(ws))).join('') : empty('Your experiments belong here', 'While watching a lesson, choose “Try this code” to create your first snapshot.', nav('Browse courses', 'browse', {}, 'primary')));
}
function studio() {
  const courses = data.courses || [];
  const attention = courses.flatMap(c => c.lessons.map(l => ({ ...l, courseId: c.id, courseTitle: c.title }))).filter(l => !l.published || l.recording?.phase === 'failed' || (l.recording?.revision && l.recording.revision !== l.recording.publishedRevision));
  return title('', 'Good lessons start here', 'Prepare, record, review, and publish in one place.', nav('Create course', 'new-course', {}, 'primary')) + (data.status?.recordingPhase !== 'idle' && data.status?.lesson?.id ? `<div class="hero"><div class="eyebrow">Current session</div><h2>${esc(data.status.lesson.title)}</h2><p>${esc(data.status.recordingPhase)}</p><div class="actions">${nav('Return to recording', 'record', { courseId: data.status.lesson.courseId, lessonId: data.status.lesson.id }, 'primary')}</div></div>` : '') + section('Up next', attention.length ? attention.slice(0, 8).map(l => `<div class="row"><div class="row-main"><h3>${esc(l.title)}</h3><small>${esc(l.courseTitle)} · ${esc(lessonState(l))}</small></div>${nav(l.ready ? 'Review recording' : 'Prepare lesson', 'lesson', { courseId: l.courseId, lessonId: l.id }, 'quiet')}</div>`).join('') : empty(courses.length ? 'You’re all caught up' : 'Create your first course', courses.length ? 'Your published lessons are ready for students.' : 'Give your course a name, then add its first coding lesson.', nav('Create course', 'new-course', {}, 'primary'))) + section('Your courses', `<div class="grid">${courses.map(c => courseCard(c, true)).join('')}</div>`);
}
function teacherCourse(c) {
  if (!c) return empty('Course unavailable', 'Refresh to reload your local and published courses.', button('Refresh', 'refresh'));
  const details = form('save-course', hidden('courseId', c.id) + fields('Course title', 'title', c.title, '', 'text', true) + area('Description', 'description', c.description) + fields('Topics', 'tags', (c.tags || []).join(', '), 'Separate topics with commas.') + select('Level', 'level', [['beginner', 'Beginner'], ['intermediate', 'Intermediate'], ['advanced', 'Advanced']], c.level), 'Save course details');
  const lessonRows = c.lessons.length ? c.lessons.map((l, i) => `<article class="row lesson-card" tabindex="0" data-lesson-id="${esc(l.id)}" data-card-route="${esc(JSON.stringify({ page: 'lesson', courseId: c.id, lessonId: l.id }))}" draggable="true"><div class="time muted" aria-hidden="true">${icon('grip', '⋮⋮')} ${String(i + 1).padStart(2, '0')}</div><div class="row-main"><h3>${esc(l.title)}</h3><small>${esc(lessonState(l))}</small><details><summary>Lesson options</summary><div class="actions">${button('Move up', 'move', { courseId: c.id, lessonId: l.id, direction: 'up' }, 'quiet', i === 0)}${button('Move down', 'move', { courseId: c.id, lessonId: l.id, direction: 'down' }, 'quiet', i === c.lessons.length - 1)}${button('Delete from server', 'delete-lesson', { courseId: c.id, lessonId: l.id }, 'danger')}</div></details></div><div class="actions card-actions">${nav('Open Lesson', 'lesson', { courseId: c.id, lessonId: l.id }, 'quiet')}${l.ready ? button('Review Recording', 'preview', { courseId: c.id, lessonId: l.id }, 'quiet') : button('Prepare recording', 'record', { courseId: c.id, lessonId: l.id }, 'quiet')}</div></article>`).join('') : empty('Add the first lesson', 'Choose a runtime and we’ll prepare the starter project.', nav('Add lesson', 'new-lesson', { courseId: c.id }, 'primary'));
  return title('Your course', c.title, `${c.lessons.length} lessons · ${c.published ? 'Published' : 'Draft'}`) + `<details class="section course-details" open><summary>Course details</summary>${details}</details>` + (c.localOnly ? '<div class="notice">These local files are preserved, but the course is not in your server account. Server actions may be unavailable.</div>' : '') + `<section class="section"><div class="section-heading"><h2>Lessons</h2>${nav('Add lesson', 'new-lesson', { courseId: c.id }, 'primary')}</div>${lessonRows}</section>` + `<section class="section"><details><summary>Delete course from server</summary><p class="muted">Local project files and recordings will be kept.</p><div class="actions">${button('Delete from server', 'delete-course', { courseId: c.id }, 'danger')}</div></details></section>`;
}
function newCourse() {
  return title('Teacher studio', 'Create a course', 'Start with a name. You can refine the details as you go.') + form('create-course', fields('Course title', 'title', '', 'For example: Build a JavaScript soundboard', 'text', true) + area('Description', 'description') + fields('Topics', 'tags', '', 'Separate topics with commas.') + select('Level', 'level', [['beginner', 'Beginner'], ['intermediate', 'Intermediate'], ['advanced', 'Advanced']], 'beginner'), 'Create course');
}
function runtimeCard(value, name, mark) {
  const logos = { 'node-20': 'JS', 'python-312': 'Py', 'rust-stable': 'Rs', 'go-122': 'Go', custom: 'Nix' };
  return `<button type="button" class="runtime-card${value === 'node-20' ? ' selected' : ''}" data-runtime="${value}" aria-pressed="${value === 'node-20'}"><span class="runtime-logo runtime-${value}">${logos[value]}</span><span>${name}</span></button>`;
}
function newLesson() {
  const c = course();
  const runtimes = runtimeCard('node-20', 'Node.js 20') + runtimeCard('python-312', 'Python 3.12') + runtimeCard('rust-stable', 'Rust · stable') + runtimeCard('go-122', 'Go 1.22') + runtimeCard('custom', 'Custom Nix flake');
  return title(c?.title || 'Teacher studio', 'Add a lesson', 'We’ll create a starter project you can edit before recording.') + form('create-lesson', (c ? hidden('courseId', c.id) : select('Course', 'courseId', (data.courses || []).map(c => [c.id, c.title]))) + fields('Lesson title', 'title', '', '', 'text', true) + hidden('template', 'node-20') + `<fieldset class="runtime-picker"><legend>Runtime</legend><div class="runtime-grid">${runtimes}</div></fieldset>` + `<div data-custom-runtime hidden>${area('Your flake.nix', 'customFlake', '', 'Paste a complete flake with devShells.<system>.default. You can add any language, package, or shell hook.')}<p class="muted">Inputs are locked and the shell is built before recording. Edit flake.nix later in your starter project.</p></div>` + '<p class="muted">Nix locks your chosen environment during preparation. The first build may download tools; live output stays visible.</p>', 'Create lesson');
}
function teacherLesson() {
  const c = course(), l = lesson();
  if (!l) return empty('Lesson unavailable', 'Refresh to reload this course.', button('Refresh', 'refresh'));
  const ids = { courseId: c.id, lessonId: l.id }, state = lessonState(l);
  const titleActions = l.ready ? button('Review Recording', 'preview', ids, 'primary') : nav('Prepare recording', 'record', ids, 'primary');
  const challengeRows = (l.challenges || []).map(challenge => `<div class="row challenge-card"><div class="row-main"><h3>${esc(challenge.prompt)}</h3><small>${time(challenge.t)}${challenge.test_cmd ? ' · Automated check' : ' · Manual completion'}</small></div>${nav('Edit challenge', 'challenge', { ...ids, challengeId: challenge.id, markerTimeMs: challenge.t }, 'quiet')}</div>`).join('');
  const challengeSection = l.recorded ? `<section class="section"><div class="section-heading"><h2>Challenges</h2>${nav('Add challenge', 'challenge', ids, 'primary')}</div>${challengeRows || '<p class="muted">No challenges added yet.</p>'}</section>` : '';
  const captured = l.recording?.durationMs ? `<ul class="stats-list"><li>${icon('clock', '◷')}<span><strong>${time(l.recording.durationMs)}</strong><small>Recording duration</small></span></li><li>${icon('code', '{}')}<span><strong>${l.recording.eventCount || 0}</strong><small>Code events</small></span></li><li>${icon('mic', l.recording.hasAudio ? '●' : '○')}<span><strong>${l.recording.hasAudio ? 'Recorded' : 'None'}</strong><small>Microphone</small></span></li><li>${icon('camera', l.recording.hasVideo ? '●' : '○')}<span><strong>${l.recording.hasVideo ? 'Recorded' : 'None'}</strong><small>Camera</small></span></li></ul>` : '<ul class="stats-list"><li>◷<span><strong>No recording yet</strong><small>Record this lesson to see stats.</small></span></li></ul>';
  const recordingColor = l.recording?.durationMs ? 'green' : 'red';
  const thumbnail = `<div class="recording-thumb ${recordingColor}" role="img" aria-label="${l.recording?.durationMs ? 'Recording saved' : 'Recording not saved'}"><svg viewBox="0 0 96 96" aria-hidden="true"><path d="M24 20h48a8 8 0 0 1 8 8v40a8 8 0 0 1-8 8H24a8 8 0 0 1-8-8V28a8 8 0 0 1 8-8Zm16 14v28l24-14-24-14Z"/></svg></div>`;
  const details = form('save-lesson', hidden('courseId', c.id) + hidden('lessonId', l.id) + fields('Lesson title', 'title', l.title, '', 'text', true), 'Save title');
  return title(c.title, l.title, '', `${titleActions}${button('Open Starter Project', 'open-teacher', ids, 'quiet')}`) + `<details class="section lesson-details"><summary>Lesson details</summary>${details}</details>${challengeSection}<div class="split lesson-layout"><aside class="lesson-status"><h2>Lesson Status</h2><ul class="steps"><li>${l.recorded ? '✓ Recording saved' : 'Recording needed'}</li><li>${l.ready ? '✓ Media ready' : 'Media not ready'}</li><li>${l.environmentReady ? '✓ Locked environment available' : 'Environment will be checked before recording'}</li></ul><p class="muted">${l.published ? 'Students keep the current published revision until an update finishes.' : 'Students see this lesson after publication.'}</p><div class="actions">${button(l.published ? 'Publish update' : 'Publish lesson', 'publish', ids, 'primary', !l.ready)}</div></aside><div class="lesson-stats"><div class="eyebrow">Recording stats</div>${thumbnail}${captured}${l.recorded ? `<div class="section">${nav('Record a replacement', 'record', ids, 'quiet')}<p class="muted">The previous take is preserved in the lesson’s takes folder.</p></div>` : ''}</div></div>${l.recording?.error ? `<div class="notice error" role="alert">${esc(l.recording.error)}<div class="actions">${button('Retry media processing', 'retry-processing', ids, 'quiet')}</div></div>` : ''}${l.recording?.publicationError ? `<div class="notice error" role="alert">${esc(l.recording.publicationError)}</div>` : ''}`;
}
function record() {
  const c = course(), l = lesson();
  if (!l) return empty('Choose a lesson', 'Open a lesson from your course to prepare recording.', nav('Your courses', 'courses'));
  const status = data.status || {}, ids = { courseId: c.id, lessonId: l.id };
  const active = status.lesson?.id === l.id && !['idle', 'ready', 'failed'].includes(status.recordingPhase);
  if (active) return title(c.title, l.title, 'Recording session') + `<div class="hero"><div class="eyebrow">${esc(status.recordingPhase)}</div><div class="record-timer time" id="record-timer">${time(status.elapsedMs)}</div><p class="muted">${status.recording ? 'Screen, code events, and enabled inputs are being captured. Marker forms do not pause recording.' : ['saving', 'processing'].includes(status.recordingPhase) ? 'Saving your take and preparing playback media. Keep the capture page open until its upload is finished.' : 'Keep the browser capture page open. Select your screen and enabled inputs there.'}</p><div class="actions">${['saving','processing'].includes(status.recordingPhase) ? '<span class="muted">Processing your recording…</span>' : button(status.recording ? 'Stop and save recording' : 'Cancel setup', 'stop', {}, 'primary')}${status.recording ? nav('Add challenge', 'challenge', ids, 'quiet') : ''}</div></div>`;
  return title('LESSON / RECORDING STUDIO', 'Ready when you are.', `Set up “${l.title}” before you go on air.`, badge('Setup · not recording')) + `<div class="record-layout"><div><section class="setup-step"><div class="step-index">01</div><div><div class="eyebrow">YOUR PROJECT</div><h2>Make the environment predictable.</h2><p class="muted">${esc(l.runtimeHint || 'Nix development shell')} · ${l.environmentReady ? 'Lockfile present. Verify your shell after editing it.' : 'Lock inputs and build your shell before capture.'}</p><div class="actions">${button('Prepare environment', 'prepare-environment', ids, 'primary')}${button('Edit flake.nix', 'edit-flake', ids, 'quiet')}${button('Open project', 'open-teacher', ids, 'quiet')}</div></div></section>${!data.trusted ? `<div class="notice">Trust this workspace before running course tools. ${button('Manage workspace trust', 'trust')}</div>` : ''}<section class="setup-step"><div class="step-index">02</div><div><div class="eyebrow">CAPTURE & PREVIEW</div><h2>Choose what students will see.</h2><p class="muted">Your browser will ask for screen, microphone, and camera access. Check the previews there; capture starts after a countdown.</p>${form('record', hidden('courseId', c.id) + hidden('lessonId', l.id) + fields('Application preview URL (optional)', 'previewUrl', '', 'For example: http://localhost:5173', 'url') + (l.recorded ? '<label class="field"><span><input type="checkbox" name="replace" required> Preserve the previous take and record a replacement.</span></label>' : ''), 'Continue to capture →')}</div></section></div><aside class="session-guide"><div class="eyebrow">SESSION CHECKLIST</div><h2>One lesson. One clear flow.</h2><ol><li><strong>Prepare</strong><span>Verify tools and review Nix output.</span></li><li><strong>Capture</strong><span>Choose your screen, then count down.</span></li><li><strong>Teach</strong><span>Code naturally. Add challenges along the way.</span></li><li><strong>Review & publish</strong><span>Check your take before students see it.</span></li></ol><p class="muted">Opening a project may reload this window. Your lesson setup is kept on this device.</p></aside></div>`;

}
function marker() {
  const c = course(), l = lesson();
  const status = data.status || {};
  const existing = route.challengeId ? l?.challenges?.find(challenge => challenge.id === route.challengeId) : undefined;
  const postRecording = !status.recording;
  const meta = postRecording
    ? hidden('courseId', c?.id || '') + hidden('lessonId', l?.id || '') + hidden('challengeId', existing?.id || '') + hidden('timestampMs', route.markerTimeMs ?? Math.max(0, (status.timeMs || 0) - (status.lesson?.screenStartMs || 0)))
    : hidden('timestampMs', route.markerTimeMs ?? status.elapsedMs) + hidden('recordingStartedAt', route.recordingStartedAt ?? status.recordingStartedAt);
  const heading = existing ? 'Edit challenge' : 'Add a challenge';
  return title(postRecording ? 'Lesson challenge' : 'Recording continues while you edit', heading, `Attached at ${time(route.markerTimeMs ?? status.elapsedMs)}. This time stays fixed while you write.`) + form('challenge', meta + area('Student prompt', 'prompt', existing?.prompt || '', 'Describe what the student should change or build.') + area('Hint (optional)', 'hint', existing?.hint || '') + fields('Test command (optional)', 'testCmd', existing?.test_cmd || '', 'Leave blank for manual completion.') + fields('Time limit in seconds', 'timeLimitS', String(existing?.time_limit_s ?? 30), 'Use 0 for no time limit.', 'number') + `<label><span><input type="checkbox" name="allowSkip" ${existing?.allow_skip ? 'checked' : ''}> Allow students to skip this challenge</span></label><details><summary>Student preview</summary><div class="hero"><strong>Challenge</strong><p id="prompt-preview">Your prompt will appear here.</p><small id="check-preview">Students mark this challenge complete manually.</small></div></details>`, existing ? 'Save challenge' : 'Add challenge at this time');
}
function locationHeader(teacher) {
  const c = course(), l = lesson();
  const workspace = route.page === 'workspaces';
  const root = teacher ? 'studio' : 'learn';
  const crumbs = [nav(teacher ? 'Studio' : 'Learn', root, {}, 'link')];
  if (c && !workspace) crumbs.push(nav(c.title, 'course', { courseId: c.id }, 'link'));
  if (l && !workspace && route.page !== 'course') crumbs.push(nav(l.title, 'lesson', { courseId: c.id, lessonId: l.id }, 'link'));
  const name = ({ record: 'Recording setup', challenge: 'Challenge', 'new-course': 'New course', 'new-lesson': 'New lesson', courses: 'Your courses', workspaces: 'Snapshots', settings: 'Settings' })[route.page];
  if (name) crumbs.push(`<span aria-current="page">${esc(name)}</span>`);
  else if (crumbs.length) crumbs[crumbs.length - 1] = crumbs[crumbs.length - 1].replace('<button ', '<button aria-current="page" ');
  return `<nav class="location-path" aria-label="You are here">${crumbs.join('<span class="path-separator" aria-hidden="true">/</span>')}</nav>`;
}
let followLogs = true;
function environmentView() {
  const state = data.status?.environment;
  const c = course(), l = lesson();
  if (data.profile?.role !== 'teacher' || !state || !l || !c || !state.folder.endsWith('/' + c.id + '/' + l.id + '/starter')) return '';
  return `<section class="environment-console" aria-label="Nix environment preparation"><header><div><div class="eyebrow">LIVE ENVIRONMENT LOG</div><h2 id="environment-phase">${esc(state.phase)}</h2></div><span id="environment-running" class="badge">${state.running ? 'Running' : 'Finished'}</span></header><p class="muted">${esc(state.folder)}</p><div class="log-tools"><label><input type="checkbox" data-follow-logs ${followLogs ? 'checked' : ''}> Follow output</label>${button('Copy full log', 'copy-environment-log', { courseId: c.id, lessonId: l.id }, 'quiet')}${button('Open full log', 'open-environment-log', { courseId: c.id, lessonId: l.id }, 'quiet')}<button data-cancel-environment ${state.running ? '' : 'hidden'}>Cancel preparation</button></div><pre id="environment-log" tabindex="0" aria-label="Nix output">${esc(state.log.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ''))}</pre><small>All output is saved beside the starter folder in .scrim-environment.log. This view shows the latest 160 KB.</small></section>`;
}
function updateEnvironment(state) {
  data.status = { ...data.status, environment: state };
  const log = document.getElementById('environment-log');
  if (!app.querySelector('#environment-log')) { rememberForm(); render(); return; }
  log.textContent = state.log.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  document.getElementById('environment-phase').textContent = state.phase;
  document.getElementById('environment-running').textContent = state.running ? 'Running' : 'Finished';
  const cancel = app.querySelector('[data-cancel-environment]'); if (cancel) cancel.hidden = !state.running;
  if (followLogs) log.scrollTop = log.scrollHeight;
}
function settings() { return title('Your setup', 'Scrimba settings', 'Account details and environment configuration.') + `<div class="hero"><h2>${esc(data.profile?.username)}</h2><p class="muted">${esc(data.profile?.email)} · ${esc(data.profile?.role)}</p><div class="actions">${button('Manage account', 'account', {}, 'primary')}${button('Sign out', 'logout', {}, 'quiet')}</div></div>` + section('Course environment', `<p>Course terminals and checks use the lesson’s locked Nix environment.</p><div class="actions">${button('Course environment details', 'retry-environment')}${button('Open extension settings', 'settings')}</div>`) + section('On this device', `<p class="muted">Playback history and snapshots are stored locally. Course completion is saved to your account.</p><p><small>API: ${esc(data.apiUrl)}</small></p>`); }
function render(focus = false) {
  if (!data.profile) {
    const dev = data.development;
    const switcher = dev?.enabled ? `<div class="dev-switch"><span class="eyebrow">Development · passwordless</span><label>Switch account<select data-dev-account aria-label="Development account"><option value="">Choose account…</option>${dev.users.map(u => `<option value="${esc(u.id)}">${esc(u.username)} · ${esc(u.role)}</option>`).join('')}</select></label>${dev.error ? `<small>${esc(dev.error)}</small>` : ''}</div>` : '';
    app.innerHTML = `<main class="page">${title('Scrimba', 'Watch it. Try it. Make it yours.', 'Interactive coding lessons, right beside your editor.')}<div class="hero"><h2>Learn by changing the code</h2><p class="muted">Pause a lesson at any moment and create your own editable workspace from that exact point.</p><div class="actions">${button('Sign in', 'login', {}, 'primary')}${button('Create account', 'register', {}, 'quiet')}</div>${switcher}</div><div id="notice" class="notice error" ${notice ? '' : 'hidden'} role="alert">${esc(notice)}</div></main>`;
    return;
  }
  let body = '';
  const teacher = data.profile.role === 'teacher';
  if (!teacher && ['studio', 'courses', 'lesson', 'record', 'new-course', 'new-lesson', 'challenge'].includes(route.page)) route = { page: 'learn' };
  switch (route.page) {
    case 'learn': body = teacher ? studio() : learn(); break;
    case 'browse': body = browse(); break;
    case 'workspaces': body = workspaces(); break;
    case 'studio': body = studio(); break;
    case 'courses': body = title('', 'Your courses', 'Build a clear path through your lessons.', nav('Create course', 'new-course', {}, 'primary')) + `<div class="grid">${(data.courses || []).map(c => courseCard(c, true)).join('')}</div>`; break;
    case 'course': body = teacher ? teacherCourse(course()) : studentCourse(course()); break;
    case 'new-course': body = newCourse(); break;
    case 'new-lesson': body = newLesson(); break;
    case 'lesson': body = teacherLesson(); break;
    case 'record': body = record(); break;
    case 'challenge': body = marker(true); break;
    default: body = settings();
  }
  app.innerHTML = `<main class="page">${locationHeader(teacher)}<div id="notice" class="notice ${noticeError ? 'error' : 'success'}" ${notice ? '' : 'hidden'} role="${noticeError ? 'alert' : 'status'}">${esc(notice)}</div><div id="operation" class="notice" role="status" ${busy ? '' : 'hidden'}>${esc(operation || 'Saving your changes…')}</div>${(data.errors || []).filter(e => [route.page, 'local courses', 'workspaces'].includes(e.area)).map(e => `<div class="notice error">${esc(e.message)} <span>${button('Try again', 'refresh')}</span></div>`).join('')}${body}${environmentView()}</main>`;
  restoreForm(); setBusy();
  const custom = app.querySelector('[data-custom-runtime]'); if (custom) custom.hidden = app.querySelector('[name=template]')?.value !== 'custom';
  const log = document.getElementById('environment-log'); if (log && followLogs) log.scrollTop = log.scrollHeight;
  if (focus) { document.getElementById('page-title')?.focus({ preventScroll: true }); window.scrollTo(0, positions[key()] || 0); }
}
function setBusy() {
  for (const element of app.querySelectorAll('[data-action],button[type=submit]')) {
    if (['copy-environment-log', 'open-environment-log'].includes(element.dataset.action)) continue;
    if (busy && !Object.hasOwn(element.dataset, 'previousDisabled')) { element.dataset.previousDisabled = String(element.disabled); element.disabled = true; }
    else if (element.dataset.previousDisabled) { element.disabled = element.dataset.previousDisabled === 'true'; delete element.dataset.previousDisabled; }
  }
  app.setAttribute('aria-busy', String(busy));
}
function send(action, values) { rememberForm(); vscode.postMessage({ type: 'action', action, values }); }
app.addEventListener('click', event => {
  const card = event.target.closest('[data-card-route]');
  if (card && !event.target.closest('button, a, input, select, textarea, summary, details')) { go(JSON.parse(card.dataset.cardRoute)); return; }
  const actionCard = event.target.closest('[data-card-action]');
  if (actionCard && !event.target.closest('button, a, input, select, textarea, summary, details')) {
    send(actionCard.dataset.cardAction, JSON.parse(actionCard.dataset.cardValues || '{}'));
    return;
  }
  const target = event.target.closest('button'); if (!target) return;
  if (target.dataset.runtime) { const picker = target.closest('.runtime-picker'); picker?.querySelectorAll('[data-runtime]').forEach(card => { const selected = card === target; card.classList.toggle('selected', selected); card.setAttribute('aria-pressed', String(selected)); }); const input = picker?.parentElement?.querySelector('[name=template]'); if (input) input.value = target.dataset.runtime; const custom = app.querySelector('[data-custom-runtime]'); if (custom) custom.hidden = target.dataset.runtime !== 'custom'; rememberForm(); return; }
  if (target.dataset.route) go(JSON.parse(target.dataset.route));
  else if (target.hasAttribute('data-back')) { const previous = history.pop(); if (previous) go(previous, false); }
  else if (target.hasAttribute('data-clear-filters')) { filter = { query: '', level: '', tag: '' }; persist(); render(); }
  else if (target.hasAttribute('data-cancel-environment')) vscode.postMessage({ type: 'action', action: 'cancel-environment' });
  else if (target.dataset.action) send(target.dataset.action, JSON.parse(target.dataset.values || '{}'));
});
let draggedLesson;
app.addEventListener('dragstart', event => { const row=event.target.closest('[data-lesson-id]'); if(!row)return;draggedLesson=row.dataset.lessonId;event.dataTransfer.setData('text/plain',draggedLesson);event.dataTransfer.effectAllowed='move'; });
app.addEventListener('dragover', event => { if(draggedLesson && event.target.closest('[data-lesson-id]')) {event.preventDefault();event.dataTransfer.dropEffect='move';} });
app.addEventListener('drop', event => { const row=event.target.closest('[data-lesson-id]');if(!row || !draggedLesson || busy)return;event.preventDefault();const ids=course().lessons.map(l=>l.id);const from=ids.indexOf(draggedLesson),to=ids.indexOf(row.dataset.lessonId);if(from>=0&&to>=0&&from!==to){ids.splice(to,0,ids.splice(from,1)[0]);send('reorder',{courseId:route.courseId,lessonIds:ids});}draggedLesson=undefined; });
app.addEventListener('dragend',()=>{draggedLesson=undefined;});
app.addEventListener('submit', event => {
  const target = event.target;
  if (!target.dataset.form && !target.dataset.inlineForm) return;
  event.preventDefault();
  const values = Object.fromEntries(new FormData(target));
  for (const checkbox of target.querySelectorAll('input[type=checkbox]')) values[checkbox.name] = checkbox.checked;
  send(target.dataset.form || target.dataset.inlineForm, values);
});
app.addEventListener('input', event => {
  const target = event.target;
  if (target.dataset.filter) {
    const start = target.selectionStart, end = target.selectionEnd, id = target.id;
    filter[target.dataset.filter] = target.value; persist(); render();
    const next = document.getElementById(id); next?.focus(); if (start != null && next?.setSelectionRange) next.setSelectionRange(start, end);
  } else {
    rememberForm();
    const prompt=app.querySelector('[name=prompt]');
    const preview=document.getElementById('prompt-preview');if(preview&&prompt)preview.textContent=prompt.value || 'Your prompt will appear here.';
    const command=app.querySelector('[name=testCmd]');const check=document.getElementById('check-preview');if(check)check.textContent=command?.value.trim()?'Students run an automated check in the course environment.':'Students mark this challenge complete manually.';
  }
});
app.addEventListener('change', event => { if (event.target.hasAttribute('data-dev-account') && event.target.value) { vscode.postMessage({ type: 'dev-switch', userId: event.target.value }); return; } if (event.target.hasAttribute('data-follow-logs')) { followLogs = event.target.checked; return; } if (event.target.name === 'template') { const custom = app.querySelector('[data-custom-runtime]'); if (custom) custom.hidden = event.target.value !== 'custom'; } if (event.target.dataset.filter) { filter[event.target.dataset.filter] = event.target.value; persist(); render(); } else rememberForm(); });
window.addEventListener('message', event => {
  const message = event.data;
  if (message.type === 'environment') updateEnvironment(message.state);
  if (message.type === 'reset') { courseDetail = undefined; data = {}; drafts = {}; history = []; positions = {}; route = { page: 'learn' }; persist(); render(); }
  if (message.type === 'data') {
    rememberForm(); data = message.data;
    if (message.route && (message.route.page !== route.page || message.route.courseId !== route.courseId || message.route.lessonId !== route.lessonId)) { history.push(route); route = message.route; }
    persist(); render();
    if (route.page === 'course' && data.profile?.role !== 'teacher') vscode.postMessage({ type: 'navigate', route });
  }
  if (message.type === 'navigate') go(message.route);
  if (message.type === 'course') { if (message.course.id === route.courseId) { courseDetail = message.course; render(); } }
  if (message.type === 'status') {
    const previous = data.status?.recordingPhase; const environment = data.status?.environment; data.status = message.status; if (!data.status.environment) data.status.environment = environment;
    const timer = document.getElementById('record-timer'); if (timer) timer.textContent = time(message.status.elapsedMs);
    if (previous !== message.status.recordingPhase && ['record', 'studio', 'challenge'].includes(route.page)) { rememberForm(); render(); }
  }
  if (message.type === 'operation') {
    if (message.busy && !busy) { busy = true; operation = message.message; setBusy(); }
    else if (!message.busy) { busy = false; setBusy(); }
    else operation = message.message;
    const element = document.getElementById('operation'); if (element) { element.hidden = !busy; element.textContent = operation || 'Saving your changes…'; }
  }
  if (message.type === 'failure' || message.type === 'success') {
    notice = message.message; noticeError = message.type === 'failure';
    if (message.clearDraft) { delete drafts[key()]; skipDraft = true; persist(); }
    const element = document.getElementById('notice');
    if (element) { element.hidden = !notice; element.className = 'notice ' + (noticeError ? 'error' : 'success'); element.setAttribute('role', noticeError ? 'alert' : 'status'); element.textContent = notice; if (noticeError) element.scrollIntoView({ block: 'nearest' }); }
  }
});
render();
vscode.postMessage({ type: 'ready' });

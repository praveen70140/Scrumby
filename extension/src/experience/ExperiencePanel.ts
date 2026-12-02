import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs/promises';
import { randomUUID } from 'crypto';
import { ApiClient, AccountProfile } from '../api/ApiClient';
import { Auth } from '../api/Auth';
import { ScrimSession } from '../core/ScrimSession';
import { Paths } from '../utils/Paths';
import { WorkspaceManager } from '../workspace/WorkspaceManager';
import { prepareCourseEnvironment } from '../workspace/CourseEnvironment';
import { cancelEnvironment, environmentState, environmentLogPath, onEnvironmentChange } from '../workspace/EnvironmentTask';
import { experienceDocument } from './Html';
import { RecentLearning } from './RecentLearning';
import { exists, listWorkspaces, localCourses, readJson, writeJson } from './Library';
import { ScrimReader } from '../utils/ScrimReader';

export interface ExperienceRoute { page: string; courseId?: string; lessonId?: string; challengeId?: string; markerTimeMs?: number; recordingStartedAt?: number; }
const pages = new Set(['learn', 'browse', 'workspaces', 'studio', 'courses', 'course', 'lesson', 'new-course', 'new-lesson', 'record', 'challenge', 'settings']);

/** One editor destination; all UI, palette, and sidebar entry points share its operations. */
export class ExperiencePanel implements vscode.Disposable {
  private panel?: vscode.WebviewPanel;
  private profile?: AccountProfile;
  private generation = 0;
  private busy = false;
  private route: ExperienceRoute = { page: 'learn' };
  private tick: ReturnType<typeof setInterval>;
  private authListener: vscode.Disposable;
  private changeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changeEmitter.event;
  private data: any = {};
  private environmentListener = onEnvironmentChange(state => { this.panel?.webview.postMessage({ type: 'environment', state }); });
  private devUsers: AccountProfile[] = [];
  private devError = '';
  private switchingAccount = false;
  currentRoute(): ExperienceRoute { return this.route; }
  private developmentEnabled(): boolean { return vscode.workspace.getConfiguration('scrim').get('developmentAuth', true) === true; }
  async developmentAccounts(): Promise<{ enabled: boolean; users: AccountProfile[]; error: string }> {
    if (!this.developmentEnabled()) return { enabled: false, users: [], error: '' };
    return { enabled: true, users: this.devUsers, error: this.devError };
  }
  async switchDevelopmentAccount(userId: string): Promise<void> {
    if (!this.developmentEnabled()) throw new Error('Enable scrim.developmentAuth first.');
    if (this.switchingAccount || this.busy || !['idle', 'ready', 'failed'].includes(this.session.recordingPhase) || environmentState()?.running) throw new Error('Finish the current operation before switching accounts.');
    this.switchingAccount = true;
    try {
      const result = await this.api.request<{ token: string }>('POST', '/auth/dev/login', { userId }, false);
      await this.beforeAccountSwitch();
      await this.auth.setToken(result.token);
      this.route = { page: 'learn' };
      await this.refresh();
    } finally { this.switchingAccount = false; }
  }

  constructor(private context: vscode.ExtensionContext, private api: ApiClient, private auth: Auth,
    private ready: Promise<void>, private session: ScrimSession, readonly recent: RecentLearning,
    private execute: (command: string, ...args: any[]) => Thenable<any> = (command, ...args) => vscode.commands.executeCommand(command, ...args),
    private beforeAccountSwitch: () => Promise<void> = async () => {}) {
    this.authListener = auth.onDidChange(() => {
      this.profile = undefined;
      this.route = { page: 'learn' };
      this.data = {};
      this.recent.setAccount(undefined);
      this.generation++;
      this.panel?.webview.postMessage({ type: 'reset' });
      void this.refresh();
    });
    this.tick = setInterval(() => {
      const status = this.status();
      this.panel?.webview.postMessage({ type: 'status', status });
      this.changeEmitter.fire();
    }, 1000);
  }
  status(): any {
    return { lesson: this.session.lessonMeta, timeMs: this.session.currentTimeMs, playerState: this.session.playerState,
      route: this.route, environment: environmentState(), recording: this.session.isRecording, recordingPhase: this.session.recordingPhase,
      elapsedMs: this.session.recordingElapsedMs, recordingStartedAt: this.session.recordingStartMs, workspace: this.session.activeFork };
  }
  async identity(): Promise<AccountProfile | undefined> {
    await this.ready;
    if (!await this.auth.isLoggedIn()) return undefined;
    if (!this.profile) {
      const generation = this.generation;
      const token = await this.auth.getToken();
      const sub = token ? JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub : undefined;
      let profile: AccountProfile;
      try {
        profile = await this.api.getAccount();
        if (generation === this.generation) await this.context.globalState.update(`experience.profile.${profile.id}`, profile);
      } catch (error: any) {
        const cached = typeof sub === 'string' ? this.context.globalState.get<AccountProfile>(`experience.profile.${sub}`) : undefined;
        if (!cached || !/Unable to reach|too long|ECONN|ENOTFOUND|timed out/i.test(error.message)) throw error;
        profile = cached;
      }
      if (generation !== this.generation) return undefined;
      this.profile = profile;
      this.recent.setAccount(profile.id);
    }
    return this.profile;
  }
  async show(route?: ExperienceRoute): Promise<void> {
    if (route && pages.has(route.page)) this.route = ['challenge'].includes(route.page)
      ? { ...route, markerTimeMs: route.markerTimeMs ?? Math.max(0, this.session.currentTimeMs - (this.session.lessonMeta.screenStartMs || 0)), recordingStartedAt: this.session.recordingStartMs }
      : route;
    if (!this.panel) {
      this.panel = vscode.window.createWebviewPanel('scrumbyExperience', 'Scrumby', vscode.ViewColumn.One,
        { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [this.context.extensionUri] });
      this.panel.webview.html = experienceDocument(this.panel.webview, this.context.extensionUri);
      this.panel.webview.onDidReceiveMessage(message => { void this.handle(message); });
      this.panel.onDidDispose(() => { this.panel = undefined; });
    } else {
      this.panel.reveal(undefined, false);
      await this.panel.webview.postMessage({ type: 'navigate', route: this.route });
      await this.refresh();
    }
  }
  report(message: string): void { this.panel?.webview.postMessage({ type: 'operation', busy: true, message }); }
  async refresh(): Promise<void> {
    const generation = ++this.generation;
    try {
      const profile = await this.identity();
      if (this.developmentEnabled()) {
        try { this.devUsers = await this.api.request<AccountProfile[]>('GET', '/auth/dev/users', undefined, false); this.devError = ''; }
        catch { this.devUsers = []; this.devError = 'Account switcher unavailable. Set SCRIM_DEV_AUTH=true on a non-production backend.'; }
      } else { this.devUsers = []; this.devError = ''; }
      if (generation !== this.generation) return;
      if (!profile) {
        this.data = { profile: undefined, status: this.status() };
      } else {
        const results = await Promise.allSettled([
          this.api.getCourses(), this.api.request<any[]>('GET', '/enroll'),
          profile.role === 'teacher' ? this.api.request<any[]>('GET', '/courses/mine') : Promise.resolve([]),
          localCourses(), listWorkspaces()
        ]);
        if (generation !== this.generation) return;
        const value = (index: number) => results[index].status === 'fulfilled' ? (results[index] as PromiseFulfilledResult<any>).value : [];
        const errors = results.flatMap((result, index) => result.status === 'rejected'
          ? [{ area: ['browse', 'learn', 'courses', 'local courses', 'workspaces'][index], message: result.reason?.message ?? String(result.reason) }] : []);
        const local = value(3).filter((course: any) => !course.ownerId || course.ownerId === profile.id);
        const remote = value(2);
        const courses = remote.map((course: any) => {
          const saved = local.find((c: any) => c.id === course.id);
          return { ...course, lessons: course.lessons.map((lesson: any) => ({ ...lesson, ...saved?.lessons.find((l: any) => l.id === lesson.id),
            id: lesson.id, title: lesson.title, order_index: lesson.order_index, published: lesson.published, courseId: course.id })) };
        });
        for (const course of local) if (!courses.some((c: any) => c.id === course.id)) courses.push({ ...course, localOnly: true });
        const workspaces = value(4).map((workspace: any) => {
          const course = courses.find((course: any) => course.id === workspace.courseId) ?? value(1).find((enrollment: any) => enrollment.course.id === workspace.courseId)?.course ?? value(0).find((course: any) => course.id === workspace.courseId);
          return { ...workspace, courseTitle: course?.title ?? workspace.courseTitle };
        });
        this.data = { profile, catalog: value(0), enrollments: value(1), courses, workspaces,
          recent: this.recent.list(), errors, status: this.status(), trusted: vscode.workspace.isTrusted,
          apiUrl: vscode.workspace.getConfiguration('scrim').get('apiUrl') };
      }
      if (!environmentState() && this.profile && this.route.courseId && this.route.lessonId) {
        const owner = this.data.courses?.find((c: any) => c.id === this.route.courseId);
        if (owner?.lessons.some((l: any) => l.id === this.route.lessonId)) {
          const folder = path.join(Paths.getLessonDir(this.route.courseId, this.route.lessonId), 'starter');
          const log = await fs.readFile(environmentLogPath(folder), 'utf8').catch(() => '');
          if (log) this.data.status.environment = { folder, log: log.slice(-160000), phase: 'Previous preparation log', running: false, startedAt: 0 };
        }
      }
      this.data.development = await this.developmentAccounts();
      this.updateLocation();
      this.panel?.webview.postMessage({ type: 'data', data: this.data, route: this.route });
      this.changeEmitter.fire();
    } catch (error: any) {
      this.panel?.webview.postMessage({ type: 'failure', message: error.message });
    }
  }
  private updateLocation(): void {
    if (this.panel) this.panel.title = `Scrumby · ${({ record: 'Recording studio', course: 'Course', lesson: 'Lesson', workspaces: 'Snapshots', studio: 'Studio' } as Record<string, string>)[this.route.page] || this.route.page.replace(/-/g, ' ')}`;
    this.changeEmitter.fire();
  }
  private course(id: unknown): any {
    if (typeof id !== 'string') throw new Error('Choose a course first.');
    const course = this.data.courses?.find((c: any) => c.id === id);
    if (!course) throw new Error('This course is no longer available. Refresh the list.');
    return course;
  }
  private lesson(courseId: unknown, lessonId: unknown): any {
    const course = this.course(courseId);
    const lesson = course.lessons.find((l: any) => l.id === lessonId);
    if (!lesson) throw new Error('Choose a lesson first.');
    return { ...lesson, courseId: course.id, lessonId: lesson.id, label: lesson.title };
  }
  private text(value: unknown, max = 2000): string { return typeof value === 'string' ? value.trim().slice(0, max) : ''; }
  private async handle(message: any): Promise<void> {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'ready') { await this.refresh(); return; }
    if (message.type === 'navigate' && pages.has(message.route?.page)) {
      this.route = message.route;
      if (this.route.page === 'course' && this.profile?.role !== 'teacher' && this.route.courseId) {
        try {
          const course = await this.api.getCourse(this.route.courseId);
          if (this.route.courseId === course.id) this.panel?.webview.postMessage({ type: 'course', course });
        } catch (error: any) { this.panel?.webview.postMessage({ type: 'failure', message: error.message }); }
      }
      this.updateLocation();
      return;
    }
    if (message.type === 'dev-switch') { try { await this.switchDevelopmentAccount(message.userId); } catch (error: any) { this.panel?.webview.postMessage({ type: 'failure', message: error.message }); } return; }
    if (message.type !== 'action' || typeof message.action !== 'string') return;
    if (message.action === 'cancel-environment') { cancelEnvironment(); return; }
    if (message.action === 'refresh') { await this.refresh(); return; }
    if (message.action === 'copy-environment-log' || message.action === 'open-environment-log') {
      try {
        const lesson = this.lesson(message.values?.courseId, message.values?.lessonId);
        const file = environmentLogPath(path.join(Paths.getLessonDir(lesson.courseId, lesson.id), 'starter'));
        if (message.action === 'copy-environment-log') await vscode.env.clipboard.writeText(await fs.readFile(file, 'utf8'));
        else await vscode.window.showTextDocument(vscode.Uri.file(file));
      } catch (error: any) { this.panel?.webview.postMessage({ type: 'failure', message: error.message }); }
      return;
    }
    if (this.busy) return;
    this.busy = true;
    const action = message.action;
    const values = message.values ?? {};
    const generation = this.generation;
    this.panel?.webview.postMessage({ type: 'operation', busy: true, message: ({ record: 'Preparing the environment before capture…', 'open-teacher': 'Preparing your lesson project…', 'prepare-environment': 'Preparing the locked development shell…', publish: 'Uploading and verifying lesson files…', 'create-lesson': 'Creating your lesson project…', 'create-course': 'Creating your course…' } as Record<string, string>)[action] ?? 'Saving your changes…' });
    try {
      if (['login', 'register', 'account', 'logout', 'settings', 'trust'].includes(action)) {
        const command: Record<string, string> = { login: 'scrim.login', register: 'scrim.register', account: 'scrim.manageAccount', logout: 'scrim.logout', settings: 'workbench.action.openSettings', trust: 'workbench.trust.manage' };
        await this.execute(command[action], ...(action === 'settings' ? ['scrim'] : []));
      } else {
        const profile = await this.identity();
        if (!profile) throw new Error('Sign in to continue. Your form stays here.');
        if (['create-course', 'save-course', 'delete-course', 'create-lesson', 'save-lesson', 'delete-lesson', 'move', 'reorder', 'record', 'stop', 'challenge', 'preview', 'publish', 'open-teacher', 'retry-processing', 'prepare-environment', 'edit-flake'].includes(action) && profile.role !== 'teacher') throw new Error('This action requires a teacher account.');
        switch (action) {
          case 'create-course': {
            const title = this.text(values.title, 200);
            if (!title) throw new Error('Enter a course title.');
            const key = `experience.pendingCourse.${profile.id}`;
            let created: any = this.context.globalState.get(key);
            if (!created) { created = { id: randomUUID() }; await this.context.globalState.update(key, created); }
            created = await this.api.createCourse(title, created.id);
            await WorkspaceManager.initCourse(created.id, { ...created, title });
            await this.api.request('PUT', `/courses/${created.id}`, this.courseFields(values));
            await writeJson(path.join(Paths.getCourseDir(created.id), 'course.json'), { ...created, ...this.courseFields(values), ownerId: profile.id });
            await this.context.globalState.update(key, undefined);
            this.route = { page: 'course', courseId: created.id };
            break;
          }
          case 'save-course': {
            const course = this.course(values.courseId);
            const fields = this.courseFields(values);
            await this.api.request('PUT', `/courses/${course.id}`, fields);
            await writeJson(path.join(Paths.getCourseDir(course.id), 'course.json'), { ...course, ...fields, lessons: undefined });
            this.route = { page: 'course', courseId: course.id }; break;
          }
          case 'create-lesson': {
            const course = this.course(values.courseId);
            const title = this.text(values.title, 200);
            const template = this.text(values.template);
            if (!title) throw new Error('Enter a lesson title.');
            if (!['node-20', 'python-312', 'rust-stable', 'go-122', 'custom'].includes(template)) throw new Error('Choose a runtime.');
            const customFlake = typeof values.customFlake === 'string' ? values.customFlake.trim() : '';
            if (template === 'custom' && (!customFlake || Buffer.byteLength(customFlake) > 128000)) throw new Error('Paste a flake.nix (up to 128 KB) that provides devShells.<system>.default.');
            const key = `experience.pendingLesson.${profile.id}.${course.id}`;
            let lesson: any = this.context.globalState.get(key);
            if (!lesson) { lesson = { id: randomUUID() }; await this.context.globalState.update(key, lesson); }
            lesson = await this.api.createLesson(course.id, title, lesson.id);
            await this.api.request('PATCH', `/lessons/${lesson.id}`, { title });
            const starter = await WorkspaceManager.createStarterWorkspace(course.id, lesson.id);
            if (template === 'custom') {
              const file = path.join(starter.fsPath, 'flake.nix');
              if (!await exists(file)) await fs.writeFile(file, customFlake + '\n', { flag: 'wx' });
            } else await fs.cp(path.join(this.context.extensionPath, 'templates', template), starter.fsPath, { recursive: true, force: false, errorOnExist: false });
            await writeJson(path.join(Paths.getLessonDir(course.id, lesson.id), 'lesson.json'), { ...lesson, title, courseId: course.id, languageHint: template, runtimeHint: template });
            await this.context.globalState.update(key, undefined);
            this.route = { page: 'lesson', courseId: course.id, lessonId: lesson.id }; break;
          }
          case 'save-lesson': {
            const lesson = this.lesson(values.courseId, values.lessonId);
            const title = this.text(values.title, 200);
            if (!title) throw new Error('Enter a lesson title.');
            await this.api.request('PATCH', `/lessons/${lesson.id}`, { title });
            const file = path.join(Paths.getLessonDir(lesson.courseId, lesson.id), 'lesson.json');
            await writeJson(file, { ...await readJson(file), title }); break;
          }
          case 'delete-course': case 'delete-lesson': {
            const course = this.course(values.courseId);
            const lesson = action === 'delete-lesson' ? this.lesson(course.id, values.lessonId) : undefined;
            const title = lesson?.title ?? course.title;
            const choice = await vscode.window.showWarningMessage(`Delete “${title}” from the server? Local project files and recordings will be kept.`, { modal: true }, 'Delete from server');
            if (choice !== 'Delete from server') break;
            await this.api.request('DELETE', lesson ? `/lessons/${lesson.id}` : `/courses/${course.id}`);
            this.route = lesson ? { page: 'course', courseId: course.id } : { page: 'courses' }; break;
          }
          case 'reorder': {
            const course = this.course(values.courseId);
            if (!Array.isArray(values.lessonIds) || values.lessonIds.length !== course.lessons.length || new Set(values.lessonIds).size !== course.lessons.length || values.lessonIds.some((id: unknown) => !course.lessons.some((lesson: any) => lesson.id === id))) throw new Error('The lesson list changed. Refresh before reordering.');
            await this.api.request('PUT', `/courses/${course.id}/lessons/order`, { lessonIds: values.lessonIds }); break;
          }
          case 'move': {
            const course = this.course(values.courseId);
            const ids = course.lessons.map((l: any) => l.id);
            const from = ids.indexOf(values.lessonId), to = from + (values.direction === 'up' ? -1 : 1);
            if (from < 0 || to < 0 || to >= ids.length) break;
            [ids[from], ids[to]] = [ids[to], ids[from]];
            await this.api.request('PUT', `/courses/${course.id}/lessons/order`, { lessonIds: ids }); break;
          }
          case 'enroll': await this.api.enroll(this.text(values.courseId)); break;
          case 'play': case 'resume': {
            const lessonId = this.text(values.lessonId), courseId = this.text(values.courseId);
            const recent = action === 'resume' ? this.recent.list().find(r => r.lessonId === lessonId) : undefined;
            if (recent?.workspacePath && await exists(recent.workspacePath)) await this.execute('scrim.openFork', vscode.Uri.file(recent.workspacePath), true);
            else await this.execute('scrim.playLesson', courseId, lessonId, recent?.positionMs ?? 0); break;
          }
          case 'workspace': case 'separate-workspace': case 'reveal-workspace': case 'rename-workspace': case 'delete-workspace': {
            const workspace = this.data.workspaces?.find((w: any) => w.id === values.id && w.lessonId === values.lessonId);
            if (!workspace || !await exists(workspace.folder)) throw new Error('This workspace folder is missing. Refresh the list to remove its stale entry.');
            if (action === 'delete-workspace') {
              if (this.session.activeFork?.forkPath === workspace.folder) throw new Error('Close this workspace before moving its files to Trash.');
              const choice = await vscode.window.showWarningMessage(`Move “${workspace.label}” and its edited files to Trash? The recorded lesson stays available.`, { modal: true }, 'Move to Trash');
              if (choice === 'Move to Trash') await vscode.workspace.fs.delete(vscode.Uri.file(workspace.folder), { recursive: true, useTrash: true });
            } else if (action === 'rename-workspace') {
              const label = this.text(values.label, 120);
              if (!label) throw new Error('Enter a workspace name.');
              const file = path.join(workspace.folder, '.fork-meta.json');
              await writeJson(file, { ...await readJson(file), label });
              const currentMetadata = path.join(workspace.folder, '.scrim-workspace.json');
              const current = await readJson(currentMetadata);
              if (current) await writeJson(currentMetadata, { ...current, label });
              const active = this.session.activeFork;
              if (active && active.forkPath === workspace.folder) active.label = label;
            } else await this.execute(action === 'reveal-workspace' ? 'revealFileInOS' : action === 'separate-workspace' ? 'scrim.openForkSeparateWindow' : 'scrim.openFork', vscode.Uri.file(workspace.folder));
            break;
          }
          case 'prepare-environment': case 'edit-flake': {
            const lesson = this.lesson(values.courseId, values.lessonId);
            const folder = path.join(Paths.getLessonDir(lesson.courseId, lesson.id), 'starter');
            if (action === 'edit-flake') await vscode.window.showTextDocument(vscode.Uri.file(path.join(folder, 'flake.nix')));
            else {
              if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before preparing its environment.');
              await prepareCourseEnvironment(folder);
            }
            break;
          }
          case 'open-teacher': case 'record': case 'preview': case 'publish': {
            const lesson = this.lesson(values.courseId, values.lessonId);
            const commands: Record<string, string> = { 'open-teacher': 'scrim.openTeacherWorkspace', record: 'scrim.beginRecording', preview: 'scrim.previewLesson', publish: 'scrim.commitPublication' };
            const command = commands[action];
            await this.execute(command, { ...lesson, previewUrl: this.text(values.previewUrl), replace: values.replace === true });
            break;
          }
          case 'retry-processing': {
            const lesson = this.lesson(values.courseId, values.lessonId);
            await this.execute('scrim.retryProcessing', lesson); break;
          }
          case 'stop': await this.execute('scrim.stopRecording'); break;
          case 'challenge': {
            if (action === 'challenge' && !this.text(values.prompt, 10000)) throw new Error('Enter the challenge prompt.');
            if (this.session.isRecording && !values.challengeId) {
              await this.execute('scrim.saveChallenge', values);
              this.route = { page: 'record', courseId: this.session.lessonMeta.courseId, lessonId: this.session.lessonMeta.id };
            } else {
              await this.execute('scrim.saveLessonChallenge', values);
              this.route = { page: 'lesson', courseId: values.courseId, lessonId: values.lessonId };
            }
            break;
          }
          case 'terminal': await this.execute('scrim.openCourseTerminal'); break;
          case 'return-player': await this.execute('scrim.returnToLesson'); break;
          case 'retry-environment': await this.execute('scrim.showEnvironment'); break;
          default: throw new Error('This action is not available.');
        }
      }
      if (generation === this.generation) this.panel?.webview.postMessage({ type: 'success', message: this.successMessage(action), clearDraft: ['create-course', 'create-lesson', 'save-course', 'challenge'].includes(action) });
      await this.refresh();
    } catch (error: any) {
      this.panel?.webview.postMessage({ type: 'failure', message: error.message ?? String(error) });
    } finally {
      this.busy = false;
      this.panel?.webview.postMessage({ type: 'operation', busy: false });
    }
  }
  private courseFields(values: any): any {
    const title = this.text(values.title, 200);
    if (!title) throw new Error('Enter a course title.');
    return { title, description: this.text(values.description, 10000), tags: this.text(values.tags).split(',').map(t => t.trim()).filter(Boolean).slice(0, 20),
      level: ['beginner', 'intermediate', 'advanced'].includes(values.level) ? values.level : 'beginner' };
  }
  private successMessage(action: string): string {
    return ({ 'create-course': 'Course created.', 'create-lesson': 'Lesson created. Your starter project is ready.', 'save-course': 'Course details saved.',
      'save-lesson': 'Lesson title saved.', enroll: 'Enrolled. Choose a lesson to begin.', 'rename-workspace': 'Workspace renamed.', challenge: 'Challenge added.' } as Record<string, string>)[action] ?? '';
  }
  dispose(): void { clearInterval(this.tick); this.authListener.dispose(); this.environmentListener(); this.changeEmitter.dispose(); this.panel?.dispose(); }
}

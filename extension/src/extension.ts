import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs/promises';
import { LearningWorkspace } from './workspace/LearningWorkspace';
import { ScrimSession } from './core/ScrimSession';
import { StateManager } from './core/StateManager';
import { Paths } from './utils/Paths';
import { Recorder } from './recorder/Recorder';
import { Player } from './player/Player';
import { Downloader } from './player/Downloader';
import { PlayerPanel } from './ui/PlayerPanel';
import { BrowserPreviewPanel } from './ui/BrowserPreviewPanel';
import { StatusBar } from './ui/StatusBar';
import { ApiClient } from './api/ApiClient';
import { Auth } from './api/Auth';
import { AuthPanel } from './ui/AuthPanel';
import { ManageAccountPanel } from './ui/ManageAccountPanel';
import { ExperiencePanel } from './experience/ExperiencePanel';
import { Sidebar } from './experience/Sidebar';
import { RecentLearning } from './experience/RecentLearning';
import { Publisher } from './experience/Publisher';
import { exists, localCourses, readJson, writeJson } from './experience/Library';
import { ScrimReader } from './utils/ScrimReader';
import { ScrimWriter } from './recorder/ScrimWriter';
import { randomUUID } from 'crypto';

export async function activate(context: vscode.ExtensionContext) {
  const api = new ApiClient();
  const auth = new Auth(context.secrets, api);
  context.subscriptions.push(auth);
  const authReady = auth.init().catch(error => console.error('[Scrumby] Authentication restore failed:', error));
  const authPanel = new AuthPanel(api, auth, authReady);
  const accountPanel = new ManageAccountPanel(api, auth, authReady);
  // Authentication stays available even if optional workspace initialization fails.
  context.subscriptions.push(authPanel, accountPanel,
    vscode.commands.registerCommand('scrim.register', () => authPanel.show('signup')),
    vscode.commands.registerCommand('scrim.login', () => authPanel.show('login')),
    vscode.commands.registerCommand('scrim.manageAccount', () => accountPanel.show()));

  const session = new ScrimSession();
  const states = new StateManager(session);
  const player = new Player(context, session, states);
  const companion = new PlayerPanel(context, session, player);
  player.setPlayerPanel(companion);
  const browser = new BrowserPreviewPanel(context, session);
  const learning = new LearningWorkspace(context, session, player, companion);
  const recent = new RecentLearning(context, session);
  let interfaceOperations = 0;
  const experience = new ExperiencePanel(context, api, auth, authReady, session, recent, async (command, ...args) => {
    interfaceOperations++;
    try { return await vscode.commands.executeCommand(command, ...args); }
    finally { interfaceOperations--; }
  }, async () => {
    if (starting || stopping || loadingLesson) throw new Error('Finish preparing the current lesson before switching accounts.');
    await recent.save();
    await learning.persist();
    player.pause();
    companion.dispose();
    browser.dispose();
    states.reset();
    session.lessonMeta = { id: '', courseId: '', title: '', durationMs: 0 };
    session.lessonDir = ''; session.teacherDir = ''; session.activeFork = null;
    session.events = []; session.initialFiles = {}; session.recordingPhase = 'idle';
  });
  const sidebar = new Sidebar(context, experience);
  const publisher = new Publisher(api);
  let recorder: Recorder | undefined;
  let stopping: Promise<void> | undefined;
  let loadingLesson: Promise<void> | undefined;
  let starting = false;
  context.subscriptions.push(states, player, companion, browser, learning, recent, experience, sidebar,
    new StatusBar(session, states), vscode.window.registerWebviewViewProvider('scrim.home', sidebar));

  const command = (id: string, handler: (...args: any[]) => any) => context.subscriptions.push(vscode.commands.registerCommand(id, async (...args: any[]) => {
    try { return await handler(...args); }
    catch (error: any) { if (interfaceOperations) throw error; await vscode.window.showErrorMessage(error.message ?? String(error), 'Open Scrumby').then(choice => { if (choice) void experience.show(); }); throw error; }
  }));
  const lessonItem = async (item?: any): Promise<any | undefined> => {
    if (item?.courseId && item?.lessonId) {
      if (![item.courseId, item.lessonId].every(id => typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id))) throw new Error('Invalid lesson identifier.');
      return item;
    }
    const courses = await localCourses();
    const items = courses.flatMap(c => c.lessons.map((l: any) => ({ label: l.title, description: c.title, courseId: c.id, lessonId: l.id })));
    if (!items.length) { await experience.show({ page: 'courses' }); return undefined; }
    return vscode.window.showQuickPick(items, { placeHolder: 'Choose a lesson', matchOnDescription: true });
  };
  const editLesson = async (page: string, item?: any) => { const selected = await lessonItem(item); if (selected) await experience.show({ page, courseId: selected.courseId, lessonId: selected.lessonId }); };

  command('scrim.home', () => experience.show());
  command('scrim.catalog', () => experience.show({ page: 'browse' }));
  command('scrim.searchCatalog', () => experience.show({ page: 'browse' }));
  command('scrim.newCourse', () => experience.show({ page: 'new-course' }));
  command('scrim.newLesson', (item?: any) => experience.show({ page: 'new-lesson', courseId: item?.courseId }));
  for (const id of ['renameCourse', 'editCourseMetadata', 'deleteCourse']) command(`scrim.${id}`, (item?: any) => experience.show({ page: item?.courseId ? 'course' : 'courses', courseId: item?.courseId }));
  for (const id of ['renameLesson', 'deleteLesson', 'moveLessonUp', 'moveLessonDown', 'publishLesson']) command(`scrim.${id}`, (item?: any) => editLesson('lesson', item));
  command('scrim.enroll', (item?: any) => experience.show({ page: item?.courseId ? 'course' : 'browse', courseId: item?.courseId }));
  command('scrim.logout', async () => { await recent.save(); player.pause(); await authReady; await auth.clearToken(); });

  command('scrim.openFork', async (uri?: vscode.Uri, resume = false) => {
    if (!uri) { await experience.show({ page: 'workspaces' }); return; }
    await recent.save();
    await learning.openFork(uri, false, resume);
    recent.track();
  });
  command('scrim.openForkSeparateWindow', async (uri?: vscode.Uri) => {
    const target = uri ?? (session.activeFork ? vscode.Uri.file(session.activeFork.forkPath) : undefined);
    if (target) await learning.openFork(target, true); else await experience.show({ page: 'workspaces' });
  });
  command('scrim.manageSnapshotTrust', () => vscode.commands.executeCommand('workbench.action.manageTrust'));
  command('scrim.openCourseTerminal', () => learning.openTerminal());
  command('scrim.initializeSnapshotGit', () => learning.initializeGit());
  command('scrim.showEnvironment', async () => {
    await vscode.window.showInformationMessage('Course terminals and challenge checks use the project’s locked Nix environment. Your edits are local to the open workspace. Missing Nix or flake.lock prevents tools from running; it does not delete your work.', 'Open course terminal').then(choice => choice ? learning.openTerminal() : undefined);
  });
  command('scrim.returnToLesson', async () => { if (session.activeFork) await learning.returnToPreviousDirectory(); else if (session.lessonDir) await companion.show(session.lessonDir); else await experience.show({ page: 'learn' }); });
  command('scrim.togglePlayPause', () => { if (!session.lessonDir) return experience.show({ page: 'learn' }); if (session.playerState === 'PLAYING') player.pause(); else player.play(); });
  command('scrim.resume', () => { player.play(); });
  command('scrim.fork', async () => { if (session.lessonDir) await player.fork(); else await experience.show({ page: 'learn' }); });
  command('scrim.checkChallenge', () => player.checkChallenge());
  command('scrim.completeChallenge', () => player.completeChallenge());
  command('scrim.skipChallenge', () => player.completeChallenge(true));

  command('scrim.playLesson', async (courseId?: string, lessonId?: string, positionMs = 0) => {
    if (!courseId || !lessonId) { await experience.show({ page: 'browse' }); return; }
    if (session.recordingPhase !== 'idle' && !['ready', 'failed'].includes(session.recordingPhase)) throw new Error('Finish the active recording before opening another lesson.');
    if (loadingLesson) return loadingLesson;
    loadingLesson = Promise.resolve(vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Preparing lesson', cancellable: false }, async progress => {
      await recent.save();
      player.pause();
      const folder = await new Downloader(api).downloadLessonAssets(lessonId, message => progress.report({ message }));
      await player.loadLesson(path.join(folder, 'lesson.scrim'));
      session.lessonMeta.courseId = courseId;
      player.restorePosition((session.lessonMeta.screenStartMs || 0) + Math.max(0, Number(positionMs) || 0));
      await companion.show(folder, true);
      recent.track();
      await recent.save();
    })).then(() => {});
    try { await loadingLesson; } finally { loadingLesson = undefined; }
  });
  command('scrim.markComplete', async (courseId: string, lessonId: string, navigate = false) => {
    await api.markComplete(lessonId);
    await experience.refresh();
    if (navigate) {
      const course = await api.getCourse(courseId);
      const next = course.lessons[course.lessons.findIndex(l => l.id === lessonId) + 1];
      if (next) await vscode.commands.executeCommand('scrim.playLesson', courseId, next.id);
      else await experience.show({ page: 'course', courseId });
    }
  });
  command('scrim.openTeacherWorkspace', async (item?: any) => {
    const selected = await lessonItem(item);
    if (selected) await learning.openTeacherFolder(vscode.Uri.file(Paths.getStarterDir(selected.courseId, selected.lessonId)), selected.label || 'Lesson project');
  });
  command('scrim.startRecording', (item?: any) => editLesson('record', item ?? (session.recordingPhase !== 'idle' && session.lessonMeta.id ? { courseId: session.lessonMeta.courseId, lessonId: session.lessonMeta.id } : undefined)));
  command('scrim.beginRecording', async (item: any) => {
    if (starting || recorder || stopping) { await editLesson('record', item); return; }
    const selected = await lessonItem(item);
    if (!selected) return;
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before preparing its recording environment.');
    const folder = Paths.getLessonDir(selected.courseId, selected.lessonId);
    const profile = await experience.identity();
    if (profile?.role !== 'teacher') throw new Error('Sign in with a teacher account to record.');
    const intent = { ...selected, page: 'record', ownerId: profile.id };
    await context.globalState.update('experience.recordingIntent', intent);
    if (!await learning.openTeacherFolder(vscode.Uri.file(path.join(folder, 'starter')), selected.label || 'Lesson project')) return;
    await context.globalState.update('experience.recordingIntent', undefined);
    if (await exists(path.join(folder, 'lesson.scrim'))) {
      if (!item.replace) throw new Error('Confirm replacement in recording setup. The previous take will be preserved.');
      const take = path.join(folder, 'takes', new Date().toISOString().replace(/[:.]/g, '-'));
      await fs.mkdir(take, { recursive: true });
      for (const name of ['lesson.scrim', 'screen.webm', 'screen.mp4', 'audio.ogg', 'webcam.mp4', 'recording-state.json']) {
        if (await exists(path.join(folder, name))) await fs.copyFile(path.join(folder, name), path.join(take, name));
      }
    }
    player.pause();
    states.reset();
    session.lessonDir = '';
    session.activeFork = null;
    session.lessonMeta = { ...await readJson(path.join(folder, 'lesson.json')), id: selected.lessonId, courseId: selected.courseId, durationMs: 0 };
    session.recordingPhase = 'preparing';
    starting = true;
    const active = new Recorder(session, folder);
    recorder = active;
    void active.start(context).then(async () => {
      await vscode.commands.executeCommand('setContext', 'scrim.isRecording', true);
      if (item.previewUrl) browser.showLive(item.previewUrl);
      await experience.refresh();
    }).catch(async error => {
      if (recorder !== active) return;
      recorder = undefined;
      active.dispose();
      session.recordingPhase = 'failed';
      await writeJson(path.join(folder, 'recording-state.json'), { phase: 'failed', error: error.message });
      await vscode.window.showErrorMessage(error.message);
      await experience.refresh();
    }).finally(() => { starting = false; });
  });
  command('scrim.stopRecording', async () => {
    if (stopping) return stopping;
    const active = recorder;
    if (!active) return;
    recorder = undefined;
    const selected = { page: 'lesson', courseId: session.lessonMeta.courseId, lessonId: session.lessonMeta.id };
    stopping = (async () => {
      try { await active.stop(); }
      catch (error: any) {
        session.recordingPhase = 'failed';
        const statePath = path.join(Paths.getLessonDir(selected.courseId!, selected.lessonId!), 'recording-state.json');
        await writeJson(statePath, { ...await readJson(statePath), phase: 'failed', error: error.message });
        if (!/before it started|No screen recording|cancelled/.test(error.message)) throw error;
      } finally {
        active.dispose();
        starting = false;
        await vscode.commands.executeCommand('setContext', 'scrim.isRecording', false);
        await experience.show(selected);
      }
    })();
    try { await stopping; } finally { stopping = undefined; }
  });
  command('scrim.addChallenge', async (timestampMs?: number) => {
    let role: string | undefined;
    try { role = await vscode.commands.executeCommand<string>('getContextKeyValue', 'scrim.userRole'); } catch { role = undefined; }
    if (role !== 'teacher') throw new Error('Only teachers can add challenges.');
    return experience.show({ page: 'challenge', courseId: session.lessonMeta.courseId, lessonId: session.lessonMeta.id,
      markerTimeMs: typeof timestampMs === 'number' && Number.isFinite(timestampMs) ? Math.max(0, timestampMs - (session.lessonMeta.screenStartMs || 0)) : undefined });
  });
  const markerTime = (values: any) => {
    if (!recorder || !session.isRecording || Number(values.recordingStartedAt) !== session.recordingStartMs) throw new Error('This marker belongs to a recording that has ended. Reopen the marker form.');
    const timestamp = Number(values.timestampMs);
    if (!Number.isFinite(timestamp) || timestamp < 0 || timestamp > session.recordingElapsedMs) throw new Error('Invalid marker timestamp.');
    return timestamp;
  };
  command('scrim.saveChallenge', (values: any) => {
    const timestamp = markerTime(values), timeout = Number(values.timeLimitS);
    if (!Number.isInteger(timeout) || timeout < 0 || timeout > 600) throw new Error('Use a check time limit between 0 and 600 seconds. Use 0 for no time limit.');
    recorder!.addChallenge('ch-' + Date.now(), String(values.prompt).trim(), String(values.testCmd || '').trim(), String(values.hint || '').trim(), values.allowSkip === true, timestamp, timeout);
  });
  command('scrim.saveLessonChallenge', async (values: any) => {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before editing challenges.');
    if (![values.courseId, values.lessonId].every((id: unknown) => typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id))) throw new Error('Invalid lesson identifier.');
    const prompt = String(values.prompt || '').trim();
    if (!prompt) throw new Error('Enter the challenge prompt.');
    const timestampMs = Number(values.timestampMs);
    if (!Number.isFinite(timestampMs) || timestampMs < 0) throw new Error('Choose a valid challenge position in the recording.');
    const timeLimitS = values.timeLimitS === '' || values.timeLimitS === undefined ? 30 : Number(values.timeLimitS);
    if (!Number.isInteger(timeLimitS) || timeLimitS < 0 || timeLimitS > 600) throw new Error('Use a check time limit between 0 and 600 seconds. Use 0 for no time limit.');
    const lessonDir = Paths.getLessonDir(values.courseId, values.lessonId);
    const scrimPath = path.join(lessonDir, 'lesson.scrim');
    const scrim = await ScrimReader.read(scrimPath);
    const durationMs = Number(scrim.meta.duration_ms ?? scrim.media?.screen?.duration_ms ?? 0);
    if (timestampMs > durationMs) throw new Error('Challenge position cannot be past the end of the recording.');
    const challengeId = typeof values.challengeId === 'string' && values.challengeId.trim() ? values.challengeId : `ch-${Date.now()}-${randomUUID().slice(0, 8)}`;
    const challenge = { t: Math.round(timestampMs), type: 'challenge' as const, id: challengeId, prompt,
      hint: String(values.hint || '').trim(), test_cmd: String(values.testCmd || '').trim(), time_limit_s: timeLimitS, allow_skip: values.allowSkip === true };
    const existing = scrim.events.findIndex(event => event.type === 'challenge' && event.id === challengeId);
    if (existing >= 0) scrim.events[existing] = challenge;
    else scrim.events.push(challenge);
    scrim.events.sort((a, b) => a.t - b.t);
    await ScrimWriter.write(scrimPath, scrim);
    if (session.lessonDir === lessonDir) session.events = scrim.events;
    await experience.refresh();
  });
  command('scrim.previewLesson', async (item?: any) => {
    const selected = await lessonItem(item);
    if (!selected) return;
    const folder = Paths.getLessonDir(selected.courseId, selected.lessonId);
    if (!await exists(path.join(folder, 'screen.mp4'))) throw new Error('The recording is still processing. Open lesson review to check its status.');
    await recent.save();
    await player.loadLesson(path.join(folder, 'lesson.scrim'));
    player.restorePosition(session.lessonMeta.screenStartMs || 0);
    await companion.show(folder, true);
  });
  command('scrim.retryProcessing', async (item?: any) => {
    if (recorder || stopping || starting) throw new Error('Finish the active recording before processing another take.');
    const selected = await lessonItem(item);
    if (!selected) return;
    const folder = Paths.getLessonDir(selected.courseId, selected.lessonId);
    const statePath = path.join(folder, 'recording-state.json');
    const saved = await readJson(statePath) ?? {};
    if (!await exists(path.join(folder, 'lesson.scrim')) || !await exists(path.join(folder, 'screen.webm'))) throw new Error('This take has no complete recording to process. Preserve it and record another take.');
    const { FfmpegConverter } = await import('./utils/FfmpegConverter');
    await writeJson(statePath, { ...saved, phase: 'processing', error: undefined });
    try {
      await FfmpegConverter.convertToMp4(path.join(folder, 'screen.webm'), path.join(folder, 'screen.mp4'));
      await writeJson(statePath, { ...saved, phase: 'ready', error: undefined });
    } catch (error: any) { await writeJson(statePath, { ...saved, phase: 'failed', error: error.message }); throw error; }
  });
  command('scrim.commitPublication', async (item?: any) => {
    const selected = await lessonItem(item);
    if (!selected) return;
    const folder = Paths.getLessonDir(selected.courseId, selected.lessonId);
    try { await publisher.publish(selected.lessonId, folder, message => experience.report(message)); }
    catch (error: any) {
      const file = path.join(folder, 'recording-state.json');
      await writeJson(file, { ...await readJson(file), publicationError: error.message });
      throw error;
    }
    await experience.refresh();
  });

  try { await learning.restore(); }
  catch (error: any) { await vscode.window.showErrorMessage(`Could not restore lesson workspace: ${error.message}`); }
  const intent = context.globalState.get<any>('experience.recordingIntent');
  if (intent) {
    await context.globalState.update('experience.recordingIntent', undefined);
    const identity = await experience.identity().catch(() => undefined);
    if (identity?.id === intent.ownerId) await experience.show({ page: 'record', courseId: intent.courseId, lessonId: intent.lessonId });
  }
}
export function deactivate() {}

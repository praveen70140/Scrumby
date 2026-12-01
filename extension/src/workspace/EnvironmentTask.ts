import { spawn, ChildProcess } from 'child_process';
import * as fs from 'fs/promises';
import * as path from 'path';

export interface EnvironmentState { folder: string; phase: string; running: boolean; log: string; startedAt: number; finishedAt?: number; }
let state: EnvironmentState | undefined;
let child: ChildProcess | undefined;
let cancelled = false;
const listeners = new Set<(state: EnvironmentState) => void>();
export const environmentState = () => state;
export function onEnvironmentChange(listener: (state: EnvironmentState) => void): () => void {
  listeners.add(listener); return () => { listeners.delete(listener); };
}
function emit() { if (state) for (const listener of listeners) listener({ ...state }); }
export function cancelEnvironment() { cancelled = true; child?.kill('SIGTERM'); }
export const environmentLogPath = (folder: string) => path.join(path.dirname(folder), '.scrim-environment.log');
export async function runEnvironment(folder: string, work: (run: (args: string[], phase: string, timeout: number) => Promise<void>) => Promise<void>): Promise<void> {
  if (state?.running) throw new Error('An environment is already being prepared. Wait for it to finish or cancel it.');
  state = { folder, phase: 'Checking project', running: true, log: '', startedAt: Date.now() };
  cancelled = false;
  let writes = Promise.resolve();
  let writeError: unknown;
  const append = (text: string) => {
    state!.log = (state!.log + text).slice(-160000);
    writes = writes.then(() => fs.appendFile(environmentLogPath(folder), text)).catch(error => { writeError = error; });
    emit();
  };
  emit();
  try {
    await fs.writeFile(environmentLogPath(folder), '');
    await work(async (args, phase, timeout) => {
      if (cancelled) throw new Error('Environment preparation cancelled.');
      state!.phase = phase;
      append(`\n› ${phase}\n$ nix ${args.join(' ')}\n`);
      await new Promise<void>((resolve, reject) => {
        child = spawn('nix', args, { cwd: folder, stdio: ['ignore', 'pipe', 'pipe'] });
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; child?.kill('SIGTERM'); }, timeout);
        child.stdout?.setEncoding('utf8'); child.stderr?.setEncoding('utf8');
        child.stdout?.on('data', append); child.stderr?.on('data', append);
        child.once('error', error => { clearTimeout(timer); reject(error); });
        child.once('close', code => {
          clearTimeout(timer); child = undefined;
          if (cancelled) reject(new Error('Environment preparation cancelled.'));
          else if (timedOut) reject(new Error(`${phase} timed out. Review the log and retry.`));
          else if (code !== 0) reject(new Error(`Nix exited with status ${code}. Review the log for the failing input or package.`));
          else resolve();
        });
      });
    });
    state.phase = 'Environment ready';
    append('\n✓ Locked development shell verified.\n');
  } catch (error: any) {
    state.phase = cancelled ? 'Cancelled' : 'Preparation failed';
    append(`\n${error.message}\n`);
    throw error;
  } finally {
    state.running = false; state.finishedAt = Date.now(); emit();
    await writes;
    if (writeError) throw new Error(`Could not save the environment log: ${String(writeError)}`);
  }
}

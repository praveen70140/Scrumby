import * as childProcess from 'child_process';
import * as util from 'util';

import { developArgs, requireEnvironment } from '../workspace/CourseEnvironment';

const execFile = util.promisify(childProcess.execFile);

export interface ChallengeResult {
  passed: boolean;
  output: string;
  category?: 'environment' | 'timeout' | 'test';
}

export class ChallengeRunner {
  public async runChallenge(testCmd: string, workspacePath: string, timeoutMs = 30000): Promise<ChallengeResult> {
    const command = testCmd.trim();
    if (!command) return { passed: false, output: 'No challenge test command was configured.' };

    try { await requireEnvironment(workspacePath); }
    catch (error: any) { return { passed: false, output: error.message, category: 'environment' }; }
    try {
      const args = [...developArgs(workspacePath), '--command', 'sh', '-c', command];
      const executable = 'nix';
      const options: childProcess.ExecFileOptions = {
        cwd: workspacePath,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      };
      if (timeoutMs > 0) options.timeout = timeoutMs;
      const { stdout, stderr } = await execFile(executable, args, options);
      return { passed: true, output: [stdout, stderr].filter(Boolean).join('\n') || 'Passed successfully.' };
    } catch (error: any) {
      return {
        passed: false,
        category: error.killed || error.code === 'ETIMEDOUT' ? 'timeout' : 'test',
        output: [error?.stdout, error?.stderr, error?.message].filter(Boolean).join('\n') || 'Test failed.',
      };
    }
  }
}

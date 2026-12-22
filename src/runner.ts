/**
 * Mutant Runner - Safely tests one mutant at a time by temporarily
 * writing mutated source, running tests, and ALWAYS restoring original.
 */

import { spawn } from 'child_process';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { resolve } from 'path';
import { Mutant, MutantStatus, applyMutant } from './mutator.js';

export interface RunResult {
  status: MutantStatus;
  durationMs: number;
  output: string;
  error?: string;
}

/**
 * Runs tests (Vitest or Pytest) and returns stdout/stderr and exit code.
 */
export function runVitest(targetDir: string, timeoutMs: number = 60000, testFilePath?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((res) => {
    const isPython = testFilePath ? testFilePath.endsWith('.py') : false;
    let command = process.execPath;
    let args: string[];

    if (isPython) {
      command = 'python';
      args = ['-m', 'pytest', testFilePath!];
    } else {
      const localVitest = resolve(targetDir, 'node_modules/vitest/vitest.mjs');
      const rootVitest = resolve(process.cwd(), 'node_modules/vitest/vitest.mjs');
      const vitestPath = existsSync(localVitest) ? localVitest : rootVitest;
      const cwd = existsSync(localVitest) ? targetDir : process.cwd();

      args = [vitestPath, 'run'];
      if (testFilePath) {
        args.push(testFilePath);
      }

      const proc = spawn(command, args, {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, NO_COLOR: '1' },
        timeout: timeoutMs,
      }) as import('child_process').ChildProcessWithoutNullStreams;

      let stdout = '';
      let stderr = '';

      proc.stdout.on('data', (data: Buffer) => { stdout += data.toString(); });
      proc.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });

      proc.on('close', (code: number | null) => {
        res({ code: code ?? 1, stdout, stderr });
      });

      proc.on('error', (err: Error) => {
        res({ code: 1, stdout, stderr: stderr + err.message });
      });
      return;
    }

    const proc = spawn(command, args, {
      cwd: targetDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, NO_COLOR: '1' },
      timeout: timeoutMs,
    }) as import('child_process').ChildProcessWithoutNullStreams;

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (data: Buffer) => { stdout += data.toString(); });
    proc.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });

    proc.on('close', (code: number | null) => {
      res({ code: code ?? 1, stdout, stderr });
    });

    proc.on('error', (err: Error) => {
      res({ code: 1, stdout, stderr: stderr + err.message });
    });
  });
}

/**
 * Recovers any mutated files left from a previous interrupted run.
 */
export async function recoverMutatedFiles(targetDir: string, mutants: Mutant[]): Promise<string[]> {
  const recovered: string[] = [];
  for (const mutant of mutants) {
    const filePath = resolve(targetDir, mutant.file);
    if (!existsSync(filePath)) continue;

    const current = readFileSync(filePath, 'utf-8');
    if (current.includes(mutant.mutated) && !current.includes(mutant.original)) {
      const original = applyMutant(current, {
        ...mutant,
        original: mutant.mutated,
        mutated: mutant.original,
      });
      writeFileSync(filePath, original, 'utf-8');
      recovered.push(mutant.file);
    }
  }
  return recovered;
}

/**
 * Safely tests a single mutant.
 */
export async function runMutant(
  mutant: Mutant,
  targetDir: string,
  options: { timeoutMs?: number; paceMs?: number } = {}
): Promise<RunResult> {
  const { timeoutMs = 60000, paceMs = 0 } = options;
  const filePath = resolve(targetDir, mutant.file);
  const startTime = Date.now();

  const originalContent = readFileSync(filePath, 'utf-8');

  if (!originalContent.includes(mutant.original)) {
    return {
      status: 'error',
      durationMs: Date.now() - startTime,
      output: '',
      error: `Original text not found in ${mutant.file}: expected "${mutant.original}"`,
    };
  }

  const mutatedContent = applyMutant(originalContent, mutant);

  try {
    writeFileSync(filePath, mutatedContent, 'utf-8');

    if (paceMs > 0) {
      await new Promise((r) => setTimeout(r, paceMs));
    }

    const testFile = resolve(targetDir, mutant.file.replace(/\.(ts|js|tsx|jsx)$/, '.test.ts'));
    const result = await runVitest(targetDir, timeoutMs, existsSync(testFile) ? testFile : undefined);
    const durationMs = Date.now() - startTime;

    if (result.code === 0) {
      return {
        status: 'survived',
        durationMs,
        output: result.stdout + result.stderr,
      };
    } else {
      return {
        status: 'killed',
        durationMs,
        output: result.stdout + result.stderr,
      };
    }
  } catch (error) {
    const durationMs = Date.now() - startTime;
    return {
      status: 'error',
      durationMs,
      output: '',
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    try {
      writeFileSync(filePath, originalContent, 'utf-8');
    } catch (restoreError) {
      console.error(`CRITICAL: Failed to restore ${filePath}:`, restoreError);
    }
  }
}

/**
 * Runs multiple mutants sequentially.
 */
export async function runMutants(
  mutants: Mutant[],
  targetDir: string,
  onProgress: (mutant: Mutant, result: RunResult) => void,
  options: { timeoutMs?: number; paceMs?: number; signal?: AbortSignal } = {}
): Promise<RunResult[]> {
  const results: RunResult[] = [];

  for (const mutant of mutants) {
    if (options.signal?.aborted) {
      results.push({
        status: 'error',
        durationMs: 0,
        output: '',
        error: 'Aborted by signal',
      });
      break;
    }

    const result = await runMutant(mutant, targetDir, options);
    results.push(result);
    onProgress(mutant, result);

    if (options.paceMs && options.paceMs > 0) {
      await new Promise((r) => setTimeout(r, options.paceMs));
    }
  }

  return results;
}

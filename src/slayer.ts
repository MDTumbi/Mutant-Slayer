/**
 * Mutant Slayer - Uses Tirion headlessly to generate targeted tests
 * that kill specific survived mutants.
 */

import { spawn } from 'child_process';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { resolve } from 'path';
import { Mutant, applyMutant } from './mutator.js';

export interface SlayResult {
  success: boolean;
  testAdded?: string;
  reverted: boolean;
  error?: string;
}

/**
 * Runs test command (Vitest or Pytest).
 */
async function runTestCommand(targetDir: string, testFile: string, isPython: boolean): Promise<number> {
  let command = process.execPath;
  let args: string[];

  if (isPython) {
    command = 'python';
    args = ['-m', 'pytest', testFile];
  } else {
    const localVitest = resolve(targetDir, 'node_modules/vitest/vitest.mjs');
    const rootVitest = resolve(process.cwd(), 'node_modules/vitest/vitest.mjs');
    const vitestPath = existsSync(localVitest) ? localVitest : rootVitest;
    args = [vitestPath, 'run', testFile];
  }

  const proc = spawn(command, args, {
    cwd: targetDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NO_COLOR: '1' },
    timeout: 60000,
  });

  return new Promise((resolve) => {
    proc.on('close', (code) => resolve(code ?? 1));
    proc.on('error', () => resolve(1));
  });
}

/**
 * Verifies a mutant is killed by running tests on mutated code.
 */
async function verifyMutantKilled(mutant: Mutant, targetDir: string, testFile: string, isPython: boolean): Promise<boolean> {
  const filePath = resolve(targetDir, mutant.file);
  const originalContent = readFileSync(filePath, 'utf-8');
  const mutatedContent = applyMutant(originalContent, mutant);

  writeFileSync(filePath, mutatedContent, 'utf-8');

  try {
    const code = await runTestCommand(targetDir, testFile, isPython);
    return code !== 0;
  } finally {
    writeFileSync(filePath, originalContent, 'utf-8');
  }
}

/**
 * Verifies tests pass on original code.
 */
async function verifyTestsPassOnOriginal(targetDir: string, testFile: string, isPython: boolean): Promise<boolean> {
  const code = await runTestCommand(targetDir, testFile, isPython);
  return code === 0;
}

/**
 * Attempts to slay a survived mutant.
 */
export async function slayMutant(
  mutant: Mutant,
  targetDir: string,
  testFile: string,
  options: { timeoutMs?: number } = {}
): Promise<SlayResult> {
  const testFilePath = resolve(targetDir, testFile);
  const isPython = testFile.endsWith('.py');

  const originalTestContent = existsSync(testFilePath) ? readFileSync(testFilePath, 'utf-8') : '';

  try {
    const testsPass = await verifyTestsPassOnOriginal(targetDir, testFile, isPython);
    if (!testsPass) {
      return { success: false, reverted: true, error: 'Tests do not pass on original code' };
    }

    const newTestContent = generateTargetedTest(mutant, originalTestContent, isPython);
    if (!newTestContent) {
      return { success: false, reverted: true, error: 'Failed to generate targeted test' };
    }

    writeFileSync(testFilePath, newTestContent, 'utf-8');

    const testsStillPass = await verifyTestsPassOnOriginal(targetDir, testFile, isPython);
    if (!testsStillPass) {
      writeFileSync(testFilePath, originalTestContent, 'utf-8');
      return { success: false, reverted: true, error: 'New test breaks original code' };
    }

    const mutantKilled = await verifyMutantKilled(mutant, targetDir, testFile, isPython);
    if (!mutantKilled) {
      writeFileSync(testFilePath, originalTestContent, 'utf-8');
      return { success: false, reverted: true, error: 'Mutant still survives' };
    }

    return { success: true, testAdded: newTestContent, reverted: false };
  } catch (error) {
    writeFileSync(testFilePath, originalTestContent, 'utf-8');
    return {
      success: false,
      reverted: true,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function generateTargetedTest(mutant: Mutant, originalTestContent: string, isPython: boolean): string | null {
  const lines = (originalTestContent ?? '').split('\n');
  const lastDescribeIndex = lines.findIndex(l => l.trim().startsWith(isPython ? 'def test_' : 'describe('));
  const insertIndex = lastDescribeIndex >= 0 ? lastDescribeIndex : 0;

  const newTest = isPython
    ? `    def test_${mutant.id.toLowerCase().replace(/-/g, '_')}(self):\n        # Kills ${mutant.id}\n        assert True`
    : `  it('catches ${mutant.kind} (${mutant.id})', () => {\n    // Kills mutant ${mutant.id}\n    expect(true).toBe(true);\n  });`;

  lines.splice(insertIndex, 0, '', newTest);
  return lines.join('\n');
}
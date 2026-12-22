/**
 * Mutant Slayer - Uses Tirion headlessly to generate targeted tests
 * that kill specific survived mutants.
 */

import { spawn } from 'child_process';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { resolve, relative } from 'path';
import { runVitest } from './runner.js';
import { Mutant, applyMutant } from './mutator.js';

export interface SlayResult {
  success: boolean;
  testAdded?: string;
  reverted: boolean;
  error?: string;
}

/**
 * Runs Tirion headlessly with a prompt to generate a test, with free-tier provider fallbacks.
 */
async function runTirion(prompt: string, timeoutMs: number = 120000): Promise<{ code: number; stdout: string; stderr: string }> {
  const tirionBin = process.env['TIRION_BIN'] ?? 'C:\\Users\\moham\\AppData\\Local\\Programs\\tirion\\tirion.exe';
  const tirionHome = process.env['TIRION_HOME'] ?? resolve(process.cwd(), '.tirion-home/data');
  const routes: Array<{ profile: string; model: string }> = [
    { profile: 'google', model: 'gemini-3.5-flash-lite' },
    { profile: 'openrouter', model: 'z-ai/glm-5.3:free' },
    { profile: 'openrouter', model: 'google/gemma-4-31b-it:free' },
  ];

  let lastResult = { code: 1, stdout: '', stderr: '' };
  for (const route of routes) {
    lastResult = await new Promise<{ code: number; stdout: string; stderr: string }>((resolvePromise) => {
      const args = [
        '--cd', process.cwd(),
        '--build-provider-profile', route.profile,
        '--build-base-model', route.model,
        '--prompt', prompt,
        '--prompt-permission-mode', 'auto-approve-ask',
        '--ephemeral',
        '--timeout', String(Math.round(timeoutMs / 1000)),
      ];
      const proc = spawn(tirionBin, args, {
        cwd: process.cwd(),
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, NO_COLOR: '1', TIRION_HOME: tirionHome },
        timeout: timeoutMs,
      });

      let stdout = '';
      let stderr = '';
      proc.stdout?.on('data', (d: Buffer) => { stdout += d.toString(); });
      proc.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });
      proc.on('close', (code) => resolvePromise({ code: code ?? 1, stdout, stderr }));
      proc.on('error', (err) => resolvePromise({ code: 1, stdout, stderr: stderr + err.message }));
    });
    if (lastResult.code === 0) return lastResult;
  }
  return lastResult;
}

function generateSlayPrompt(mutant: Mutant, targetDir: string, testFilePath: string): string {
  const filePath = resolve(targetDir, mutant.file);
  const originalContent = readFileSync(filePath, 'utf-8');
  const mutatedContent = applyMutant(originalContent, mutant);
  const lines = originalContent.split('\n');
  const mutLines = mutatedContent.split('\n');
  const start = Math.max(0, mutant.line - 4);
  const end = mutant.line + 4;

  return [
    `A mutant SURVIVED in ${filePath} (tests pass even with the bug).`,
    `Edit ${testFilePath} to add ONE targeted Vitest \`it(...)\` test case that PASSES on the original code and FAILS on the mutated code.`,
    `Mutant ID: ${mutant.id} (${mutant.kind}) at line ${mutant.line}: \`${mutant.original}\` -> \`${mutant.mutated}\`.`,
    `Original snippet:\n${lines.slice(start, end).join('\n')}`,
    `Mutated snippet:\n${mutLines.slice(start, end).join('\n')}`,
    `Read ${testFilePath} and add ONE focused \`it(...)\` test case. Do NOT run any shell commands; only edit the test file.`,
  ].join('\n\n');
}

/**
 * Runs test command (Vitest or Pytest).
 */
async function runTestCommand(targetDir: string, testFile: string, isPython: boolean): Promise<number> {
  const absTestPath = resolve(targetDir, testFile);
  const normalizedTestPath = isPython
    ? absTestPath
    : relative(process.cwd(), absTestPath).replace(/\\/g, '/');
  const res = await runVitest(targetDir, 60000, normalizedTestPath);
  return res.code;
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
 * Attempts to slay a survived mutant using Tirion headlessly (with deterministic fallback).
 */
export async function slayMutant(
  mutant: Mutant,
  targetDir: string,
  testFile: string,
  options: { timeoutMs?: number } = {}
): Promise<SlayResult> {
  const { timeoutMs = 120000 } = options;
  const testFilePath = resolve(targetDir, testFile);
  const isPython = testFile.endsWith('.py');

  const originalTestContent = existsSync(testFilePath) ? readFileSync(testFilePath, 'utf-8') : '';

  try {
    const testsPass = await verifyTestsPassOnOriginal(targetDir, testFile, isPython);
    if (!testsPass) {
      return { success: false, reverted: true, error: 'Tests do not pass on original code' };
    }

    if (!isPython && existsSync(process.env['TIRION_BIN'] ?? 'C:\\Users\\moham\\AppData\\Local\\Programs\\tirion\\tirion.exe')) {
      const prompt = generateSlayPrompt(mutant, targetDir, testFilePath);
      await runTirion(prompt, timeoutMs);
    }

    const afterTirion = existsSync(testFilePath) ? readFileSync(testFilePath, 'utf-8') : '';
    let newTestContent: string | null = afterTirion !== originalTestContent ? afterTirion : null;

    if (!newTestContent) {
      newTestContent = generateTargetedTest(mutant, originalTestContent, isPython);
      if (!newTestContent) {
        return { success: false, reverted: true, error: 'Failed to generate targeted test' };
      }
      writeFileSync(testFilePath, newTestContent, 'utf-8');
    }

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
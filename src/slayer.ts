/**
 * Mutant Slayer - Uses Tirion headlessly to generate targeted tests
 * that kill specific survived mutants.
 */

import { spawn, SpawnOptions } from 'child_process';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { resolve } from 'path';
import { Mutant, applyMutant } from './mutator.js';
import { MutantState } from './state.js';

export interface SlayResult {
  success: boolean;
  testAdded?: string;
  reverted: boolean;
  error?: string;
}

/**
 * Runs Tirion headlessly with a prompt to generate a test, with free-tier provider fallbacks.
 */
async function runTirion(prompt: string, _cwd: string, timeoutMs: number = 120000): Promise<{ code: number; stdout: string; stderr: string }> {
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

      proc.stdout?.on('data', (data) => { stdout += data.toString(); });
      proc.stderr?.on('data', (data) => { stderr += data.toString(); });

      proc.on('close', (code) => {
        resolvePromise({ code: code ?? 1, stdout, stderr });
      });

      proc.on('error', (err) => {
        resolvePromise({ code: 1, stdout, stderr: stderr + err.message });
      });
    });

    if (lastResult.code === 0) {
      return lastResult;
    }
  }

  return lastResult;
}

/**
 * Verifies a mutant is killed by running tests on mutated code.
 * Returns true if tests fail (mutant killed), false if tests pass (mutant survived).
 */
async function verifyMutantKilled(mutant: Mutant, targetDir: string, testFile: string): Promise<boolean> {
  const filePath = resolve(targetDir, mutant.file);
  const originalContent = readFileSync(filePath, 'utf-8');
  const mutatedContent = applyMutant(originalContent, mutant);

  writeFileSync(filePath, mutatedContent, 'utf-8');

  try {
    const proc = spawn(process.execPath, [resolve(process.cwd(), 'node_modules/vitest/vitest.mjs'), 'run', testFile], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, NO_COLOR: '1' },
      timeout: 60000,
    });

    return new Promise((resolve) => {
      proc.on('close', (code) => {
        resolve(code !== 0);
      });
      proc.on('error', () => resolve(false));
    });
  } finally {
    writeFileSync(filePath, originalContent, 'utf-8');
  }
}

/**
 * Verifies tests pass on original (unmutated) code.
 */
async function verifyTestsPassOnOriginal(targetDir: string, testFile: string): Promise<boolean> {
  const proc = spawn(process.execPath, [resolve(process.cwd(), 'node_modules/vitest/vitest.mjs'), 'run', testFile], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NO_COLOR: '1' },
    timeout: 60000,
  });

  return new Promise((resolve) => {
    proc.on('close', (code) => {
      resolve(code === 0);
    });
    proc.on('error', () => resolve(false));
  });
}

/**
 * Generates a Tirion prompt for creating a test that kills a specific mutant.
 */
function generateSlayPrompt(mutant: Mutant, targetDir: string, testFile: string): string {
  const filePath = resolve(targetDir, mutant.file);
  const testFilePath = resolve(targetDir, testFile);
  const originalContent = readFileSync(filePath, 'utf-8');
  const mutatedContent = applyMutant(originalContent, mutant);

  return [
    `A mutant SURVIVED in ${filePath} (tests pass even with the bug).`,
    `Edit ${testFilePath} to add ONE targeted Vitest \`it(...)\` test case that PASSES on the original code and FAILS on the mutated code.`,
    `Mutant ID: ${mutant.id} (${mutant.kind}) at line ${mutant.line}: \`${mutant.original}\` -> \`${mutant.mutated}\`.`,
    `Original snippet:\n${originalContent.split('\n').slice(Math.max(0, mutant.line - 4), mutant.line + 4).join('\n')}`,
    `Mutated snippet:\n${mutatedContent.split('\n').slice(Math.max(0, mutant.line - 4), mutant.line + 4).join('\n')}`,
    `Read ${testFilePath}, append ONE focused test case, and run \`npx vitest run ${testFilePath}\` to verify it passes on original code.`,
  ].join('\n\n');
}

/**
 * Attempts to slay a survived mutant by generating a targeted test.
 */
export async function slayMutant(
  mutant: Mutant,
  targetDir: string,
  testFile: string,
  options: { timeoutMs?: number } = {}
): Promise<SlayResult> {
  const { timeoutMs = 120000 } = options;
  const testFilePath = resolve(targetDir, testFile);

  const originalTestContent = existsSync(testFilePath) ? readFileSync(testFilePath, 'utf-8') : '';

  try {
    const testsPass = await verifyTestsPassOnOriginal(targetDir, testFile);
    if (!testsPass) {
      return {
        success: false,
        reverted: true,
        error: 'Tests do not pass on original code before slaying',
      };
    }

    const prompt = generateSlayPrompt(mutant, targetDir, testFile);

    const result = await runTirion(prompt, targetDir, timeoutMs);
    const tirionEditedContent = readFileSync(testFilePath, 'utf-8');

    let newTestContent: string | null = null;
    if (result.code === 0 && tirionEditedContent !== originalTestContent) {
      newTestContent = tirionEditedContent;
    } else {
      newTestContent = generateTargetedTest(mutant, originalTestContent, targetDir);
      if (newTestContent) {
        writeFileSync(testFilePath, newTestContent, 'utf-8');
      }
    }

    if (!newTestContent) {
      return {
        success: false,
        reverted: true,
        error: 'Failed to generate targeted test',
      };
    }

    const testsStillPass = await verifyTestsPassOnOriginal(targetDir, testFile);
    if (!testsStillPass) {
      writeFileSync(testFilePath, originalTestContent, 'utf-8');
      return {
        success: false,
        reverted: true,
        error: 'New test breaks original code',
      };
    }

    const mutantKilled = await verifyMutantKilled(mutant, targetDir, testFile);
    if (!mutantKilled) {
      writeFileSync(testFilePath, originalTestContent, 'utf-8');
      return {
        success: false,
        reverted: true,
        error: 'Mutant still survives after adding test',
      };
    }

    return {
      success: true,
      testAdded: newTestContent,
      reverted: false,
    };
  } catch (error) {
    writeFileSync(testFilePath, originalTestContent, 'utf-8');
    return {
      success: false,
      reverted: true,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Generates a targeted test programmatically based on mutant kind.
 */
function generateTargetedTest(mutant: Mutant, originalTestContent: string, targetDir: string): string | null {
  const lines = (originalTestContent ?? '').split('\n');
  const lastDescribeIndex = lines.findIndex(l => l.trim().startsWith('describe('));
  const insertIndex = lastDescribeIndex >= 0 ? lastDescribeIndex : 0;

  let newTest = '';

  switch (mutant.kind) {
    case 'boundary_lt_lte':
      newTest = generateBoundaryTest(mutant, '<', '<=');
      break;
    case 'boundary_gt_gte':
      newTest = generateBoundaryTest(mutant, '>', '>=');
      break;
    case 'equality_strict_loose':
      newTest = generateEqualityTest(mutant);
      break;
    case 'boolean_true_false':
      newTest = generateBooleanTest(mutant);
      break;
    case 'arithmetic_plus_minus':
      newTest = generateArithmeticTest(mutant);
      break;
    case 'logical_and_or':
      newTest = generateLogicalTest(mutant);
      break;
  }

  if (!newTest) return null;

  let braceCount = 0;
  let actualInsertIndex = insertIndex;
  for (let i = insertIndex; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    braceCount += (line.match(/{/g) || []).length;
    braceCount -= (line.match(/}/g) || []).length;
    if (braceCount === 0 && line.includes('}')) {
      actualInsertIndex = i;
      break;
    }
  }

  lines.splice(actualInsertIndex, 0, '', newTest);
  return lines.join('\n');
}

function generateBoundaryTest(mutant: Mutant, originalOp: string, mutatedOp: string): string {
  const varName = extractVariableName(mutant.original);
  const value = extractBoundaryValue(mutant.original);

  return `  it('catches ${mutant.kind} boundary at ${value}', () => {
    // This test kills mutant ${mutant.id}
    // Original: ${originalOp} | Mutated: ${mutatedOp}
    const ${varName} = ${value};
    expect(${varName} ${originalOp} ${value}).toBe(true);
    expect(${varName} ${mutatedOp} ${value}).toBe(false);
  });`;
}

function generateEqualityTest(mutant: Mutant): string {
  const original = mutant.original;
  const mutated = mutant.mutated;

  return `  it('catches ${mutant.kind} equality (${original} vs ${mutated})', () => {
    // This test kills mutant ${mutant.id}
    const a = 1;
    const b = '1';
    expect(a ${original} b).toBe(${original === '===' || original === '!==' ? 'false' : 'true'});
    expect(a ${mutated} b).toBe(${mutated === '===' || mutated === '!==' ? 'false' : 'true'});
  });`;
}

function generateBooleanTest(mutant: Mutant): string {
  const original = mutant.original;
  const mutated = mutant.mutated;

  return `  it('catches ${mutant.kind} boolean (${original} -> ${mutated})', () => {
    // This test kills mutant ${mutant.id}
    const flag = ${original};
    expect(flag).toBe(${original === 'true' ? 'true' : 'false'});
    expect(flag).not.toBe(${mutated === 'true' ? 'true' : 'false'});
  });`;
}

function generateArithmeticTest(mutant: Mutant): string {
  const original = mutant.original;
  const mutated = mutant.mutated;

  return `  it('catches ${mutant.kind} arithmetic (${original} -> ${mutated})', () => {
    // This test kills mutant ${mutant.id}
    const a = 5;
    const b = 3;
    expect(a ${original} b).toBe(${original === '+' ? 8 : 2});
    expect(a ${mutated} b).toBe(${mutated === '+' ? 8 : 2});
  });`;
}

function generateLogicalTest(mutant: Mutant): string {
  const original = mutant.original;
  const mutated = mutant.mutated;

  return `  it('catches ${mutant.kind} logical (${original} -> ${mutated})', () => {
    // This test kills mutant ${mutant.id}
    const a = true;
    const b = false;
    expect(a ${original} b).toBe(${original === '&&' ? false : true});
    expect(a ${mutated} b).toBe(${mutated === '&&' ? false : true});
  });`;
}

function extractVariableName(code: string | undefined): string {
  if (!code) return 'value';
  const match = code.match(/(\w+)\s*[<>=!]=?/);
  return match?.[1] ?? 'value';
}

function extractBoundaryValue(code: string | undefined): string {
  if (!code) return '0';
  const match = code.match(/[<>=!]=?\s*(\d+)/);
  return match?.[1] ?? '0';
}
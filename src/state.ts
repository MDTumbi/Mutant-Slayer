/**
 * Atomic, crash-safe JSON checkpoint persistence for mutant tracking.
 * Ensures no work is repeated after a mid-job crash/restart.
 */

import { writeFileSync, readFileSync, existsSync, mkdirSync, renameSync, rmSync } from 'fs';
import { resolve, dirname } from 'path';
import { randomBytes } from 'crypto';

import type { MutantStatus } from './mutator.js';

export type { MutantStatus };

export interface MutantState {
  id: string;
  status: MutantStatus;
  file: string;
  kind: string;
  original: string;
  mutated: string;
  line: number;
  column: number;
  startedAt?: string;
  completedAt?: string;
  testResult?: {
    passed: boolean;
    durationMs: number;
    error?: string;
  };
  attempts: number;
}

export interface CheckpointData {
  version: number;
  createdAt: string;
  updatedAt: string;
  targetDir: string;
  mutants: Record<string, MutantState>;
  stats: {
    total: number;
    pending: number;
    killed: number;
    survived: number;
    slayed: number;
    skipped: number;
  };
}

const CURRENT_VERSION = 1;
const STATE_DIR = '.omega';
const STATE_FILE = 'mutant-state.json';
const TEMP_SUFFIX = '.tmp';
const BACKUP_SUFFIX = '.bak';

/**
 * Ensures the state directory exists.
 */
function ensureStateDir(rootDir: string): string {
  const stateDir = resolve(rootDir, STATE_DIR);
  if (!existsSync(stateDir)) {
    mkdirSync(stateDir, { recursive: true });
  }
  return stateDir;
}

/**
 * Gets the full path to the state file.
 */
function getStateFilePath(rootDir: string): string {
  return resolve(ensureStateDir(rootDir), STATE_FILE);
}

/**
 * Gets the full path to a temp file for atomic writes.
 */
function getTempFilePath(rootDir: string): string {
  const random = randomBytes(8).toString('hex');
  return resolve(ensureStateDir(rootDir), `${STATE_FILE}.${random}${TEMP_SUFFIX}`);
}

/**
 * Creates initial checkpoint data.
 */
export function createInitialCheckpoint(targetDir: string, mutants: Array<{ id: string; file: string; kind: string; original: string; mutated: string; line: number; column: number }>): CheckpointData {
  const now = new Date().toISOString();
  const mutantStates: Record<string, MutantState> = {};

  for (const m of mutants) {
    mutantStates[m.id] = {
      id: m.id,
      status: 'pending',
      file: m.file,
      kind: m.kind,
      original: m.original,
      mutated: m.mutated,
      line: m.line,
      column: m.column,
      attempts: 0,
    };
  }

  return {
    version: CURRENT_VERSION,
    createdAt: now,
    updatedAt: now,
    targetDir,
    mutants: mutantStates,
    stats: {
      total: mutants.length,
      pending: mutants.length,
      killed: 0,
      survived: 0,
      slayed: 0,
      skipped: 0,
    },
  };
}

/**
 * Atomically writes checkpoint data to disk using write-rename pattern.
 * This ensures crash safety: either the full write succeeds or the original file is untouched.
 */
export function writeCheckpoint(rootDir: string, data: CheckpointData): void {
  const stateFile = getStateFilePath(rootDir);
  const tempFile = getTempFilePath(rootDir);

  // Update timestamp
  data.updatedAt = new Date().toISOString();

  // Recalculate stats
  const stats = {
    total: 0,
    pending: 0,
    killed: 0,
    survived: 0,
    slayed: 0,
    skipped: 0,
  };

  for (const mutant of Object.values(data.mutants)) {
    stats.total++;
    const st = mutant.status;
    if (st in stats && st !== 'error') {
      stats[st as keyof typeof stats]++;
    }
  }
  data.stats = stats;

  const json = JSON.stringify(data, null, 2);

  // Write to temp file first
  writeFileSync(tempFile, json, 'utf-8');

  // Atomic rename (replaces existing file on POSIX, works on Windows too)
  try {
    renameSync(tempFile, stateFile);
  } catch (error) {
    // Cleanup temp file on failure
    try {
      rmSync(tempFile, { force: true });
    } catch {
      // Ignore cleanup errors
    }
    throw error;
  }
}

/**
 * Reads checkpoint data from disk.
 * Returns null if no checkpoint exists.
 */
export function readCheckpoint(rootDir: string): CheckpointData | null {
  const stateFile = getStateFilePath(rootDir);

  if (!existsSync(stateFile)) {
    return null;
  }

  try {
    const json = readFileSync(stateFile, 'utf-8');
    const data = JSON.parse(json) as CheckpointData;

    // Validate version
    if (data.version !== CURRENT_VERSION) {
      // Version mismatch - could log here if needed
    }

    return data;
  } catch (error) {
    // If corrupted, try to restore from backup
    const backupFile = `${stateFile}${BACKUP_SUFFIX}`;
    if (existsSync(backupFile)) {
      try {
        const json = readFileSync(backupFile, 'utf-8');
        return JSON.parse(json) as CheckpointData;
      } catch {
        // Backup also corrupted
      }
    }
    throw new Error(`Failed to read checkpoint: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Creates a backup of the current checkpoint before major operations.
 */
export function createBackup(rootDir: string): boolean {
  const stateFile = getStateFilePath(rootDir);
  const backupFile = `${stateFile}${BACKUP_SUFFIX}`;

  if (!existsSync(stateFile)) {
    return false;
  }

  try {
    const data = readFileSync(stateFile, 'utf-8');
    writeFileSync(backupFile, data, 'utf-8');
    return true;
  } catch {
    return false;
  }
}

/**
 * Updates a single mutant's status in the checkpoint.
 * Atomically writes the updated checkpoint.
 */
export function updateMutantStatus(
  rootDir: string,
  mutantId: string,
  status: MutantStatus,
  testResult?: { passed: boolean; durationMs: number; error?: string }
): MutantState | null {
  const checkpoint = readCheckpoint(rootDir);
  if (!checkpoint) {
    throw new Error('No checkpoint found');
  }

  const mutant = checkpoint.mutants[mutantId];
  if (!mutant) {
    throw new Error(`Mutant not found: ${mutantId}`);
  }

  // Prevent re-processing completed mutants
  if (mutant.status !== 'pending' && mutant.status !== 'skipped') {
    return mutant; // Already completed, return current state
  }

  const now = new Date().toISOString();
  mutant.status = status;
  mutant.completedAt = now;
  mutant.attempts++;

  if (!mutant.startedAt) {
    mutant.startedAt = now;
  }

  if (testResult) {
    mutant.testResult = testResult;
  }

  writeCheckpoint(rootDir, checkpoint);
  return mutant;
}

/**
 * Marks a mutant as started (for long-running tests).
 */
export function markMutantStarted(rootDir: string, mutantId: string): MutantState | null {
  const checkpoint = readCheckpoint(rootDir);
  if (!checkpoint) {
    throw new Error('No checkpoint found');
  }

  const mutant = checkpoint.mutants[mutantId];
  if (!mutant) {
    throw new Error(`Mutant not found: ${mutantId}`);
  }

  if (!mutant.startedAt) {
    mutant.startedAt = new Date().toISOString();
    writeCheckpoint(rootDir, checkpoint);
  }

  return mutant;
}

/**
 * Gets all mutants with a specific status.
 */
export function getMutantsByStatus(rootDir: string, status: MutantStatus): MutantState[] {
  const checkpoint = readCheckpoint(rootDir);
  if (!checkpoint) {
    return [];
  }

  return Object.values(checkpoint.mutants).filter((m) => m.status === status);
}

/**
 * Gets pending mutants that haven't been processed yet.
 */
export function getPendingMutants(rootDir: string): MutantState[] {
  return getMutantsByStatus(rootDir, 'pending');
}

/**
 * Gets the current statistics from the checkpoint.
 */
export function getCheckpointStats(rootDir: string): CheckpointData['stats'] | null {
  const checkpoint = readCheckpoint(rootDir);
  return checkpoint?.stats ?? null;
}

/**
 * Checks if a checkpoint exists and is valid.
 */
export function hasValidCheckpoint(rootDir: string): boolean {
  try {
    const checkpoint = readCheckpoint(rootDir);
    return checkpoint !== null;
  } catch {
    return false;
  }
}

/**
 * Resets a specific mutant back to pending (for re-running).
 */
export function resetMutant(rootDir: string, mutantId: string): MutantState | null {
  const checkpoint = readCheckpoint(rootDir);
  if (!checkpoint) {
    throw new Error('No checkpoint found');
  }

  const mutant = checkpoint.mutants[mutantId];
  if (!mutant) {
    throw new Error(`Mutant not found: ${mutantId}`);
  }

  mutant.status = 'pending';
  mutant.startedAt = undefined;
  mutant.completedAt = undefined;
  mutant.testResult = undefined;
  mutant.attempts = 0;

  writeCheckpoint(rootDir, checkpoint);
  return mutant;
}

/**
 * Resets all mutants to pending (full restart).
 */
export function resetAllMutants(rootDir: string): number {
  const checkpoint = readCheckpoint(rootDir);
  if (!checkpoint) {
    return 0;
  }

  let count = 0;
  for (const mutant of Object.values(checkpoint.mutants)) {
    mutant.status = 'pending';
    mutant.startedAt = undefined;
    mutant.completedAt = undefined;
    mutant.testResult = undefined;
    mutant.attempts = 0;
    count++;
  }

  writeCheckpoint(rootDir, checkpoint);
  return count;
}

/**
 * Deletes the checkpoint (clean slate).
 */
export function deleteCheckpoint(rootDir: string): boolean {
  const stateFile = getStateFilePath(rootDir);
  const backupFile = `${stateFile}${BACKUP_SUFFIX}`;

  let deleted = false;
  if (existsSync(stateFile)) {
    rmSync(stateFile, { force: true });
    deleted = true;
  }
  if (existsSync(backupFile)) {
    rmSync(backupFile, { force: true });
  }

  return deleted;
}

/**
 * Exports checkpoint data for reporting.
 */
export function exportCheckpoint(rootDir: string): CheckpointData | null {
  return readCheckpoint(rootDir);
}
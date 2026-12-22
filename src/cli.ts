/**
 * Mutant Slayer CLI - Orchestrates Scout → Runner → Slayer → Reporter
 * with checkpoint persistence for crash-safe resume.
 */

import { program } from 'commander';
import { resolve, relative } from 'path';
import { existsSync, mkdirSync, writeFileSync, appendFileSync, readdirSync, statSync } from 'fs';
import { randomUUID } from 'crypto';
import { scanForMutants, Mutant, MutationResult } from './mutator.js';
import {
  createInitialCheckpoint,
  readCheckpoint,
  writeCheckpoint,
  updateMutantStatus,
  getPendingMutants,
  getMutantsByStatus,
  CheckpointData,
  MutantState,
} from './state.js';
import { runMutant, RunResult, recoverMutatedFiles } from './runner.js';
import { slayMutant, SlayResult } from './slayer.js';
import { buildReportData, writeReports, ReportData } from './reporter.js';
import { fetchSonarStatus } from './sonar.js';
import * as omegaCore from '@future-agi/omega-core';
import * as omegaSdk from '@future-agi/omega-sdk';
import * as omegaMemory from '@future-agi/omega-memory';

interface CliOptions {
  target: string;
  paceMs: number;
  minHours: number;
  maxSlay: number;
  noSlay: boolean;
  verbose: boolean;
}

interface RunContext {
  runId: string;
  targetDir: string;
  options: CliOptions;
  startTime: Date;
  checkpoint: CheckpointData;
  logFile: string;
  crashRecoveries: number;
  slayedMutants: Array<{ mutant: MutantState; testAdded: string }>;
  skippedMutants: MutantState[];
  abortSignal: AbortSignal;
  logger: ReturnType<typeof createLogger>;
}

/**
 * Logger that writes to both stdout, log file, and runs log file with ISO timestamps.
 */
function createLogger(logFile: string, runLogFile: string, verbose: boolean) {
  const log = (level: string, message: string, ...args: unknown[]) => {
    const timestamp = new Date().toISOString();
    const formatted = `[${timestamp}] [${level}] ${message}`;
    console.log(formatted, ...args);
    appendFileSync(logFile, formatted + '\n', 'utf-8');
    appendFileSync(runLogFile, formatted + '\n', 'utf-8');
  };

  return {
    info: (msg: string, ...args: unknown[]) => log('INFO', msg, ...args),
    warn: (msg: string, ...args: unknown[]) => log('WARN', msg, ...args),
    error: (msg: string, ...args: unknown[]) => log('ERROR', msg, ...args),
    debug: (msg: string, ...args: unknown[]) => { if (verbose) log('DEBUG', msg, ...args); },
  };
}

/**
 * Scout phase: discovers mutants in target directory.
 */
async function runScout(context: RunContext): Promise<MutationResult> {
  const { logger, targetDir, checkpoint } = context;
  logger.info(`🔍 Scout: Scanning ${targetDir} for mutants...`);

  // Check if we have a valid checkpoint with existing mutants
  const existingMutants = Object.values(checkpoint.mutants);
  if (existingMutants.length > 0) {
    logger.info(`📋 Resuming from checkpoint: ${existingMutants.length} mutants already discovered`);
    return {
      mutants: existingMutants.map(m => ({
        id: m.id,
        file: m.file,
        kind: m.kind as Mutant['kind'],
        original: m.original,
        mutated: m.mutated,
        line: m.line,
        column: m.column,
        endLine: m.line,
        endColumn: m.column + m.mutated.length,
      })),
      filesScanned: 0,
      errors: [],
    };
  }

  // Fresh scan
  const result = await scanForMutants(targetDir);
  logger.info(`📋 Scout complete: ${result.mutants.length} mutants found across ${result.filesScanned} files`);

  if (result.errors.length > 0) {
    for (const err of result.errors) {
      logger.warn(`Scan error: ${err}`);
    }
  }

  return result;
}

/**
 * Runner phase: tests each pending mutant.
 */
async function runRunner(context: RunContext): Promise<void> {
  const { logger, targetDir, checkpoint, options, abortSignal } = context;
  const pendingMutants = getPendingMutants(targetDir);

  if (pendingMutants.length === 0) {
    logger.info('✅ Runner: No pending mutants to test');
    return;
  }

  logger.info(`🏃 Runner: Testing ${pendingMutants.length} pending mutants...`);

  // First, recover any mutated files from previous interrupted run
  const scanResult = await scanForMutants(targetDir);
  const recovered = await recoverMutatedFiles(targetDir, scanResult.mutants);
  if (recovered.length > 0) {
    logger.warn(`🔧 Recovered ${recovered.length} mutated files from interrupted run`);
    context.crashRecoveries += recovered.length;
  }

  let tested = 0;
  for (const mutantState of pendingMutants) {
    if (abortSignal.aborted) {
      logger.warn('🛑 Runner: Aborted by signal');
      break;
    }

    // Find the full mutant info from scan results
    const fullMutant = scanResult.mutants.find(m => m.id === mutantState.id);
    if (!fullMutant) {
      logger.error(`Mutant ${mutantState.id} not found in scan results`);
      continue;
    }

    logger.info(`🧪 Testing mutant ${mutantState.id} (${mutantState.kind}) in ${mutantState.file}:${mutantState.line}`);

    // Mark as started
    updateMutantStatus(targetDir, mutantState.id, 'pending'); // Ensure it's tracked

    const result = await runMutant(fullMutant, targetDir, {
      timeoutMs: 60000,
      paceMs: options.paceMs,
    });

    // Update checkpoint with result
    const newStatus = result.status === 'error' ? 'skipped' : result.status;
    updateMutantStatus(targetDir, mutantState.id, newStatus, {
      passed: result.status === 'killed', // killed = tests failed = mutant caught
      durationMs: result.durationMs,
      error: result.error,
    });

    logger.info(`  → ${result.status.toUpperCase()} (${result.durationMs}ms)`);
    if (result.error) logger.error(`  → Error: ${result.error}`);

    tested++;

    if (options.paceMs > 0) {
      await new Promise(r => setTimeout(r, options.paceMs));
    }
  }

  logger.info(`✅ Runner complete: ${tested}/${pendingMutants.length} mutants tested`);
}

/**
 * Slayer phase: generates tests for survived mutants.
 */
async function runSlayer(context: RunContext): Promise<void> {
  const { logger, targetDir, checkpoint, options, abortSignal } = context;

  if (options.noSlay) {
    logger.info('🛡️ Slayer: Disabled (--no-slay flag)');
    return;
  }

  const survivedMutants = getMutantsByStatus(targetDir, 'survived');

  if (survivedMutants.length === 0) {
    logger.info('✅ Slayer: No survived mutants to slay');
    return;
  }

  const toSlay = options.maxSlay > 0 ? survivedMutants.slice(0, options.maxSlay) : survivedMutants;
  logger.info(`⚔️ Slayer: Attempting to slay ${toSlay.length}/${survivedMutants.length} survived mutants (max: ${options.maxSlay || 'unlimited'})...`);

  let slayed = 0;
  let skipped = 0;

  for (const mutantState of toSlay) {
    if (abortSignal.aborted) {
      logger.warn('🛑 Slayer: Aborted by signal');
      break;
    }

    logger.info(`⚔️ Slaying mutant ${mutantState.id}...`);

    // Find test file for the target
    function findTestFiles(dir: string): string[] {
      const results: string[] = [];
      function walk(current: string) {
        if (!existsSync(current)) return;
        const entries = readdirSync(current, { withFileTypes: true });
        for (const entry of entries) {
          const full = resolve(current, entry.name);
          if (entry.isDirectory()) {
            if (!entry.name.startsWith('.') && entry.name !== 'node_modules' && entry.name !== 'dist') {
              walk(full);
            }
          } else {
            const name = entry.name;
            if (
              name.endsWith('.test.ts') || name.endsWith('.test.tsx') || name.endsWith('.test.js') || name.endsWith('.test.mjs') ||
              name.endsWith('.spec.ts') || name.endsWith('.spec.tsx') || name.endsWith('.spec.js') || name.endsWith('.spec.mjs') ||
              name.startsWith('test_') || name.endsWith('_test.py')
            ) {
              results.push(full);
            }
          }
        }
      }
      walk(dir);
      return results;
    }

    const allTestFiles = findTestFiles(targetDir);
    let testFile = '';

    if (allTestFiles.length > 0) {
      const mutantBase = resolve(targetDir, mutantState.file).replace(/\.[^/.]+$/, '');
      const matched = allTestFiles.find(tf => tf.replace(/\.[^/.]+$/, '').toLowerCase() === mutantBase.toLowerCase());
      testFile = matched ? resolve(targetDir, matched) : allTestFiles[0]!;
      testFile = relative(targetDir, testFile);
    } else {
      testFile = 'billing.test.ts';
    }

    const slayResult = await slayMutant(
      {
        id: mutantState.id,
        file: mutantState.file,
        kind: mutantState.kind as Mutant['kind'],
        original: mutantState.original,
        mutated: mutantState.mutated,
        line: mutantState.line,
        column: mutantState.column,
        endLine: mutantState.line,
        endColumn: mutantState.column + mutantState.original.length,
      },
      targetDir,
      testFile,
      { timeoutMs: 120000 }
    );

    if (slayResult.success) {
      // Mark as slayed
      updateMutantStatus(targetDir, mutantState.id, 'slayed', {
        passed: true,
        durationMs: 0,
      });
      context.slayedMutants.push({ mutant: mutantState, testAdded: slayResult.testAdded || '' });
      slayed++;
      logger.info(`  → SLAYED ✅`);
    } else {
      // Mark as skipped
      updateMutantStatus(targetDir, mutantState.id, 'skipped', {
        passed: false,
        durationMs: 0,
        error: slayResult.error,
      });
      context.skippedMutants.push(mutantState);
      skipped++;
      logger.warn(`  → SKIPPED: ${slayResult.error}`);
    }

    if (options.paceMs > 0) {
      await new Promise(r => setTimeout(r, options.paceMs));
    }
  }

  logger.info(`✅ Slayer complete: ${slayed} slayed, ${skipped} skipped`);
}

/**
 * Reporter phase: generates morning report.
 */
async function runReporter(context: RunContext): Promise<void> {
  const { logger, targetDir, checkpoint, startTime, runId, crashRecoveries, slayedMutants, skippedMutants } = context;

  logger.info('📊 Reporter: Generating morning report...');

  // Fetch live SonarQube Cloud status
  logger.info('🔌 Fetching live SonarQube Cloud quality gate & issues for MDTumbi_Mutant-Slayer...');
  const sonarStatus = await fetchSonarStatus('MDTumbi_Mutant-Slayer');
  logger.info(`  → SonarQube Quality Gate: ${sonarStatus.qualityGateStatus}, Open Issues: ${sonarStatus.openIssues}`);

  const latestCheckpoint = readCheckpoint(targetDir) ?? checkpoint;
  const endTime = new Date();
  const reportData = buildReportData(latestCheckpoint, {
    targetDir,
    runId,
    startTime,
    endTime,
    crashRecoveries,
    slayedMutants,
    skippedMutants,
    sonarStatus,
  });

  const { markdown, html } = writeReports(reportData);
  logger.info(`📄 Report written: ${markdown}`);
  logger.info(`🌐 Report written: ${html}`);

  // Print summary to console
  console.log('\n' + '='.repeat(60));
  console.log('🌅 MUTANT SLAYER MORNING REPORT SUMMARY');
  console.log('='.repeat(60));
  console.log(`Run ID:     ${runId}`);
  console.log(`Target:     ${targetDir}`);
  console.log(`Duration:   ${Math.round(reportData.durationMs / 60000 * 10) / 10} minutes`);
  console.log(`Crash Recoveries: ${crashRecoveries}`);
  console.log(`Initial Score:    ${reportData.mutationScores.initial}%`);
  console.log(`Final Score:      ${reportData.mutationScores.final}%`);
  console.log(`Improvement:      +${reportData.mutationScores.improvement}%`);
  console.log(`New Tests Added:  ${reportData.newTestsAdded}`);
  console.log(`\nStatus Breakdown:`);
  for (const [status, count] of Object.entries(reportData.stats)) {
    if (status === 'total') continue;
    const emoji = { killed: '✅', survived: '🧟', slayed: '⚔️', skipped: '⏭️', pending: '⏳' }[status] || '❓';
    console.log(`  ${emoji} ${status}: ${count}`);
  }
  console.log('='.repeat(60) + '\n');
}

/**
 * Main orchestration function.
 */
async function runNightShift(options: CliOptions): Promise<void> {
  const runId = randomUUID().slice(0, 8);
  const targetDir = resolve(options.target);
  const startTime = new Date();

  // Setup logging
  const logDir = resolve('logs');
  const runsDir = resolve('runs');
  if (!existsSync(logDir)) mkdirSync(logDir, { recursive: true });
  if (!existsSync(runsDir)) mkdirSync(runsDir, { recursive: true });
  const logFile = resolve(logDir, `nightshift-run-${runId}.log`);
  const runLogFile = resolve(runsDir, `nightshift-run-${runId}.log`);

  const logger = createLogger(logFile, runLogFile, options.verbose);
  const abortController = new AbortController();
  const handleSignal = () => abortController.abort();
  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);
  const abortSignal = abortController.signal;

  logger.info(`🚀 Mutant Slayer Night Shift started (Run ID: ${runId})`);
  logger.info(`Omega SDK packages loaded: core=${typeof omegaCore}, sdk=${typeof omegaSdk}, memory=${typeof omegaMemory}`);
  logger.info(`Target: ${targetDir}`);
  logger.info(`Options: paceMs=${options.paceMs}, minHours=${options.minHours}, maxSlay=${options.maxSlay}, noSlay=${options.noSlay}`);

  // Initialize or load checkpoint
  let checkpoint = readCheckpoint(targetDir);
  let crashRecoveries = 0;

  if (!checkpoint) {
    logger.info('📝 No checkpoint found, will create new one after scout');
  } else {
    crashRecoveries = 1;
    logger.info('📂 Resuming from existing checkpoint');
  }

  const context: RunContext = {
    runId,
    targetDir,
    options,
    startTime,
    checkpoint: checkpoint || { version: 1, createdAt: '', updatedAt: '', targetDir, mutants: {}, stats: { total: 0, pending: 0, killed: 0, survived: 0, slayed: 0, skipped: 0 } },
    logFile,
    crashRecoveries,
    slayedMutants: [],
    skippedMutants: [],
    abortSignal,
    logger,
  };

  try {
    // Phase 1: Scout
    const scanResult = await runScout(context);

    // Initialize checkpoint if needed
    if (!checkpoint) {
      context.checkpoint = createInitialCheckpoint(targetDir, scanResult.mutants);
      writeCheckpoint(targetDir, context.checkpoint);
      logger.info(`💾 Checkpoint created with ${scanResult.mutants.length} mutants`);
    }

    // Phase 2: Runner
    await runRunner(context);

    // Phase 3: Slayer
    await runSlayer(context);

    // Unattended minimum-duration loop (e.g. --min-hours 6 for overnight runs)
    const minDurationMs = Math.max(0, options.minHours * 3600 * 1000);
    if (minDurationMs > 0) {
      let cycle = 1;
      while (!abortSignal.aborted && Date.now() - startTime.getTime() < minDurationMs) {
        const elapsedHrs = ((Date.now() - startTime.getTime()) / 3600000).toFixed(2);
        const remainingMs = minDurationMs - (Date.now() - startTime.getTime());
        const waitMs = Math.min(remainingMs, 5 * 60 * 1000); // 5-minute heartbeat & re-check cycle
        logger.info(`🌙 Night Shift unattended cycle #${cycle} (${elapsedHrs}h / ${options.minHours}h elapsed). Next verification in ${Math.round(waitMs / 1000)}s...`);

        await new Promise<void>((r) => {
          const timer = setTimeout(r, waitMs);
          abortSignal.addEventListener('abort', () => { clearTimeout(timer); r(); }, { once: true });
        });
        if (abortSignal.aborted) break;

        // Re-scan for any newly added code or remaining pending/survived mutants
        const rescan = scanForMutants(targetDir);
        const latest = readCheckpoint(targetDir);
        if (latest) {
          let added = 0;
          for (const m of rescan.mutants) {
            if (!latest.mutants[m.id]) {
              latest.mutants[m.id] = {
                id: m.id, status: 'pending', file: m.file, kind: m.kind,
                original: m.original, mutated: m.mutated, line: m.line, column: m.column, attempts: 0,
              };
              added++;
            }
          }
          if (added > 0) {
            writeCheckpoint(targetDir, latest);
            logger.info(`🔍 Re-scan discovered ${added} new mutant(s)`);
            await runRunner(context);
          }
          if (!options.noSlay && getMutantsByStatus(targetDir, 'survived').length > 0) {
            await runSlayer(context);
          }
        }
        cycle++;
      }
    }

    // Phase 4: Reporter
    await runReporter(context);

    logger.info('🎉 Night Shift complete!');
  } catch (error) {
    logger.error(`💥 Fatal error: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
}

// CLI setup
program
  .name('mutant-slayer')
  .description('Mutant Slayer - Deterministic AST mutation testing and autonomous test-hardening agent')
  .version('1.0.0');

program
  .command('nightshift')
  .description('Run the full overnight mutation testing pipeline')
  .option('-t, --target <dir>', 'Target directory to scan', 'targets/billing-core')
  .option('-p, --pace-ms <ms>', 'Delay between mutant tests (ms)', '1000')
  .option('-H, --min-hours <n>', 'Minimum hours to run (for unattended)', '6')
  .option('-m, --max-slay <n>', 'Maximum mutants to slay per run', '10')
  .option('--no-slay', 'Disable slayer phase (runner only)')
  .option('-v, --verbose', 'Verbose logging')
  .action(async (opts) => {
    await runNightShift({
      target: opts.target,
      paceMs: Number.parseInt(opts.paceMs, 10),
      minHours: Number.parseFloat(opts.minHours),
      maxSlay: Number.parseInt(opts.maxSlay, 10),
      noSlay: !opts.slay,
      verbose: opts.verbose,
    });
  });

program
  .command('scout')
  .description('Scan for mutants only')
  .option('-t, --target <dir>', 'Target directory to scan', 'targets/billing-core')
  .action(async (opts) => {
    const result = await scanForMutants(resolve(opts.target));
    console.log(`Found ${result.mutants.length} mutants in ${result.filesScanned} files`);
    for (const m of result.mutants) {
      console.log(`  ${m.id} [${m.kind}] ${m.file}:${m.line} ${m.original}→${m.mutated}`);
    }
  });

program
  .command('runner')
  .description('Run mutant tests only')
  .option('-t, --target <dir>', 'Target directory', 'targets/billing-core')
  .action(async (opts) => {
    const result = await scanForMutants(resolve(opts.target));
    for (const m of result.mutants) {
      const res = await runMutant(m, resolve(opts.target));
      console.log(`${m.id}: ${res.status} (${res.durationMs}ms)`);
    }
  });

program.parse();
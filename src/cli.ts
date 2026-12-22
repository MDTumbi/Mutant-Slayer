/**
 * Mutant Slayer CLI - Orchestrates Scout → Runner → Slayer → Reporter
 * with checkpoint persistence for crash-safe resume.
 */

import { program } from 'commander';
import { resolve, relative, join } from 'path';
import { existsSync, mkdirSync, writeFileSync, appendFileSync, readdirSync, readFileSync } from 'fs';
import { execSync } from 'child_process';
import { randomUUID } from 'crypto';
import readline from 'readline/promises';
import { stdin as input, stdout as output } from 'process';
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
import { runMutant, RunResult } from './runner.js';
import { slayMutant, SlayResult } from './slayer.js';
import { buildReportData, writeReports, ReportData } from './reporter.js';
import { fetchSonarStatus } from './sonar.js';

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

async function runScout(context: RunContext): Promise<MutationResult> {
  const { logger, targetDir, checkpoint } = context;
  logger.info(`🔍 Scout: Scanning ${targetDir} for mutants...`);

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

  const scanResult = scanForMutants(targetDir);
  logger.info(`✨ Scout discovered ${scanResult.mutants.length} mutants across ${scanResult.filesScanned} files.`);
  return scanResult;
}

async function runRunner(context: RunContext): Promise<void> {
  const { logger, targetDir, options, abortSignal } = context;
  logger.info(`🏃 Runner: Starting test execution in ${targetDir}...`);

  while (!abortSignal.aborted) {
    const pending = getPendingMutants(targetDir);
    if (pending.length === 0) {
      logger.info('🎉 All mutants processed!');
      break;
    }

    const mutantState = pending[0];
    if (!mutantState) break;

    const mutant: Mutant = {
      id: mutantState.id,
      file: mutantState.file,
      kind: mutantState.kind as Mutant['kind'],
      original: mutantState.original,
      mutated: mutantState.mutated,
      line: mutantState.line,
      column: mutantState.column,
      endLine: mutantState.line,
      endColumn: mutantState.column + mutantState.mutated.length,
    };

    logger.info(`⚔️ Testing mutant ${mutant.id} [${mutant.kind}] in ${mutant.file}:${mutant.line}...`);
    const runResult = await runMutant(mutant, targetDir, { paceMs: options.paceMs });

    const testRes = { passed: runResult.status === 'killed', durationMs: runResult.durationMs, error: runResult.error };
    updateMutantStatus(targetDir, mutant.id, runResult.status, testRes);
    logger.info(`   Result: ${runResult.status.toUpperCase()} (${runResult.durationMs}ms)`);
  }
}

async function runSlayer(context: RunContext): Promise<void> {
  const { logger, targetDir, options, slayedMutants, skippedMutants, abortSignal } = context;
  if (options.noSlay) {
    logger.info('🛡️ Slayer phase disabled via --no-slay.');
    return;
  }

  logger.info('🧙‍♂️ Slayer: Analyzing surviving mutants...');
  const survived = getMutantsByStatus(targetDir, 'survived');
  if (survived.length === 0) {
    logger.info('✨ No surviving mutants to slay.');
    return;
  }

  let slayCount = 0;
  for (const mutantState of survived) {
    if (abortSignal.aborted) break;
    if (slayCount >= options.maxSlay) {
      logger.info(`🛡️ Reached max slay limit per run (${options.maxSlay}).`);
      break;
    }

    const mutant: Mutant = {
      id: mutantState.id,
      file: mutantState.file,
      kind: mutantState.kind as Mutant['kind'],
      original: mutantState.original,
      mutated: mutantState.mutated,
      line: mutantState.line,
      column: mutantState.column,
      endLine: mutantState.line,
      endColumn: mutantState.column + mutantState.mutated.length,
    };

    logger.info(`🪄 Attempting to slay surviving mutant ${mutant.id} in ${mutant.file}:${mutant.line}...`);
    const testFile = mutant.file.replace(/\.(ts|js|tsx|jsx)$/, '.test.ts');
    const slayResult = await slayMutant(mutant, targetDir, testFile);

    if (slayResult.success) {
      const testAddedContent = slayResult.testAdded ?? '';
      const testRes = { passed: true, durationMs: 0 };
      updateMutantStatus(targetDir, mutant.id, 'slayed', testRes);
      slayedMutants.push({ mutant: mutantState, testAdded: testAddedContent });
      slayCount++;
      logger.info(`✅ Successfully slayed mutant ${mutant.id}! Added test assertion.`);
    } else {
      skippedMutants.push(mutantState);
      logger.warn(`⚠️ Could not slay mutant ${mutant.id}: ${slayResult.error ?? 'Unknown error'}`);
    }
  }
}

async function runReporter(context: RunContext): Promise<ReportData> {
  const { logger, targetDir, runId, slayedMutants, skippedMutants, startTime, checkpoint } = context;
  logger.info('📊 Reporter: Generating Morning Report...');

  const sonarStatus = await fetchSonarStatus('MDTumbi_Mutant-Slayer');

  const reportData = buildReportData(checkpoint, {
    runId,
    targetDir,
    startTime,
    endTime: new Date(),
    crashRecoveries: context.crashRecoveries,
    slayedMutants,
    skippedMutants,
    sonarStatus,
  });

  writeReports(reportData);
  logger.info(`📝 Reports successfully generated in reports/`);
  return reportData;
}

export async function runNightShift(rawOpts: {
  target: string;
  paceMs?: number;
  minHours?: number;
  maxSlay?: number;
  noSlay?: boolean;
  verbose?: boolean;
}): Promise<void> {
  const targetDir = resolve(rawOpts.target);
  const options: CliOptions = {
    target: targetDir,
    paceMs: rawOpts.paceMs ?? 1000,
    minHours: rawOpts.minHours ?? 6,
    maxSlay: rawOpts.maxSlay ?? 10,
    noSlay: rawOpts.noSlay ?? false,
    verbose: rawOpts.verbose ?? false,
  };

  const runId = randomUUID();
  const logsDir = resolve('logs');
  if (!existsSync(logsDir)) mkdirSync(logsDir, { recursive: true });
  const logFile = resolve(logsDir, `run-${runId.slice(0, 8)}.log`);
  const runLogFile = resolve(logsDir, 'run.log');
  const logger = createLogger(logFile, runLogFile, options.verbose);

  logger.info(`🚀 Mutant Slayer starting run ${runId}`);
  logger.info(`📂 Target directory: ${targetDir}`);

  const checkpoint = readCheckpoint(targetDir);
  if (!checkpoint) {
    logger.info('📋 No existing checkpoint found. Initializing fresh scan.');
  } else {
    logger.info(`📋 Loaded existing checkpoint with ${Object.keys(checkpoint.mutants).length} mutants.`);
  }

  const startTime = new Date();
  const abortController = new AbortController();
  const { signal: abortSignal } = abortController;

  const initialCheckpoint: CheckpointData = checkpoint ?? {
    version: 1,
    targetDir,
    mutants: {},
    createdAt: startTime.toISOString(),
    updatedAt: startTime.toISOString(),
    stats: { total: 0, pending: 0, killed: 0, survived: 0, slayed: 0, skipped: 0 },
  };

  const context: RunContext = {
    runId,
    targetDir,
    options,
    startTime,
    checkpoint: initialCheckpoint,
    logFile,
    crashRecoveries: 0,
    slayedMutants: [],
    skippedMutants: [],
    abortSignal,
    logger,
  };

  try {
    const scanResult = await runScout(context);
    if (!checkpoint) {
      context.checkpoint = createInitialCheckpoint(targetDir, scanResult.mutants);
      writeCheckpoint(targetDir, context.checkpoint);
      logger.info(`💾 Checkpoint created with ${scanResult.mutants.length} mutants`);
    }

    await runRunner(context);
    await runSlayer(context);

    const minDurationMs = Math.max(0, options.minHours * 3600 * 1000);
    if (minDurationMs > 0) {
      let cycle = 1;
      while (!abortSignal.aborted && Date.now() - startTime.getTime() < minDurationMs) {
        const elapsedHrs = ((Date.now() - startTime.getTime()) / 3600000).toFixed(2);
        const remainingMs = minDurationMs - (Date.now() - startTime.getTime());
        const waitMs = Math.min(remainingMs, 5 * 60 * 1000);
        logger.info(`🌙 Night Shift unattended cycle #${cycle} (${elapsedHrs}h / ${options.minHours}h elapsed). Next verification in ${Math.round(waitMs / 1000)}s...`);

        await new Promise<void>((r) => {
          const timer = setTimeout(r, waitMs);
          abortSignal.addEventListener('abort', () => { clearTimeout(timer); r(); }, { once: true });
        });
        if (abortSignal.aborted) break;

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

    context.checkpoint = readCheckpoint(targetDir) ?? context.checkpoint;
    await runReporter(context);
    logger.info('🎉 Night Shift complete!');
  } catch (error) {
    logger.error(`💥 Fatal error: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
}

export async function resolveTargetInput(inputTarget?: string): Promise<string> {
  const trimmed = (inputTarget ?? 'targets/billing-core').trim();
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://') || trimmed.includes('github.com/')) {
    let repoUrl = trimmed;
    if (repoUrl.endsWith('.git')) repoUrl = repoUrl.slice(0, -4);
    const parts = repoUrl.split('/');
    const repoName = parts[parts.length - 1] || 'oss-repo';
    const targetPath = resolve('targets', `oss-${repoName}`);
    
    if (existsSync(targetPath)) {
      console.log(`📂 Using existing cloned repository at ${targetPath}`);
      return targetPath;
    }

    console.log(`🌐 Cloning public GitHub repository from ${repoUrl} into ${targetPath}...`);
    mkdirSync(resolve('targets'), { recursive: true });
    try {
      execSync(`git clone --depth 1 ${repoUrl} ${targetPath}`, { stdio: 'inherit' });
      return targetPath;
    } catch (err) {
      console.error(`❌ Failed to clone repository: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
  }

  return resolve(trimmed);
}

export function printStatus(targetDir: string) {
  const resolvedTarget = resolve(targetDir);
  const cp = readCheckpoint(resolvedTarget);
  console.log(`\n📊 Mutant Slayer Status for: ${resolvedTarget}`);
  if (!cp) {
    console.log(`   No checkpoint found. Run 'mutant-slayer run' or scout first.`);
    return;
  }

  const mutants = Object.values(cp.mutants);
  const total = mutants.length;
  const killed = mutants.filter(m => m.status === 'killed').length;
  const survived = mutants.filter(m => m.status === 'survived').length;
  const slayed = mutants.filter(m => m.status === 'slayed').length;
  const pending = mutants.filter(m => m.status === 'pending').length;
  const skipped = mutants.filter(m => m.status === 'skipped').length;
  const error = mutants.filter(m => m.status === 'error').length;

  const resolvedKilled = killed + slayed;
  const score = total > 0 ? ((resolvedKilled / (total - pending || 1)) * 100).toFixed(1) : '0.0';

  console.log(`   Created At: ${cp.createdAt}`);
  console.log(`   Updated At: ${cp.updatedAt}`);
  console.log(`   Mutation Score: ${score}% (${resolvedKilled} resolved / ${total} total)`);
  console.log(`   - 💀 Killed: ${killed}`);
  console.log(`   - 🧙‍♂️ Slayed: ${slayed}`);
  console.log(`   - 🧬 Survived: ${survived}`);
  console.log(`   - ⏳ Pending: ${pending}`);
  console.log(`   - ⏭️ Skipped: ${skipped}`);
  console.log(`   - ❌ Error: ${error}\n`);
}

export async function printSonarStatus() {
  console.log(`\n☁️ Fetching SonarQube Cloud Status for MDTumbi_Mutant-Slayer...`);
  try {
    const status = await fetchSonarStatus('MDTumbi_Mutant-Slayer');
    console.log(`   Status: ${status.qualityGateStatus.toUpperCase()}`);
    console.log(`   Quality Gate: ${status.qualityGateStatus.toUpperCase()}`);
    console.log(`   Open Issues: ${status.openIssues}`);
    console.log(`   Reliability Rating: ${status.reliabilityRating}`);
    console.log(`   Project URL: ${status.url}\n`);
  } catch (err) {
    console.warn(`⚠️ Could not fetch live SonarQube status: ${err instanceof Error ? err.message : String(err)}`);
    console.log(`   Project URL: https://sonarcloud.io/project/overview?id=MDTumbi_Mutant-Slayer\n`);
  }
}

export function printLatestReport() {
  const reportsDir = resolve('reports');
  if (!existsSync(reportsDir)) {
    console.log(`No reports directory found. Run mutant-slayer run first.`);
    return;
  }
  const files = readdirSync(reportsDir).filter(f => f.endsWith('.md')).sort();
  if (files.length === 0) {
    console.log(`No Morning Report markdown files found in reports/.`);
    return;
  }
  const latest = files[files.length - 1];
  if (!latest) {
    console.log(`No Morning Report markdown files found in reports/.`);
    return;
  }
  const reportPath = resolve(reportsDir, latest);
  if (!existsSync(reportPath)) {
    console.log(`Report file not found: ${latest}`);
    return;
  }
  const content = readFileSync(reportPath, 'utf-8');
  console.log(`\n📄 Latest Morning Report (${latest}):\n`);
  console.log(content);
}

async function runInteractiveRepl() {
  const rl = readline.createInterface({ input, output });
  let currentTarget = 'targets/billing-core';

  console.log(`\n============================================================`);
  console.log(`🧬⚔️  MUTANT SLAYER - Standalone Interactive CLI & AGI Agent`);
  console.log(`============================================================`);
  console.log(`Commands:`);
  console.log(`  run [target]       - Run mutation testing & slayer pipeline`);
  console.log(`  scout [target]     - Scan target directory or GitHub URL`);
  console.log(`  status [target]    - View checkpoint progress & mutation score`);
  console.log(`  sonar              - Check SonarQube Cloud Quality Gate`);
  console.log(`  report             - View latest Morning Report`);
  console.log(`  target <path|url>  - Switch active target`);
  console.log(`  help               - Show available commands`);
  console.log(`  exit / quit        - Exit interactive shell\n`);

  printStatus(currentTarget);

  try {
    while (true) {
      const answer = await rl.question(`mutant-slayer (${relative(process.cwd(), resolve(currentTarget))})> `);
      const parts = answer.trim().split(/\s+/);
      const cmd = (parts[0] || '').toLowerCase();
      const arg = parts[1];

      if (cmd === 'exit' || cmd === 'quit') {
        console.log('Goodbye!');
        break;
      }

      if (cmd === 'help') {
        console.log(`\nAvailable Commands:`);
        console.log(`  run [target]       - Start or resume nightshift mutation run`);
        console.log(`  scout [target]     - Scan target or GitHub repo URL`);
        console.log(`  status [target]    - Print checkpoint progress`);
        console.log(`  sonar              - Fetch SonarQube Cloud status`);
        console.log(`  report             - Show latest Morning Report`);
        console.log(`  target <path|url>  - Change active target`);
        console.log(`  clear              - Clear screen`);
        console.log(`  exit               - Quit shell\n`);
        continue;
      }

      if (cmd === 'clear') {
        console.clear();
        continue;
      }

      if (cmd === 'target') {
        if (!arg) {
          console.log(`Active target: ${currentTarget}`);
        } else {
          currentTarget = await resolveTargetInput(arg);
          console.log(`Switched active target to: ${currentTarget}`);
          printStatus(currentTarget);
        }
        continue;
      }

      if (cmd === 'status') {
        const target = arg ? await resolveTargetInput(arg) : currentTarget;
        printStatus(target);
        continue;
      }

      if (cmd === 'sonar') {
        await printSonarStatus();
        continue;
      }

      if (cmd === 'report') {
        printLatestReport();
        continue;
      }

      if (cmd === 'scout') {
        const target = arg ? await resolveTargetInput(arg) : currentTarget;
        console.log(`Scanning target: ${target}`);
        const result = scanForMutants(target);
        console.log(`✨ Found ${result.mutants.length} mutants across ${result.filesScanned} files.`);
        for (const m of result.mutants.slice(0, 15)) {
          console.log(`  ${m.id} [${m.kind}] ${m.file}:${m.line} (${m.original} → ${m.mutated})`);
        }
        if (result.mutants.length > 15) {
          console.log(`  ... and ${result.mutants.length - 15} more mutants.`);
        }
        continue;
      }

      if (cmd === 'run') {
        const target = arg ? await resolveTargetInput(arg) : currentTarget;
        currentTarget = target;
        try {
          await runNightShift({ target, minHours: 0 });
        } catch (err) {
          console.error(`Run failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        continue;
      }

      if (cmd === '') {
        continue;
      }

      console.log(`Unknown command: '${cmd}'. Type 'help' for available commands.`);
    }
  } finally {
    rl.close();
  }
}

program
  .name('mutant-slayer')
  .description('Mutant Slayer - Standalone Deterministic AST Mutation Testing & Autonomous Test-Hardening AGI Agent')
  .version('1.0.0');

program
  .command('run')
  .description('Run mutation testing & autonomous slayer pipeline')
  .option('-t, --target <dir|url>', 'Target directory or GitHub URL', 'targets/billing-core')
  .option('-p, --pace-ms <ms>', 'Delay between mutant tests (ms)', '1000')
  .option('-H, --min-hours <n>', 'Minimum hours to run (for unattended)', '6')
  .option('-m, --max-slay <n>', 'Maximum mutants to slay per run', '10')
  .option('--no-slay', 'Disable slayer phase (runner only)')
  .option('-v, --verbose', 'Verbose logging')
  .action(async (opts) => {
    const targetDir = await resolveTargetInput(opts.target);
    await runNightShift({
      target: targetDir,
      paceMs: Number.parseInt(opts.paceMs, 10),
      minHours: Number.parseFloat(opts.minHours),
      maxSlay: Number.parseInt(opts.maxSlay, 10),
      noSlay: !opts.slay,
      verbose: opts.verbose,
    });
  });

program
  .command('nightshift', { hidden: true })
  .description('Alias for run')
  .option('-t, --target <dir|url>', 'Target directory or GitHub URL', 'targets/billing-core')
  .option('-p, --pace-ms <ms>', 'Delay between mutant tests (ms)', '1000')
  .option('-H, --min-hours <n>', 'Minimum hours to run (for unattended)', '6')
  .option('-m, --max-slay <n>', 'Maximum mutants to slay per run', '10')
  .option('--no-slay', 'Disable slayer phase (runner only)')
  .option('-v, --verbose', 'Verbose logging')
  .action(async (opts) => {
    const targetDir = await resolveTargetInput(opts.target);
    await runNightShift({
      target: targetDir,
      paceMs: Number.parseInt(opts.paceMs, 10),
      minHours: Number.parseFloat(opts.minHours),
      maxSlay: Number.parseInt(opts.maxSlay, 10),
      noSlay: !opts.slay,
      verbose: opts.verbose,
    });
  });

program
  .command('status')
  .description('Print current checkpoint progress and mutation score')
  .option('-t, --target <dir>', 'Target directory', 'targets/billing-core')
  .action((opts) => {
    printStatus(resolve(opts.target));
  });

program
  .command('sonar')
  .description('Fetch and display live SonarQube Cloud Quality Gate status')
  .action(async () => {
    await printSonarStatus();
  });

program
  .command('scout')
  .description('Scan target directory or GitHub URL for mutants')
  .option('-t, --target <dir|url>', 'Target directory or GitHub URL', 'targets/billing-core')
  .action(async (opts) => {
    const target = await resolveTargetInput(opts.target);
    const result = scanForMutants(target);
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
    const result = scanForMutants(resolve(opts.target));
    for (const m of result.mutants) {
      const res = await runMutant(m, resolve(opts.target));
      console.log(`${m.id}: ${res.status} (${res.durationMs}ms)`);
    }
  });

if (process.argv.length <= 2) {
  runInteractiveRepl().catch(err => {
    console.error('Interactive session error:', err);
    process.exit(1);
  });
} else {
  program.parse();
}

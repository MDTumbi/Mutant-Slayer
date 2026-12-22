/**
 * Mutant Slayer CLI - Orchestrates Scout → Runner → Slayer → Reporter
 * with checkpoint persistence for crash-safe resume, animated Linux-style
 * interactive UI, and PDF export to Downloads.
 */

import { program } from 'commander';
import { resolve, relative, join, dirname } from 'path';
import { existsSync, mkdirSync, writeFileSync, appendFileSync, readdirSync, readFileSync, rmSync } from 'fs';
import { execFileSync } from 'child_process';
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

function createLogger(logFile: string, runLogFile: string) {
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
    debug: (msg: string, ...args: unknown[]) => log('DEBUG', msg, ...args),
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

async function runReporter(context: RunContext): Promise<{ reportData: ReportData; pdfPath: string }> {
  const { logger, targetDir, runId, slayedMutants, skippedMutants, startTime, checkpoint } = context;
  logger.info('📊 Reporter: Generating Morning Report & PDF export...');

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

  const reportsResult = await writeReports(reportData);
  logger.info(`📝 Reports successfully generated in reports/ and PDF saved to Downloads: ${reportsResult.pdf}`);
  return { reportData, pdfPath: reportsResult.pdf };
}

export async function runNightShift(rawOpts: {
  target: string;
  paceMs?: number;
  minHours?: number;
  maxSlay?: number;
  noSlay?: boolean;
  verbose?: boolean;
  resetCheckpoint?: boolean;
}): Promise<string> {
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
  const logger = createLogger(logFile, runLogFile);

  logger.info(`🚀 Mutant Slayer starting run ${runId}`);
  logger.info(`📂 Target directory: ${targetDir}`);

  if (rawOpts.resetCheckpoint) {
    const stateFile = resolve(targetDir, '.omega', 'mutant-state.json');
    if (existsSync(stateFile)) {
      rmSync(stateFile, { force: true });
      logger.info(`🔄 Reset previous checkpoint for target ${targetDir}`);
    }
  }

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

  const scanResult = await runScout(context);
  if (!checkpoint || rawOpts.resetCheckpoint) {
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
      logger.info(`🌙 Unattended cycle #${cycle} (${elapsedHrs}h / ${options.minHours}h elapsed). Next verification in ${Math.round(waitMs / 1000)}s...`);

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
  const { pdfPath } = await runReporter(context);
  logger.info('🎉 Mutant Slayer complete!');
  return pdfPath;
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
      const gitBin = process.platform === 'win32' && existsSync('C:\\Program Files\\Git\\cmd\\git.exe')
        ? 'C:\\Program Files\\Git\\cmd\\git.exe'
        : 'git';
      execFileSync(gitBin, ['clone', '--depth', '1', repoUrl, targetPath], { stdio: 'inherit' });
      
      console.log(`📦 Installing dependencies (npm install) in ${targetPath}...`);
      try {
        const npmCliPath = resolve(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
        if (existsSync(npmCliPath)) {
          execFileSync(process.execPath, [npmCliPath, 'install'], { cwd: targetPath, stdio: 'inherit' });
        }
      } catch (depErr) {
        console.warn(`⚠️ Warning: npm install failed or skipped for cloned repo: ${depErr instanceof Error ? depErr.message : String(depErr)}`);
      }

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

/**
 * Plays animated Linux-style startup sequence & interactive guided flow.
 */
async function runAnimatedInteractiveFlow() {
  console.clear();
  const spinnerChars = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  
  const startTime = Date.now();
  const initSteps = [
    'Initializing Mutant Slayer Core...',
    'Loading Omega State & Checkpoint Engine...',
    'Configuring Tirion AI Slayer & AST Parser...',
    'Connecting to SonarQube Cloud Quality Gate...',
  ];

  while (Date.now() - startTime < 2000) {
    const spinner = spinnerChars[Math.floor((Date.now() - startTime) / 80) % spinnerChars.length];
    const currentStepMsg = initSteps[Math.floor(((Date.now() - startTime) / 500)) % initSteps.length] || initSteps[0];
    process.stdout.write(`\r\x1b[36m${spinner}\x1b[0m \x1b[1m${currentStepMsg}\x1b[0m     `);
    await new Promise(r => setTimeout(r, 60));
  }
  console.clear();

  const width = Math.max(60, (process.stdout.columns || 80) - 2);
  const topBottomRule = '═'.repeat(width);

  console.log(`\x1b[38;5,51m╔${topBottomRule}╗\x1b[0m`);
  console.log(`\x1b[38;5,51m║\x1b[0m  \x1b[1;38;5,214m🧬⚔️  M U T A N T   S L A Y E R\x1b[0m — Standalone Interactive AGI CLI`);
  console.log(`\x1b[38;5,51m║\x1b[0m  \x1b[38;5,245mDeterministic AST Mutation & Test Hardening Agent (Omega × Sonar)\x1b[0m`);
  console.log(`\x1b[38;5,51m╚${topBottomRule}╝\x1b[0m\n`);

  const rl = readline.createInterface({ input, output });

  try {
    const targetInput = await rl.question(`\x1b[32m?\x1b[0m \x1b[1mPaste a GitHub repo URL or local folder path\x1b[0m \x1b[2m(Enter for targets/billing-core):\x1b[0m `);
    const targetDir = await resolveTargetInput(targetInput || 'targets/billing-core');

    const resetInput = await rl.question(`\x1b[32m?\x1b[0m \x1b[1mReset previous checkpoint if present? (y/N)\x1b[0m \x1b[2m[N]:\x1b[0m `);
    const resetCheckpoint = resetInput.trim().toLowerCase() === 'y';

    const maxSlayInput = await rl.question(`\x1b[32m?\x1b[0m \x1b[1mMax surviving mutants for Tirion to fix with new tests\x1b[0m \x1b[2m[5]:\x1b[0m `);
    const maxSlay = maxSlayInput.trim() ? Number.parseInt(maxSlayInput, 10) : 5;

    const minHoursInput = await rl.question(`\x1b[32m?\x1b[0m \x1b[1mMinimum unattended run hours (0 = quick, 6+ = unattended)\x1b[0m \x1b[2m[0]:\x1b[0m `);
    const minHours = minHoursInput.trim() ? Number.parseFloat(minHoursInput) : 0;

    console.log(`\n\x1b[36m🚀 Starting Mutant Slayer execution pipeline against \x1b[1m${targetDir}\x1b[0m...\n`);

    const pdfPath = await runNightShift({
      target: targetDir,
      minHours,
      maxSlay,
      paceMs: 500,
      resetCheckpoint,
    });

    console.log(`\n\x1b[38;5,46m╔═════════════════════════════════════════════════════════════╗\x1b[0m`);
    console.log(`\x1b[38;5,46m║\x1b[0m  \x1b[1;38;5,46m🎉 MUTANT SLAYER PIPELINE COMPLETED SUCCESSFULLY!\x1b[0m            `);
    console.log(`\x1b[38;5,46m╠═════════════════════════════════════════════════════════════╣\x1b[0m`);
    console.log(`\x1b[38;5,46m║\x1b[0m  Morning Report PDF saved to:                               `);
    console.log(`\x1b[38;5,46m║\x1b[0m  \x1b[4m${pdfPath}\x1b[0m                          `);
    console.log(`\x1b[38;5,46m╚═════════════════════════════════════════════════════════════╝\x1b[0m\n`);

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
  .option('--reset', 'Reset previous checkpoint')
  .action(async (opts) => {
    const targetDir = await resolveTargetInput(opts.target);
    const pdfPath = await runNightShift({
      target: targetDir,
      paceMs: Number.parseInt(opts.paceMs, 10),
      minHours: Number.parseFloat(opts.minHours),
      maxSlay: Number.parseInt(opts.maxSlay, 10),
      noSlay: !opts.slay,
      verbose: opts.verbose,
      resetCheckpoint: opts.reset,
    });
    console.log(`\n🎉 Morning Report PDF saved to Downloads: ${pdfPath}\n`);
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
  .option('--reset', 'Reset previous checkpoint')
  .action(async (opts) => {
    const targetDir = await resolveTargetInput(opts.target);
    const pdfPath = await runNightShift({
      target: targetDir,
      paceMs: Number.parseInt(opts.paceMs, 10),
      minHours: Number.parseFloat(opts.minHours),
      maxSlay: Number.parseInt(opts.maxSlay, 10),
      noSlay: !opts.slay,
      verbose: opts.verbose,
      resetCheckpoint: opts.reset,
    });
    console.log(`\n🎉 Morning Report PDF saved to Downloads: ${pdfPath}\n`);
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
  runAnimatedInteractiveFlow().catch(err => {
    console.error('Interactive session error:', err);
    process.exit(1);
  });
} else {
  program.parse();
}

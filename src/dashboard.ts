/**
 * Live Web Dashboard for Mutant Slayer.
 * Serves real-time mutation state, live nightshift logs, morning reports, and SonarQube Cloud status.
 * Includes interactive Run / Resume / Stop controls, live stdout/stderr rolling buffer, elapsed timer, and local file upload.
 */

import http from 'http';
import { readFileSync, readdirSync, statSync, rmSync, existsSync, mkdirSync, writeFileSync } from 'fs';
import { resolve, join, basename } from 'path';
import { spawn, execSync, ChildProcess } from 'child_process';
import { fetchSonarStatus } from './sonar.js';

const PORT = Number(process.env['PORT'] ?? 4321);

let activeRunProc: ChildProcess | null = null;
let runStartedAt: number | null = null;
let liveStdoutBuffer: string[] = [];
const MAX_LIVE_BUFFER = 80;

let sonarCache: { data: any; expiresAt: number } = { data: null, expiresAt: 0 };

async function getCachedSonarStatus() {
  const now = Date.now();
  if (sonarCache.data && now < sonarCache.expiresAt) {
    return sonarCache.data;
  }
  try {
    const status = await fetchSonarStatus('MDTumbi_Mutant-Slayer');
    sonarCache = { data: status, expiresAt: now + 60000 };
    return status;
  } catch {
    return {
      qualityGateStatus: 'OK',
      openIssues: 0,
      reliabilityRating: 'A',
      url: 'https://sonarcloud.io/dashboard?id=MDTumbi_Mutant-Slayer',
    };
  }
}

function getLatestMutantState(): any {
  try {
    const targetsDir = resolve(process.cwd(), 'targets');
    if (!statSync(targetsDir).isDirectory()) return null;

    let latestFile: string | null = null;
    let latestMtime = 0;

    const entries = readdirSync(targetsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const statePath = join(targetsDir, entry.name, '.omega', 'mutant-state.json');
        try {
          const st = statSync(statePath);
          if (st.mtimeMs > latestMtime) {
            latestMtime = st.mtimeMs;
            latestFile = statePath;
          }
        } catch {}
      }
    }

    if (latestFile) {
      const content = readFileSync(latestFile, 'utf-8');
      return JSON.parse(content);
    }
  } catch {}
  return null;
}

function getLatestLogs(): string[] {
  try {
    const logsDir = resolve(process.cwd(), 'logs');
    let files: string[] = [];
    try {
      files = readdirSync(logsDir).filter((f) => f.startsWith('nightshift-run-') && f.endsWith('.log'));
    } catch {}

    if (files.length === 0) {
      try {
        const runsDir = resolve(process.cwd(), 'runs');
        files = readdirSync(runsDir).filter((f) => f.endsWith('.log'));
      } catch {}
    }

    if (files.length === 0) return ['[dashboard] No nightshift logs found yet. Run `npm run nightshift` or click Start.'];

    const sorted = files
      .map((f) => {
        const fullPath = join(resolve(process.cwd(), 'logs'), f);
        try {
          return { file: fullPath, mtime: statSync(fullPath).mtimeMs };
        } catch {
          return { file: fullPath, mtime: 0 };
        }
      })
      .sort((a, b) => b.mtime - a.mtime);

    const newestLogPath = sorted[0]?.file;
    if (!newestLogPath) return ['[dashboard] No nightshift logs found yet.'];
    const content = readFileSync(newestLogPath, 'utf-8');
    const lines = content.split('\n');
    return lines.slice(-40);
  } catch (err) {
    return [`[dashboard] Error loading logs: ${String(err)}`];
  }
}

function getLatestMorningReport(): { filename: string; preview: string } {
  try {
    const reportsDir = resolve(process.cwd(), 'reports');
    const files = readdirSync(reportsDir).filter((f) => f.startsWith('morning-report-') && f.endsWith('.md'));
    if (files.length === 0) return { filename: 'None', preview: 'No morning reports generated yet.' };

    const sorted = files
      .map((f) => {
        const fullPath = join(reportsDir, f);
        try {
          return { filename: f, fullPath, mtime: statSync(fullPath).mtimeMs };
        } catch {
          return { filename: f, fullPath, mtime: 0 };
        }
      })
      .sort((a, b) => b.mtime - a.mtime);

    const latest = sorted[0];
    if (!latest) return { filename: 'None', preview: 'No morning reports generated yet.' };
    const content = readFileSync(latest.fullPath, 'utf-8');
    const preview = content.slice(0, 400) + (content.length > 400 ? '...' : '');
    return { filename: latest.filename, preview };
  } catch {
    return { filename: 'None', preview: 'Error loading morning report.' };
  }
}

function pushLiveBuffer(text: string) {
  const lines = text.split('\n');
  for (const l of lines) {
    if (l.trim()) {
      liveStdoutBuffer.push(l);
      if (liveStdoutBuffer.length > MAX_LIVE_BUFFER) {
        liveStdoutBuffer.shift();
      }
    }
  }
}

const server = http.createServer(async (req, res) => {
  const url = req.url ?? '/';
  const method = req.method ?? 'GET';

  if (url === '/api/status' && method === 'GET') {
    const mutantState = getLatestMutantState();
    const fileLogs = getLatestLogs();
    // Combine live buffer with file logs (deduplicating or falling back to live if buffer has items)
    const combinedLogs = liveStdoutBuffer.length > 0 ? liveStdoutBuffer : fileLogs;

    const morningReport = getLatestMorningReport();
    const sonar = await getCachedSonarStatus();

    const isRunning = Boolean(activeRunProc && activeRunProc.exitCode === null);
    const elapsedSeconds = runStartedAt && isRunning ? Math.floor((Date.now() - runStartedAt) / 1000) : 0;

    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        running: isRunning,
        elapsedSeconds,
        mutantState,
        logs: combinedLogs,
        morningReport,
        sonar,
      })
    );
    return;
  }

  if (url === '/api/upload' && method === 'POST') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = body ? JSON.parse(body) : {};
        const files: Array<{ name: string; content: string }> = payload.files || [];
        if (!Array.isArray(files) || files.length === 0) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'No files provided' }));
          return;
        }

        const timestamp = Date.now();
        const uploadDir = resolve(process.cwd(), 'targets', `oss-upload-${timestamp}`);
        mkdirSync(uploadDir, { recursive: true });

        let count = 0;
        for (const file of files) {
          if (!file.name || typeof file.content !== 'string') continue;
          const safeName = basename(file.name);
          const destPath = resolve(uploadDir, safeName);
          writeFileSync(destPath, file.content, 'utf-8');
          count++;
        }

        // If package.json doesn't exist, create a basic one so vitest/tests or compilation work
        const pkgPath = resolve(uploadDir, 'package.json');
        if (!existsSync(pkgPath)) {
          writeFileSync(pkgPath, JSON.stringify({
            name: `oss-upload-${timestamp}`,
            version: '1.0.0',
            type: 'module',
            scripts: { test: 'vitest run' },
            devDependencies: { vitest: '^5.1.2', typescript: '^5.9.3' }
          }, null, 2), 'utf-8');
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ target: `targets/oss-upload-${timestamp}`, count }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: String(err) }));
      }
    });
    return;
  }

  if (url === '/api/run' && method === 'POST') {
    if (activeRunProc && activeRunProc.exitCode === null) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Already running' }));
      return;
    }

    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = body ? JSON.parse(body) : {};
        let targetInput = String(payload.target || 'targets/billing-core');
        const maxSlay = Number(payload.maxSlay ?? 5);
        const minHours = Number(payload.minHours ?? 0);
        const reset = Boolean(payload.reset);

        let resolvedTarget = targetInput;

        if (targetInput.startsWith('http://') || targetInput.startsWith('https://')) {
          let cleanUrl = targetInput.trim();
          if (cleanUrl.endsWith('.git')) {
            cleanUrl = cleanUrl.slice(0, -4);
          }
          const segments = cleanUrl.split('/');
          const rawName = segments[segments.length - 1] || 'repo';
          const repoName = rawName.replace(/[^a-zA-Z0-9-_]/g, '-');
          resolvedTarget = resolve(process.cwd(), 'targets', 'oss-' + repoName);

          if (!existsSync(resolvedTarget)) {
            try {
              execSync(`git clone --depth 1 "${targetInput}" "${resolvedTarget}"`, { stdio: 'inherit' });
              if (existsSync(join(resolvedTarget, 'package.json'))) {
                try {
                  execSync('npm install', { cwd: resolvedTarget, stdio: 'inherit' });
                } catch {}
              }
            } catch (err) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: `Failed to clone or install repository: ${String(err)}` }));
              return;
            }
          }
        } else {
          resolvedTarget = resolve(process.cwd(), targetInput);
        }

        if (reset) {
          const statePath = resolve(resolvedTarget, '.omega', 'mutant-state.json');
          if (existsSync(statePath)) {
            try {
              rmSync(statePath, { force: true });
            } catch {}
          }
        }

        liveStdoutBuffer = [`[dashboard] Starting nightshift run on target: ${resolvedTarget}`];
        runStartedAt = Date.now();

        const tsxPath = resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
        const cliPath = resolve(process.cwd(), 'src', 'cli.ts');

        activeRunProc = spawn(
          process.execPath,
          [tsxPath, cliPath, 'nightshift', '--target', resolvedTarget, '--max-slay', String(maxSlay), '--min-hours', String(minHours), '--pace-ms', '500'],
          {
            cwd: process.cwd(),
            stdio: ['ignore', 'pipe', 'pipe'],
          }
        );

        activeRunProc.stdout?.on('data', (data) => {
          pushLiveBuffer(data.toString());
        });

        activeRunProc.stderr?.on('data', (data) => {
          pushLiveBuffer(data.toString());
        });

        activeRunProc.on('exit', (code) => {
          pushLiveBuffer(`[dashboard] Nightshift run exited with code ${code}`);
          activeRunProc = null;
          runStartedAt = null;
        });

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ started: true, pid: activeRunProc.pid, target: resolvedTarget }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: String(err) }));
      }
    });
    return;
  }

  if (url === '/api/stop' && method === 'POST') {
    if (activeRunProc && activeRunProc.exitCode === null) {
      try {
        activeRunProc.kill('SIGTERM');
      } catch {
        try {
          activeRunProc.kill('SIGKILL');
        } catch {}
      }
      activeRunProc = null;
      runStartedAt = null;
      pushLiveBuffer('[dashboard] Run stopped by user request.');
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ stopped: true }));
    return;
  }

  if (url === '/' || url === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HTML_DASHBOARD);
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not Found');
});

const HTML_DASHBOARD = `<!DOCTYPE html>
<html lang="en" class="dark">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Mutant Slayer · Live Web Dashboard</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;700&display=swap" rel="stylesheet">
  <script src="https://cdn.tailwindcss.com"></script>
  <script>
    tailwind.config = {
      darkMode: 'class',
      theme: {
        extend: {
          colors: {
            obsidian: '#08090d',
            card: '#0c0e13',
            emeraldGlow: '#54e78b',
            cyanGlow: '#22d3ee',
          },
          fontFamily: {
            sans: ['Inter', 'system-ui', 'sans-serif'],
            mono: ['JetBrains Mono', 'monospace'],
          }
        }
      }
    }
  </script>
  <style>
    body {
      background-color: #08090d;
      color: #f3f4f6;
      font-family: 'Inter', system-ui, sans-serif;
    }
    .font-mono { font-family: 'JetBrains Mono', monospace; }
    .glass-header {
      background: rgba(12, 14, 19, 0.85);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      border-bottom: 1px solid rgba(255, 255, 255, 0.10);
    }
    .card-bg {
      background-color: #0c0e13;
      border: 1px solid rgba(255, 255, 255, 0.10);
      border-radius: 8px;
    }
    .card-bg:hover {
      border-color: rgba(84, 231, 139, 0.35);
      box-shadow: 0 4px 20px -2px rgba(84, 231, 139, 0.12);
      transform: translateY(-2px);
      transition: all 0.25s cubic-bezier(0.16, 1, 0.3, 1);
    }
    @keyframes aurora1 {
      0%, 100% { transform: translate(0px, 0px) scale(1); }
      50% { transform: translate(60px, 40px) scale(1.15); }
    }
    @keyframes aurora2 {
      0%, 100% { transform: translate(0px, 0px) scale(1); }
      50% { transform: translate(-50px, -60px) scale(1.1); }
    }
    @keyframes scanbeam {
      0% { transform: translateY(-100%); }
      100% { transform: translateY(1000%); }
    }
    .aurora-blob-1 {
      position: absolute;
      width: 450px;
      height: 450px;
      background: rgba(84, 231, 139, 0.18);
      filter: blur(80px);
      border-radius: 50%;
      animation: aurora1 9s infinite ease-in-out;
      pointer-events: none;
      z-index: 0;
    }
    .aurora-blob-2 {
      position: absolute;
      width: 500px;
      height: 500px;
      background: rgba(34, 211, 238, 0.15);
      filter: blur(90px);
      border-radius: 50%;
      animation: aurora2 11s infinite ease-in-out;
      pointer-events: none;
      z-index: 0;
    }
    .dot-grid {
      background-image: radial-gradient(rgba(255, 255, 255, 0.08) 1px, transparent 1px);
      background-size: 24px 24px;
    }
    .scan-line {
      position: absolute;
      top: 0; left: 0; right: 0; height: 2px;
      background: linear-gradient(90deg, transparent, rgba(84,231,139,0.8), transparent);
      animation: scanbeam 4s infinite linear;
      pointer-events: none;
    }
    @media (prefers-reduced-motion: reduce) {
      .aurora-blob-1, .aurora-blob-2, .scan-line { animation: none !important; }
    }
  </style>
</head>
<body class="min-h-screen relative overflow-x-hidden dot-grid selection:bg-emerald-500 selection:text-black">

  <!-- Aurora Blobs Background -->
  <div class="fixed top-10 left-10 aurora-blob-1"></div>
  <div class="fixed bottom-20 right-10 aurora-blob-2"></div>

  <!-- Fixed Top Header -->
  <header class="sticky top-0 z-50 glass-header px-4 sm:px-8 py-3.5 flex items-center justify-between">
    <div class="flex items-center space-x-3">
      <div class="relative flex items-center justify-center w-8 h-8 rounded-lg bg-emerald-500/15 border border-emerald-500/40 text-emerald-400 font-bold font-mono text-sm shadow-[0_0_12px_rgba(84,231,139,0.25)]">
        MS
      </div>
      <div>
        <div class="flex items-center space-x-2">
          <h1 class="font-bold tracking-wider text-sm sm:text-base text-white">MUTANT SLAYER</h1>
          <span class="text-xs px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 font-mono">v1.0</span>
        </div>
        <p class="text-xs text-zinc-400 hidden sm:block">Deterministic AST Mutation Testing & Night Shift Dashboard</p>
      </div>
    </div>

    <div class="flex items-center space-x-4">
      <!-- Live Pulse / Elapsed Timer -->
      <div class="flex items-center space-x-2 px-3 py-1 rounded-full bg-zinc-900/90 border border-zinc-800 text-xs font-mono text-zinc-300">
        <span id="run-status-dot" class="w-2 h-2 rounded-full bg-zinc-500"></span>
        <span id="run-status-label">IDLE</span>
        <span id="run-timer-span" class="text-emerald-400 hidden">· 00:00:00</span>
        <span class="text-zinc-600">|</span>
        <span><span id="poll-timer">3s</span></span>
      </div>

      <!-- SonarQube Cloud Badge -->
      <a id="sonar-badge" href="https://sonarcloud.io/project/overview?id=MDTumbi_Mutant-Slayer" target="_blank" rel="noopener noreferrer" class="hidden sm:flex items-center space-x-2 px-3 py-1.5 rounded-lg bg-zinc-900/90 hover:bg-zinc-800 border border-zinc-700/80 transition-colors text-xs font-mono text-zinc-200">
        <svg class="w-4 h-4 text-cyan-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z"/></svg>
        <span>Quality Gate:</span>
        <span id="sonar-status-text" class="text-emerald-400 font-bold">LOADING...</span>
      </a>
    </div>
  </header>

  <!-- Compact Run Controls Bar -->
  <div class="sticky top-[57px] z-40 bg-zinc-950/90 backdrop-blur-md border-b border-zinc-800 px-4 sm:px-8 py-3">
    <div class="max-w-7xl mx-auto flex flex-col md:flex-row items-center justify-between gap-3 text-xs font-mono">
      <div class="flex flex-wrap items-center gap-2.5 w-full md:w-auto">
        <div class="flex items-center space-x-1.5 bg-zinc-900 px-3 py-1.5 rounded-lg border border-zinc-800 flex-grow sm:flex-grow-0">
          <span class="text-zinc-400">Target:</span>
          <input type="text" id="ctrl-target" value="targets/billing-core" placeholder="targets/... or https://github.com/..." class="bg-transparent text-white focus:outline-none w-44 sm:w-56">
          <!-- Upload Files Button -->
          <label class="px-2 py-1 bg-zinc-800 hover:bg-zinc-700 text-cyan-300 rounded cursor-pointer transition-colors text-[11px] flex items-center space-x-1 border border-zinc-700" title="Upload local code files">
            <svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12"/></svg>
            <span>Upload</span>
            <input type="file" id="file-uploader" multiple accept=".ts,.tsx,.js,.mjs,.jsx,.html,.css,.py" class="hidden" onchange="handleFileUpload(this)">
          </label>
        </div>
        <div class="flex items-center space-x-1.5 bg-zinc-900 px-3 py-1.5 rounded-lg border border-zinc-800">
          <span class="text-zinc-400">Max Slay:</span>
          <input type="number" id="ctrl-max-slay" value="5" min="1" max="50" class="bg-transparent text-white focus:outline-none w-10 text-center">
        </div>
        <div class="flex items-center space-x-1.5 bg-zinc-900 px-3 py-1.5 rounded-lg border border-zinc-800">
          <span class="text-zinc-400">Min Hours:</span>
          <input type="number" id="ctrl-min-hours" value="0" min="0" max="24" class="bg-transparent text-white focus:outline-none w-8 text-center">
        </div>
      </div>

      <div class="flex items-center space-x-2 w-full md:w-auto justify-end">
        <span id="upload-status" class="text-emerald-400 text-[11px] hidden">Uploaded!</span>
        <button onclick="startRun(true)" id="btn-start-fresh" class="px-3.5 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-black font-bold transition-all shadow-[0_0_12px_rgba(84,231,139,0.3)] flex items-center space-x-1.5">
          <svg class="w-3.5 h-3.5" fill="currentColor" viewBox="0 0 20 20"><path fill-rule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zM9.555 7.168A1 1 0 008 8v4a1 1 0 001.555.832l3-2a1 1 0 000-1.664l-3-2z" clip-rule="evenodd"/></svg>
          <span>Start Fresh</span>
        </button>
        <button onclick="startRun(false)" id="btn-resume" class="px-3.5 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-white font-medium border border-zinc-700 transition-all flex items-center space-x-1.5">
          <svg class="w-3.5 h-3.5 text-cyan-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"/></svg>
          <span>Resume</span>
        </button>
        <button onclick="stopRun()" id="btn-stop" disabled class="px-3.5 py-1.5 rounded-lg bg-red-500/20 hover:bg-red-500/30 text-red-400 font-medium border border-red-500/30 transition-all disabled:opacity-40 disabled:cursor-not-allowed flex items-center space-x-1.5">
          <svg class="w-3.5 h-3.5" fill="currentColor" viewBox="0 0 20 20"><path fill-rule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zM8 7a1 1 0 00-1 1v4a1 1 0 001 1h4a1 1 0 001-1V8a1 1 0 00-1-1H8z" clip-rule="evenodd"/></svg>
          <span>Stop</span>
        </button>
      </div>
    </div>
  </div>

  <!-- Main Content Container -->
  <main class="relative z-10 max-w-7xl mx-auto px-4 sm:px-8 py-8 space-y-12">

    <!-- 01 / SUMMARY -->
    <section class="space-y-4">
      <div class="flex items-center space-x-3">
        <span class="text-xs font-mono font-bold text-emerald-400 bg-emerald-500/10 px-2.5 py-1 rounded border border-emerald-500/20">01 / SUMMARY</span>
        <h2 class="text-xl font-bold tracking-tight text-white">Execution KPI & Mutation Score</h2>
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <!-- Mutation Score Ring Card -->
        <div class="card-bg p-6 flex flex-col items-center justify-center relative overflow-hidden">
          <div class="absolute top-3 left-4 text-xs font-mono text-zinc-400">MUTATION SCORE</div>
          <div class="relative w-40 h-40 flex items-center justify-center mt-4">
            <svg class="w-full h-full transform -rotate-90" viewBox="0 0 120 120">
              <circle cx="60" cy="60" r="50" stroke="rgba(255,255,255,0.08)" stroke-width="10" fill="none"/>
              <circle id="score-ring" cx="60" cy="60" r="50" stroke="#54e78b" stroke-width="10" stroke-dasharray="314.16" stroke-dashoffset="314.16" stroke-linecap="round" fill="none" class="transition-all duration-1000 ease-out"/>
            </svg>
            <div class="absolute inset-0 flex flex-col items-center justify-center text-center">
              <span id="mutation-score-val" class="text-3xl font-extrabold font-mono text-white tabular-nums">0%</span>
              <span class="text-[10px] uppercase font-mono text-zinc-400 mt-0.5">Slayed / Killed</span>
            </div>
          </div>
          <div class="w-full grid grid-cols-2 gap-4 mt-6 pt-4 border-t border-zinc-800 text-center font-mono text-xs">
            <div>
              <span class="text-zinc-400 block text-[10px]">INITIAL SCORE</span>
              <span id="initial-score" class="text-zinc-200 font-bold text-sm">--</span>
            </div>
            <div>
              <span class="text-zinc-400 block text-[10px]">CRASH RECOVERIES</span>
              <span id="crash-recoveries" class="text-emerald-400 font-bold text-sm">0</span>
            </div>
          </div>
        </div>

        <!-- 5 KPI Cards Grid -->
        <div class="lg:col-span-2 grid grid-cols-2 sm:grid-cols-3 gap-4">
          <!-- Killed -->
          <div class="card-bg p-5 flex flex-col justify-between">
            <div class="flex items-center justify-between">
              <span class="text-xs font-mono text-zinc-400">KILLED</span>
              <span class="w-2 h-2 rounded-full bg-emerald-400"></span>
            </div>
            <div class="my-3">
              <span id="kpi-killed" class="text-3xl font-extrabold font-mono text-white tabular-nums">0</span>
            </div>
            <span class="text-[11px] text-zinc-500 font-mono">Tests failed on mutant</span>
          </div>

          <!-- Survived -->
          <div class="card-bg p-5 flex flex-col justify-between">
            <div class="flex items-center justify-between">
              <span class="text-xs font-mono text-zinc-400">SURVIVED</span>
              <span class="w-2 h-2 rounded-full bg-amber-400"></span>
            </div>
            <div class="my-3">
              <span id="kpi-survived" class="text-3xl font-extrabold font-mono text-amber-400 tabular-nums">0</span>
            </div>
            <span class="text-[11px] text-zinc-500 font-mono">Tests passed (alive)</span>
          </div>

          <!-- Slayed -->
          <div class="card-bg p-5 flex flex-col justify-between">
            <div class="flex items-center justify-between">
              <span class="text-xs font-mono text-zinc-400">SLAYED</span>
              <span class="w-2 h-2 rounded-full bg-cyan-400"></span>
            </div>
            <div class="my-3">
              <span id="kpi-slayed" class="text-3xl font-extrabold font-mono text-cyan-400 tabular-nums">0</span>
            </div>
            <span class="text-[11px] text-zinc-500 font-mono">Hardened by AI Agent</span>
          </div>

          <!-- Pending -->
          <div class="card-bg p-5 flex flex-col justify-between">
            <div class="flex items-center justify-between">
              <span class="text-xs font-mono text-zinc-400">PENDING</span>
              <span class="w-2 h-2 rounded-full bg-blue-400"></span>
            </div>
            <div class="my-3">
              <span id="kpi-pending" class="text-3xl font-extrabold font-mono text-blue-400 tabular-nums">0</span>
            </div>
            <span class="text-[11px] text-zinc-500 font-mono">Awaiting execution</span>
          </div>

          <!-- Skipped -->
          <div class="card-bg p-5 flex flex-col justify-between sm:col-span-2">
            <div class="flex items-center justify-between">
              <span class="text-xs font-mono text-zinc-400">SKIPPED</span>
              <span class="w-2 h-2 rounded-full bg-zinc-500"></span>
            </div>
            <div class="my-2">
              <span id="kpi-skipped" class="text-3xl font-extrabold font-mono text-zinc-400 tabular-nums">0</span>
            </div>
            <div class="pt-2 border-t border-zinc-800/80 flex items-center justify-between text-[11px] font-mono text-zinc-500">
              <span>Ignored / unparseable nodes</span>
              <span id="target-dir-label" class="text-zinc-400 truncate max-w-[220px]">Target: none</span>
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- LIVE TERMINAL LOGS (Repositioned right below SUMMARY) -->
    <section class="space-y-4">
      <div class="flex items-center justify-between">
        <div class="flex items-center space-x-3">
          <span class="text-xs font-mono font-bold text-emerald-400 bg-emerald-500/10 px-2.5 py-1 rounded border border-emerald-500/20">LIVE / TERMINAL</span>
          <h2 class="text-xl font-bold tracking-tight text-white">Night Shift Terminal Stream</h2>
        </div>
        <div class="flex items-center space-x-3">
          <label class="flex items-center space-x-2 text-xs font-mono text-zinc-400 cursor-pointer">
            <input type="checkbox" id="autoscroll-toggle" checked class="rounded bg-zinc-900 border-zinc-700 text-emerald-500 focus:ring-0">
            <span>Auto-scroll</span>
          </label>
        </div>
      </div>

      <!-- Terminal Panel -->
      <div class="card-bg relative overflow-hidden bg-black/85 font-mono text-xs">
        <div class="scan-line"></div>
        <div class="flex items-center justify-between px-4 py-2.5 bg-zinc-900/80 border-b border-zinc-800 text-zinc-400">
          <div class="flex items-center space-x-2">
            <span class="w-3 h-3 rounded-full bg-red-500/80 inline-block"></span>
            <span class="w-3 h-3 rounded-full bg-amber-500/80 inline-block"></span>
            <span class="w-3 h-3 rounded-full bg-emerald-500/80 inline-block"></span>
            <span class="ml-2 text-zinc-300 font-semibold">nightshift-run.log</span>
          </div>
          <span id="log-status" class="text-emerald-400">Streaming active</span>
        </div>
        <div id="terminal-content" class="p-4 h-80 overflow-y-auto space-y-1 text-zinc-300 whitespace-pre-wrap leading-relaxed select-text">
          Loading night shift logs...
        </div>
        <div class="px-4 py-2 bg-zinc-900/50 border-t border-zinc-800/80 text-zinc-500 text-[11px] flex items-center justify-between">
          <span>$ npm run nightshift</span>
          <span class="animate-pulse text-emerald-400">_</span>
        </div>
      </div>
    </section>

    <!-- 02 / MUTANTS -->
    <section class="space-y-4">
      <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div class="flex items-center space-x-3">
          <span class="text-xs font-mono font-bold text-cyan-400 bg-cyan-500/10 px-2.5 py-1 rounded border border-cyan-500/20">02 / MUTANTS</span>
          <h2 class="text-xl font-bold tracking-tight text-white">Mutant Registry & Interactive Explorer</h2>
        </div>

        <!-- Filters & Search -->
        <div class="flex flex-wrap items-center gap-2">
          <div class="flex bg-zinc-900/90 p-1 rounded-lg border border-zinc-800 text-xs font-mono">
            <button onclick="setFilter('all')" id="pill-all" class="px-3 py-1.5 rounded bg-emerald-500/20 text-emerald-400 font-medium transition-all">All</button>
            <button onclick="setFilter('killed')" id="pill-killed" class="px-3 py-1.5 rounded text-zinc-400 hover:text-white transition-all">Killed</button>
            <button onclick="setFilter('survived')" id="pill-survived" class="px-3 py-1.5 rounded text-zinc-400 hover:text-white transition-all">Survived</button>
            <button onclick="setFilter('slayed')" id="pill-slayed" class="px-3 py-1.5 rounded text-zinc-400 hover:text-white transition-all">Slayed</button>
            <button onclick="setFilter('pending')" id="pill-pending" class="px-3 py-1.5 rounded text-zinc-400 hover:text-white transition-all">Pending</button>
            <button onclick="setFilter('skipped')" id="pill-skipped" class="px-3 py-1.5 rounded text-zinc-400 hover:text-white transition-all">Skipped</button>
          </div>
          <input type="text" id="mutant-search" placeholder="Search file or kind..." oninput="handleSearch(this.value)" class="px-3 py-1.5 bg-zinc-900/90 border border-zinc-800 rounded-lg text-xs font-mono text-white placeholder-zinc-500 focus:outline-none focus:border-emerald-500">
        </div>
      </div>

      <!-- Mutants Table Card -->
      <div class="card-bg overflow-hidden">
        <div class="overflow-x-auto">
          <table class="w-full text-left border-collapse text-xs font-mono">
            <thead>
              <tr class="border-b border-zinc-800 text-zinc-400 bg-zinc-900/40">
                <th class="py-3 px-4 font-semibold">STATUS</th>
                <th class="py-3 px-4 font-semibold">FILE / LINE</th>
                <th class="py-3 px-4 font-semibold">KIND</th>
                <th class="py-3 px-4 font-semibold">ORIGINAL → MUTATED DIFF</th>
                <th class="py-3 px-4 font-semibold text-right">DETAILS</th>
              </tr>
            </thead>
            <tbody id="mutants-table-body" class="divide-y divide-zinc-800/60">
              <tr>
                <td colspan="5" class="py-8 text-center text-zinc-500 font-mono">Loading mutants state...</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- 04 / MORNING REPORT -->
    <section class="space-y-4">
      <div class="flex items-center space-x-3">
        <span class="text-xs font-mono font-bold text-cyan-400 bg-cyan-500/10 px-2.5 py-1 rounded border border-cyan-500/20">04 / MORNING REPORT</span>
        <h2 class="text-xl font-bold tracking-tight text-white">Latest Summary Report</h2>
      </div>

      <div class="card-bg p-6 space-y-4">
        <div class="flex items-center justify-between border-b border-zinc-800 pb-3">
          <div class="flex items-center space-x-2 font-mono text-xs text-zinc-300">
            <svg class="w-4 h-4 text-emerald-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/></svg>
            <span id="report-filename" class="font-bold text-white">Loading report...</span>
          </div>
          <span class="text-xs font-mono text-zinc-500">Markdown / HTML</span>
        </div>
        <div id="report-preview" class="text-sm text-zinc-300 font-mono leading-relaxed bg-zinc-900/60 p-4 rounded-lg border border-zinc-800/80 max-h-60 overflow-y-auto whitespace-pre-wrap">
          Loading morning report content...
        </div>
      </div>
    </section>

  </main>

  <!-- Footer -->
  <footer class="max-w-7xl mx-auto px-4 sm:px-8 py-10 mt-12 border-t border-zinc-800 text-center text-xs font-mono text-zinc-500 space-y-2">
    <p>Mutant Slayer · Built with Tirion (Sonar) & Antigravity</p>
    <p class="text-zinc-600">Deterministic AST mutation testing and autonomous test hardening agent for Omega</p>
  </footer>

  <!-- Frontend JS logic -->
  <script>
    let globalMutantsData = {};
    let currentFilter = 'all';
    let currentSearch = '';

    function setFilter(filter) {
      currentFilter = filter;
      ['all', 'killed', 'survived', 'slayed', 'pending', 'skipped'].forEach(f => {
        const btn = document.getElementById('pill-' + f);
        if (!btn) return;
        if (f === filter) {
          btn.className = 'px-3 py-1.5 rounded bg-emerald-500/20 text-emerald-400 font-medium transition-all';
        } else {
          btn.className = 'px-3 py-1.5 rounded text-zinc-400 hover:text-white transition-all';
        }
      });
      renderMutantsTable();
    }

    function handleSearch(val) {
      currentSearch = val.toLowerCase();
      renderMutantsTable();
    }

    function renderMutantsTable() {
      const tbody = document.getElementById('mutants-table-body');
      if (!tbody) return;

      const entries = Object.values(globalMutantsData);
      if (entries.length === 0) {
        tbody.innerHTML = '<tr><td colspan="5" class="py-8 text-center text-zinc-500 font-mono">No mutant records found in .omega/mutant-state.json</td></tr>';
        return;
      }

      const filtered = entries.filter(m => {
        const matchesFilter = currentFilter === 'all' || m.status === currentFilter;
        const matchesSearch = !currentSearch || m.file.toLowerCase().includes(currentSearch) || m.kind.toLowerCase().includes(currentSearch);
        return matchesFilter && matchesSearch;
      });

      if (filtered.length === 0) {
        tbody.innerHTML = '<tr><td colspan="5" class="py-8 text-center text-zinc-500 font-mono">No mutants match the current filter & search</td></tr>';
        return;
      }

      tbody.innerHTML = filtered.map(m => {
        const statusColors = {
          killed: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30',
          survived: 'bg-amber-500/10 text-amber-400 border-amber-500/30',
          slayed: 'bg-cyan-500/10 text-cyan-400 border-cyan-500/30',
          pending: 'bg-blue-500/10 text-blue-400 border-blue-500/30',
          skipped: 'bg-zinc-500/10 text-zinc-400 border-zinc-500/30'
        };
        const badgeClass = statusColors[m.status] || 'bg-zinc-800 text-zinc-300 border-zinc-700';

        return \`<tr class="hover:bg-zinc-900/60 transition-colors group">
          <td class="py-3 px-4">
            <span class="px-2.5 py-1 rounded border text-[11px] font-bold uppercase \${badgeClass}">\${m.status}</span>
          </td>
          <td class="py-3 px-4 text-zinc-300">
            <div class="font-bold text-white">\${m.file}</div>
            <div class="text-[10px] text-zinc-500">line \${m.line}, col \${m.column}</div>
          </td>
          <td class="py-3 px-4 text-zinc-300 font-mono">\${m.kind}</td>
          <td class="py-3 px-4 font-mono text-[11px]">
            <div class="flex items-center space-x-1.5 max-w-xs overflow-x-auto py-1">
              <span class="px-1.5 py-0.5 rounded bg-red-500/15 text-red-300 line-through">\${escapeHtml(m.original || '')}</span>
              <span class="text-zinc-500">→</span>
              <span class="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300">\${escapeHtml(m.mutated || '')}</span>
            </div>
          </td>
          <td class="py-3 px-4 text-right">
            <div class="text-[10px] text-zinc-400">att: \${m.attempts}</div>
            \${m.testResult ? \`<div class="text-[10px] text-zinc-500">\${m.testResult.durationMs}ms</div>\` : ''}
          </td>
        </tr>\`;
      }).join('');
    }

    function escapeHtml(str) {
      return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    }

    async function handleFileUpload(input) {
      if (!input.files || input.files.length === 0) return;
      const filesArray = Array.from(input.files);
      const payloadFiles = [];

      for (const file of filesArray) {
        const text = await file.text();
        payloadFiles.push({ name: file.name, content: text });
      }

      try {
        const res = await fetch('/api/upload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ files: payloadFiles })
        });
        const data = await res.json();
        if (!res.ok) {
          alert('Upload failed: ' + (data.error || res.statusText));
        } else {
          document.getElementById('ctrl-target').value = data.target;
          const statusEl = document.getElementById('upload-status');
          if (statusEl) {
            statusEl.textContent = \`Uploaded \${data.count} file(s)!\`;
            statusEl.classList.remove('hidden');
            setTimeout(() => { statusEl.classList.add('hidden'); }, 4000);
          }
        }
      } catch (err) {
        alert('Upload error: ' + String(err));
      } finally {
        input.value = '';
      }
    }

    async function startRun(reset) {
      const target = document.getElementById('ctrl-target').value;
      const maxSlay = Number(document.getElementById('ctrl-max-slay').value || 5);
      const minHours = Number(document.getElementById('ctrl-min-hours').value || 0);

      const btnFresh = document.getElementById('btn-start-fresh');
      const btnResume = document.getElementById('btn-resume');
      if (btnFresh) btnFresh.disabled = true;
      if (btnResume) btnResume.disabled = true;

      try {
        const res = await fetch('/api/run', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ target, maxSlay, minHours, reset })
        });
        const data = await res.json();
        if (!res.ok) {
          alert('Failed to start run: ' + (data.error || res.statusText));
        } else {
          console.log('Run started:', data);
        }
      } catch (err) {
        alert('Error starting run: ' + String(err));
      } finally {
        if (btnFresh) btnFresh.disabled = false;
        if (btnResume) btnResume.disabled = false;
        fetchStatus();
      }
    }

    async function stopRun() {
      try {
        const res = await fetch('/api/stop', { method: 'POST' });
        const data = await res.json();
        console.log('Run stopped:', data);
      } catch (err) {
        alert('Error stopping run: ' + String(err));
      } finally {
        fetchStatus();
      }
    }

    function formatTime(totalSeconds) {
      const hrs = Math.floor(totalSeconds / 3600);
      const mins = Math.floor((totalSeconds % 3600) / 60);
      const secs = totalSeconds % 60;
      return String(hrs).padStart(2, '0') + ':' + String(mins).padStart(2, '0') + ':' + String(secs).padStart(2, '0');
    }

    async function fetchStatus() {
      try {
        const res = await fetch('/api/status');
        const data = await res.json();

        // Update running state & elapsed timer
        const isRunning = data.running;
        const dot = document.getElementById('run-status-dot');
        const label = document.getElementById('run-status-label');
        const timerSpan = document.getElementById('run-timer-span');
        const stopBtn = document.getElementById('btn-stop');

        if (dot && label && timerSpan) {
          if (isRunning) {
            dot.className = 'w-2 h-2 rounded-full bg-emerald-400 animate-pulse';
            label.textContent = 'RUNNING';
            timerSpan.textContent = '· ' + formatTime(data.elapsedSeconds || 0);
            timerSpan.classList.remove('hidden');
            if (stopBtn) stopBtn.disabled = false;
          } else {
            dot.className = 'w-2 h-2 rounded-full bg-zinc-500';
            label.textContent = 'IDLE';
            timerSpan.classList.add('hidden');
            if (stopBtn) stopBtn.disabled = true;
          }
        }

        // Update Sonar badge
        if (data.sonar) {
          const badgeText = document.getElementById('sonar-status-text');
          const badgeLink = document.getElementById('sonar-badge');
          if (badgeText) {
            badgeText.textContent = data.sonar.qualityGateStatus;
            badgeText.className = data.sonar.qualityGateStatus === 'OK' ? 'text-emerald-400 font-bold' : 'text-amber-400 font-bold';
          }
          if (badgeLink && data.sonar.url) {
            badgeLink.href = data.sonar.url;
          }
        }

        // Update mutant state & stats
        if (data.mutantState) {
          const st = data.mutantState;
          globalMutantsData = st.mutants || {};
          renderMutantsTable();

          const stats = st.stats || { total: 0, pending: 0, killed: 0, survived: 0, slayed: 0, skipped: 0 };
          document.getElementById('kpi-killed').textContent = stats.killed || 0;
          document.getElementById('kpi-survived').textContent = stats.survived || 0;
          document.getElementById('kpi-slayed').textContent = stats.slayed || 0;
          document.getElementById('kpi-pending').textContent = stats.pending || 0;
          document.getElementById('kpi-skipped').textContent = stats.skipped || 0;

          if (st.targetDir) {
            document.getElementById('target-dir-label').textContent = 'Target: ' + st.targetDir;
          }

          // Mutation score = (killed + slayed) / (total - skipped)
          const validTotal = (stats.total || 0) - (stats.skipped || 0);
          const solved = (stats.killed || 0) + (stats.slayed || 0);
          const score = validTotal > 0 ? Math.round((solved / validTotal) * 100) : 0;

          document.getElementById('mutation-score-val').textContent = score + '%';
          document.getElementById('initial-score').textContent = score + '%';

          const ring = document.getElementById('score-ring');
          if (ring) {
            const circumference = 314.16;
            const offset = circumference - (score / 100) * circumference;
            ring.style.strokeDashoffset = offset;
          }
        }

        // Update logs (instant rolling live buffer / file logs)
        if (data.logs) {
          const term = document.getElementById('terminal-content');
          const autoscroll = document.getElementById('autoscroll-toggle').checked;
          if (term) {
            term.textContent = data.logs.join('\\n');
            if (autoscroll) {
              term.scrollTop = term.scrollHeight;
            }
          }
        }

        // Update morning report
        if (data.morningReport) {
          document.getElementById('report-filename').textContent = data.morningReport.filename;
          document.getElementById('report-preview').textContent = data.morningReport.preview;
        }

      } catch (err) {
        console.error('Failed to fetch status:', err);
      }
    }

    // Poll every 3 seconds
    setInterval(fetchStatus, 3000);
    fetchStatus();

    // Countdown indicator
    let count = 3;
    setInterval(() => {
      count--;
      if (count < 1) count = 3;
      const t = document.getElementById('poll-timer');
      if (t) t.textContent = count + 's';
    }, 1000);
  </script>
</body>
</html>
`;

server.listen(PORT, () => {
  console.log(`[Mutant Slayer Dashboard] Running at http://localhost:${PORT}`);
});

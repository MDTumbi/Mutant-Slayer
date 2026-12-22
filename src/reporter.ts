/**
 * Morning Reporter - Generates markdown and HTML reports for Mutant Slayer runs.
 */

import { writeFileSync, mkdirSync, existsSync } from 'fs';
import { resolve, dirname, join, relative } from 'path';
import os from 'os';
import { execSync } from 'child_process';
import PDFDocument from 'pdfkit';
import { CheckpointData, MutantState, MutantStatus } from './state.js';
import { SonarProjectStatus } from './sonar.js';

export interface ReportOptions {
  targetDir: string;
  runId: string;
  startTime: Date;
  endTime: Date;
  crashRecoveries: number;
  slayedMutants: Array<{ mutant: MutantState; testAdded: string }>;
  skippedMutants: MutantState[];
  sonarStatus: SonarProjectStatus;
}

export interface ReportData {
  runId: string;
  targetDir: string;
  startTime: string;
  endTime: string;
  durationMs: number;
  crashRecoveries: number;
  stats: {
    total: number;
    killed: number;
    survived: number;
    slayed: number;
    skipped: number;
    pending: number;
  };
  mutationScores: {
    initial: number;
    final: number;
    improvement: number;
  };
  slayedMutants: Array<{
    id: string;
    file: string;
    kind: string;
    original: string;
    mutated: string;
    line: number;
    testAdded: string;
  }>;
  skippedMutants: Array<{
    id: string;
    file: string;
    kind: string;
    original: string;
    mutated: string;
    line: number;
    reason: string;
  }>;
  newTestsAdded: number;
  sonarStatus: SonarProjectStatus;
}

/**
 * Formats a target or file path cleanly relative to cwd.
 */
export function formatReportPath(filePath: string): string {
  try {
    const rel = relative(process.cwd(), resolve(filePath));
    return rel.startsWith('..') ? filePath : rel.replace(/\\/g, '/');
  } catch {
    return filePath;
  }
}

/**
 * Shortens a mutant ID to ONLY the short hash (e.g. MUT-fe1d..bbfb).
 */
export function shortMutantId(id: string): string {
  if (!id.startsWith('MUT-')) return id;
  const parts = id.split('-');
  const hash = parts[parts.length - 1] || '';
  if (hash.length >= 8) {
    const sliceLen = Math.min(4, Math.floor(hash.length / 2));
    return `MUT-${hash.slice(0, sliceLen)}..${hash.slice(-sliceLen)}`;
  }
  return id;
}

function getStatusEmoji(status: MutantStatus): string {
  const emojis: Record<MutantStatus, string> = {
    killed: '✅',
    survived: '🧟',
    slayed: '⚔️',
    skipped: '⏭️',
    pending: '⏳',
    error: '❌',
  };
  return emojis[status] || '❓';
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

/**
 * Builds report data from checkpoint and run metadata.
 */
export function buildReportData(
  checkpoint: CheckpointData,
  options: ReportOptions
): ReportData {
  const mutants = Object.values(checkpoint.mutants);
  const stats = {
    total: mutants.length,
    killed: mutants.filter(m => m.status === 'killed').length,
    survived: mutants.filter(m => m.status === 'survived').length,
    slayed: mutants.filter(m => m.status === 'slayed').length,
    skipped: mutants.filter(m => m.status === 'skipped').length,
    pending: mutants.filter(m => m.status === 'pending').length,
  };

  const denom = Math.max(1, stats.total - stats.skipped);
  const initialMutationScore = stats.total > 0
    ? (stats.killed / denom) * 100
    : 0;

  const finalMutationScore = stats.total > 0
    ? ((stats.killed + stats.slayed) / denom) * 100
    : 0;

  return {
    runId: options.runId,
    targetDir: formatReportPath(options.targetDir),
    startTime: options.startTime.toISOString(),
    endTime: options.endTime.toISOString(),
    durationMs: options.endTime.getTime() - options.startTime.getTime(),
    crashRecoveries: options.crashRecoveries,
    stats,
    mutationScores: {
      initial: Math.round(initialMutationScore * 100) / 100,
      final: Math.round(finalMutationScore * 100) / 100,
      improvement: Math.round((finalMutationScore - initialMutationScore) * 100) / 100,
    },
    slayedMutants: options.slayedMutants.map(({ mutant, testAdded }) => ({
      id: mutant.id,
      file: formatReportPath(mutant.file),
      kind: mutant.kind,
      original: mutant.original,
      mutated: mutant.mutated,
      line: mutant.line,
      testAdded,
    })),
    skippedMutants: Array.from(
      new Map(options.skippedMutants.map(m => [m.id, m])).values()
    ).map(m => ({
      id: m.id,
      file: formatReportPath(m.file),
      kind: m.kind,
      original: m.original,
      mutated: m.mutated,
      line: m.line,
      reason: m.testResult?.error || `${m.original} → ${m.mutated}`,
    })),
    newTestsAdded: options.slayedMutants.length,
    sonarStatus: options.sonarStatus,
  };
}

/**
 * Generates Markdown morning report.
 */
export function generateMarkdownReport(data: ReportData): string {
  const durationMinutes = Math.round(data.durationMs / 60000 * 10) / 10;
  const startLocal = new Date(data.startTime).toLocaleString();
  const endLocal = new Date(data.endTime).toLocaleString();

  let md = `# 🌅 Mutant Slayer Morning Report\n\n`;
  md += `**Run ID:** \`${data.runId}\`  \n`;
  md += `**Target:** \`${data.targetDir}\`  \n`;
  md += `**Started:** ${startLocal}  \n`;
  md += `**Completed:** ${endLocal}  \n`;
  md += `**Duration:** ${durationMinutes} minutes  \n`;
  md += `**Crash Recoveries:** ${data.crashRecoveries}  \n`;
  md += `**SonarQube Cloud Quality Gate:** ${data.sonarStatus.qualityGateStatus} | **Open Issues:** ${data.sonarStatus.openIssues} ([Dashboard](${data.sonarStatus.url}))\n\n`;

  md += `## 📊 Mutation Score Summary\n\n`;
  md += `| Metric | Value |\n`;
  md += `|--------|-------|\n`;
  md += `| Initial Mutation Score | ${data.mutationScores.initial}% |\n`;
  md += `| Final Mutation Score | ${data.mutationScores.final}% |\n`;
  md += `| Improvement | +${data.mutationScores.improvement}% |\n`;
  md += `| New Tests Added | ${data.newTestsAdded} |\n\n`;

  md += `## 📈 Mutant Status Breakdown\n\n`;
  md += `| Status | Count | Percentage |\n`;
  md += `|--------|-------|------------|\n`;
  for (const [status, count] of Object.entries(data.stats) as Array<[keyof typeof data.stats, number]>) {
    if (status === 'total') continue;
    const pct = data.stats.total > 0 ? Math.round((count / data.stats.total) * 1000) / 10 : 0;
    const emoji = getStatusEmoji(status as MutantStatus);
    md += `| ${emoji} ${status.charAt(0).toUpperCase() + status.slice(1)} | ${count} | ${pct}% |\n`;
  }
  md += `| **Total** | **${data.stats.total}** | **100%** |\n\n`;

  if (data.slayedMutants.length > 0) {
    md += `## ⚔️ Slayed Mutants (${data.slayedMutants.length})\n\n`;
    for (const m of data.slayedMutants) {
      md += `### Mutant \`${shortMutantId(m.id)}\` (${m.kind})\n`;
      md += `- **File:** \`${m.file}:${m.line}\`\n`;
      md += `- **Mutation:** \`${m.original}\` → \`${m.mutated}\`\n`;
      md += `- **Test Added:**\n\`\`ts\n${m.testAdded}\n\`\`\`\n\n`;
    }
  }

  if (data.skippedMutants.length > 0) {
    md += `## 🧟 Remaining Surviving Mutants (${data.skippedMutants.length})\n\n`;
    md += `| Mutant | File:Line | Kind | Mutation Diff |\n`;
    md += `|--------|-----------|------|---------------|\n`;
    for (const m of data.skippedMutants) {
      md += `| \`${shortMutantId(m.id)}\` | \`${m.file}:${m.line}\` | \`${m.kind}\` | \`${m.original}\` → \`${m.mutated}\` |\n`;
    }
    md += `\n`;
  }

  md += `---
*Generated by Mutant Slayer — Night Shift Hackathon (WeMakeDevs × Sonar × Future AGI)*\n`;

  return md;
}

/**
 * Generates HTML morning report (Publication-Grade Linear / WeMakeDevs Style).
 */
export function generateHtmlReport(data: ReportData): string {
  const durationMinutes = Math.round(data.durationMs / 60000 * 10) / 10;
  const startLocal = new Date(data.startTime).toLocaleString();
  const endLocal = new Date(data.endTime).toLocaleString();

  const total = data.stats.total || 1;
  const killedPct = Math.round((data.stats.killed / total) * 100);
  const slayedPct = Math.round((data.stats.slayed / total) * 100);
  const survivedPct = Math.max(0, 100 - killedPct - slayedPct);

  const sonarGate = data.sonarStatus.qualityGateStatus.toUpperCase();
  let sonarBadgeBg = 'rgba(234, 179, 8, 0.15)';
  let sonarBadgeColor = '#ca8a04';
  if (sonarGate.includes('OK') || sonarGate.includes('PASS')) {
    sonarBadgeBg = 'rgba(34, 197, 94, 0.15)';
    sonarBadgeColor = '#16a34a';
  } else if (sonarGate.includes('ERR') || sonarGate.includes('FAIL')) {
    sonarBadgeBg = 'rgba(239, 68, 68, 0.15)';
    sonarBadgeColor = '#dc2626';
  }

  const statusColors: Record<MutantStatus, string> = {
    killed: '#22c55e',
    survived: '#ef4444',
    slayed: '#3b82f6',
    skipped: '#6b7280',
    pending: '#eab308',
    error: '#dc2626',
  };

  const statusEmojis: Record<MutantStatus, string> = {
    killed: '✅',
    survived: '🧟',
    slayed: '⚔️',
    skipped: '⏭️',
    pending: '⏳',
    error: '❌',
  };

  let html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Mutant Slayer Morning Report - ${data.runId}</title>
  <style>
    @page { size: A4; margin: 12mm; }
    @media print {
      body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      .header { -webkit-print-color-adjust: exact; print-color-adjust: exact; background: #0f172a !important; color: #ffffff !important; }
    }
    :root {
      --primary: #2563eb;
      --success: #22c55e;
      --danger: #ef4444;
      --warning: #eab308;
      --background: #f8fafc;
      --card-bg: #ffffff;
      --text: #0f172a;
      --text-muted: #64748b;
      --border: #e2e8f0;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; }
    body { background: var(--background); color: var(--text); line-height: 1.5; padding: 1.5rem; font-size: 11px; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .container { max-width: 960px; margin: 0 auto; background: var(--card-bg); border-radius: 16px; box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.05); overflow: hidden; border: 1px solid var(--border); }
    .header { background: #0f172a; color: #ffffff; padding: 1.75rem 2rem; text-align: center; break-inside: avoid; border-bottom: 3px solid #3b82f6; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .header h1 { font-size: 1.75rem; font-weight: 800; letter-spacing: -0.025em; margin-bottom: 0.35rem; display: flex; align-items: center; justify-content: center; gap: 0.5rem; white-space: nowrap; color: #ffffff; }
    .header p { color: #94a3b8; font-size: 0.9rem; font-weight: 400; }
    .meta-bar {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 1rem;
      padding: 1.25rem 2rem;
      background: #f1f5f9;
      border-bottom: 1px solid var(--border);
      break-inside: avoid;
    }
    .meta-item { text-align: center; word-break: break-word; }
    .meta-label { font-size: 0.65rem; text-transform: uppercase; letter-spacing: 0.05em; color: var(--text-muted); font-weight: 600; }
    .meta-value { font-size: 0.95rem; font-weight: 600; color: var(--text); word-break: break-all; }
    .content { padding: 2rem; }
    .section { margin-bottom: 2rem; }
    .section h2 {
      font-size: 1.25rem;
      color: var(--text);
      margin-bottom: 1rem;
      padding-bottom: 0.35rem;
      border-bottom: 2px solid var(--border);
      break-after: avoid;
    }
    .section.surviving-section {
      page-break-before: always;
      break-before: page;
    }
    .score-cards {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      align-items: stretch;
      gap: 0.85rem;
      break-inside: avoid;
    }
    .score-card {
      background: #ffffff;
      border-radius: 10px;
      padding: 1rem 0.35rem;
      text-align: center;
      border: 1px solid var(--border);
      box-shadow: 0 1px 3px rgba(0,0,0,0.02);
      break-inside: avoid;
      display: flex;
      flex-direction: column;
      justify-content: center;
      position: relative;
      overflow: hidden;
    }
    .score-card::before { content: ''; position: absolute; top: 0; left: 0; right: 0; height: 3px; }
    .score-card.initial::before { background: var(--danger); }
    .score-card.final::before { background: var(--success); }
    .score-card.improvement::before { background: #8b5cf6; }
    .score-card.tests::before { background: var(--primary); }
    .score-value { font-size: 1.5rem; font-weight: 800; color: var(--text); font-variant-numeric: tabular-nums; }
    .score-label { font-size: 0.6rem; color: var(--text-muted); text-transform: uppercase; letter-spacing: 0.03em; white-space: nowrap; font-weight: 600; margin-top: 0.2rem; }
    .progress-bar-container {
      margin-top: 1.25rem;
      background: #e2e8f0;
      height: 10px;
      border-radius: 9999px;
      overflow: hidden;
      display: flex;
      width: 100%;
      box-shadow: inset 0 1px 2px rgba(0,0,0,0.06);
      break-inside: avoid;
    }
    .progress-segment { height: 100%; transition: width 0.3s ease; }
    .progress-legend {
      display: flex;
      justify-content: space-between;
      margin-top: 0.5rem;
      font-size: 0.75rem;
      color: var(--text-muted);
      break-inside: avoid;
    }
    .legend-item { display: flex; align-items: center; gap: 0.35rem; font-weight: 500; }
    .legend-dot { width: 8px; height: 8px; border-radius: 50%; }
    table { width: 100%; border-collapse: collapse; margin-top: 0.75rem; table-layout: fixed; }
    thead { display: table-header-group; }
    tr { break-inside: avoid; }
    th, td { padding: 0.45rem 0.5rem; text-align: left; border-bottom: 1px solid var(--border); word-break: break-word; font-size: 10.5px; }
    th { background: #f8fafc; font-weight: 600; color: #475569; text-transform: uppercase; font-size: 0.62rem; letter-spacing: 0.05em; }
    tr:hover td { background: #f8fafc; }
    .col-id { width: 18%; }
    .col-file { width: 38%; }
    .col-kind { width: 26%; }
    .col-details { width: 18%; }
    .status-badge {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      padding: 0.2rem 0.5rem;
      border-radius: 9999px;
      font-size: 0.7rem;
      font-weight: 600;
      text-transform: uppercase;
    }
    .mutant-card {
      background: #ffffff;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 1rem 1.25rem;
      margin-bottom: 1rem;
      box-shadow: 0 1px 3px rgba(0,0,0,0.02);
      break-inside: avoid;
    }
    .mutant-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 0.5rem;
    }
    .mutant-id { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.8rem; font-weight: 600; color: #475569; background: #f1f5f9; padding: 0.15rem 0.4rem; border-radius: 4px; }
    .code-block {
      background: #0f172a;
      color: #e2e8f0;
      padding: 0.75rem 1rem;
      border-radius: 8px;
      overflow-x: auto;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 10px;
      margin-top: 0.35rem;
      white-space: pre-wrap;
      word-break: break-all;
    }
    .diff-pill {
      display: inline-block;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      background: #f1f5f9;
      border: 1px solid var(--border);
      padding: 0.1rem 0.3rem;
      border-radius: 4px;
      font-size: 9.5px;
      word-break: break-all;
    }
    .footer { text-align: center; padding: 1.25rem; background: #f8fafc; border-top: 1px solid var(--border); color: var(--text-muted); font-size: 0.75rem; break-inside: avoid; }
  </style>
</head>
<body>
  <div class="container">
    <header class="header">
      <h1>🧬⚔️ Mutant Slayer Morning Report</h1>
      <p>Autonomous AST Mutation Testing & Test Hardening Agent</p>
    </header>

    <div class="meta-bar">
      <div class="meta-item">
        <div class="meta-label">Run ID</div>
        <div class="meta-value" style="font-size: 0.75rem; font-family: monospace;">${data.runId.slice(0, 13)}..</div>
      </div>
      <div class="meta-item">
        <div class="meta-label">Target Directory</div>
        <div class="meta-value" style="font-size: 0.75rem; font-family: monospace;">${data.targetDir}</div>
      </div>
      <div class="meta-item">
        <div class="meta-label">Duration</div>
        <div class="meta-value">${durationMinutes} mins</div>
      </div>
      <div class="meta-item">
        <div class="meta-label">SonarQube Gate</div>
        <div class="meta-value">
          <span style="display: inline-block; padding: 0.15rem 0.5rem; border-radius: 9999px; font-size: 0.75rem; font-weight: 700; background: ${sonarBadgeBg}; color: ${sonarBadgeColor};">
            ${sonarGate}
          </span>
        </div>
      </div>
    </div>

    <div class="content">
      <section class="section">
        <h2>📊 Mutation Score Summary</h2>
        <div class="score-cards">
          <div class="score-card initial">
            <div class="score-value">${data.mutationScores.initial}%</div>
            <div class="score-label">Initial Score</div>
          </div>
          <div class="score-card final">
            <div class="score-value">${data.mutationScores.final}%</div>
            <div class="score-label">Final Score</div>
          </div>
          <div class="score-card improvement">
            <div class="score-value">+${data.mutationScores.improvement}%</div>
            <div class="score-label">Improvement</div>
          </div>
          <div class="score-card tests">
            <div class="score-value">${data.newTestsAdded}</div>
            <div class="score-label">New Tests Added</div>
          </div>
        </div>

        <div class="progress-bar-container">
          <div class="progress-segment" style="width: ${killedPct}%; background: var(--success);" title="Killed: ${data.stats.killed}"></div>
          <div class="progress-segment" style="width: ${slayedPct}%; background: var(--primary);" title="Slayed: ${data.stats.slayed}"></div>
          <div class="progress-segment" style="width: ${survivedPct}%; background: var(--danger);" title="Survived: ${data.stats.survived}"></div>
        </div>
        <div class="progress-legend">
          <div class="legend-item"><div class="legend-dot" style="background: var(--success);"></div> Killed (${data.stats.killed})</div>
          <div class="legend-item"><div class="legend-dot" style="background: var(--primary);"></div> Slayed by Tirion (${data.stats.slayed})</div>
          <div class="legend-item"><div class="legend-dot" style="background: var(--danger);"></div> Surviving (${data.stats.survived})</div>
        </div>
      </section>

      <section class="section">
        <h2>📈 Mutant Status Breakdown</h2>
        <table>
          <thead>
            <tr><th class="col-id">Status</th><th class="col-file">Count</th><th class="col-kind">Percentage</th></tr>
          </thead>
          <tbody>`;

  for (const [status, count] of Object.entries(data.stats) as Array<[keyof typeof data.stats, number]>) {
    if (status === 'total') continue;
    const pct = data.stats.total > 0 ? Math.round((count / data.stats.total) * 1000) / 10 : 0;
    const color = statusColors[status as MutantStatus] || '#6b7280';
    const emoji = statusEmojis[status as MutantStatus] || '❓';
    html += `
            <tr>
              <td><span class="status-badge" style="background: ${color}20; color: ${color};">${emoji} ${status.charAt(0).toUpperCase() + status.slice(1)}</span></td>
              <td>${count}</td>
              <td>${pct}%</td>
            </tr>`;
  }

  html += `
            <tr style="font-weight: 600; background: #f8fafc;">
              <td>Total</td>
              <td>${data.stats.total}</td>
              <td>100%</td>
            </tr>
          </tbody>
        </table>
      </section>`;

  if (data.slayedMutants.length > 0) {
    html += `
      <section class="section">
        <h2>⚔️ Slayed Mutants (${data.slayedMutants.length})</h2>
        <p style="margin-bottom: 1rem; color: var(--text-muted);">These mutants survived initially but were successfully killed by newly generated test assertions:</p>`;

    for (const m of data.slayedMutants) {
      const compactId = shortMutantId(m.id);
      html += `
        <div class="mutant-card">
          <div class="mutant-header">
            <span class="status-badge" style="background: ${statusColors.slayed}20; color: ${statusColors.slayed};">
              ${statusEmojis.slayed} Slayed
            </span>
            <span class="mutant-id">${compactId}</span>
          </div>
          <div style="margin-bottom: 0.35rem; word-break: break-all;"><strong>File:</strong> <code>${m.file}:${m.line}</code></div>
          <div style="margin-bottom: 0.35rem;"><strong>Kind:</strong> <code style="white-space: nowrap; background: #f1f5f9; padding: 0.1rem 0.3rem; border-radius: 4px;">${m.kind}</code></div>
          <div style="margin-bottom: 0.75rem; word-break: break-all;"><strong>Mutation:</strong> <span class="diff-pill">${escapeHtml(m.original)} → ${escapeHtml(m.mutated)}</span></div>
          <div><strong>Test Added:</strong></div>
          <pre class="code-block">${escapeHtml(m.testAdded)}</pre>
        </div>`;
    }

    html += `</section>`;
  }

  if (data.skippedMutants.length > 0) {
    html += `
      <section class="section surviving-section">
        <h2>🧟 Remaining Surviving Mutants (${data.skippedMutants.length})</h2>
        <p style="margin-bottom: 1rem; color: var(--text-muted);">These surviving mutants could not be automatically slayed during this run:</p>
        <table>
          <thead>
            <tr><th class="col-id">Mutant ID</th><th class="col-file">File:Line</th><th class="col-kind">Kind</th><th class="col-details">Mutation Diff</th></tr>
          </thead>
          <tbody>`;

    for (const m of data.skippedMutants) {
      const compactId = shortMutantId(m.id);
      html += `
            <tr>
              <td><span style="font-family: monospace; font-weight: 600; white-space: nowrap; font-size: 9.5px;">${compactId}</span></td>
              <td><code style="word-break: break-all; font-size: 10px;">${m.file}:${m.line}</code></td>
              <td><code style="white-space: nowrap; background: #f1f5f9; padding: 0.1rem 0.25rem; border-radius: 4px; font-size: 9.5px;">${m.kind}</code></td>
              <td><span class="diff-pill">${escapeHtml(m.original)} → ${escapeHtml(m.mutated)}</span></td>
            </tr>`;
    }

    html += `
          </tbody>
        </table>
      </section>`;
  }

  html += `
    </div>

    <footer class="footer">
      Generated by <strong>Mutant Slayer</strong> for Night Shift Hackathon — WeMakeDevs × Sonar × Future AGI
    </footer>
  </div>
</body>
</html>`;

  return html;
}

/**
 * Exports Morning Report PDF to user's Downloads folder.
 * Tries Chrome headless print first; falls back to pure-JS PDFKit generation.
 */
export async function exportReportPdf(htmlPath: string, reportData: ReportData): Promise<string> {
  const downloadsDir = join(os.homedir(), 'Downloads');
  if (!existsSync(downloadsDir)) {
    mkdirSync(downloadsDir, { recursive: true });
  }

  const pdfFileName = `mutant-slayer-report-${reportData.runId.slice(0, 8)}.pdf`;
  const pdfPath = join(downloadsDir, pdfFileName);

  // Try Chrome headless first with --no-pdf-header-footer
  const chromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  if (existsSync(chromePath)) {
    try {
      const fileUrl = `file://${resolve(htmlPath).replace(/\\/g, '/')}`;
      const cmd = `"${chromePath}" --headless=new --disable-gpu --no-pdf-header-footer --print-to-pdf="${pdfPath}" "${fileUrl}"`;
      execSync(cmd, { stdio: 'ignore', timeout: 15000 });
      if (existsSync(pdfPath)) {
        return pdfPath;
      }
    } catch {
      // Fallback to pdfkit below
    }
  }

  // Pure-JS PDF fallback using pdfkit
  return new Promise((resolvePromise, rejectPromise) => {
    try {
      const doc = new PDFDocument({ margin: 50, size: 'A4' });
      const stream = require('fs').createWriteStream(pdfPath);
      doc.pipe(stream);

      // Title Banner
      doc.fillColor('#1e1b4b').fontSize(24).text('Mutant Slayer Morning Report', { align: 'center' });
      doc.fontSize(10.5).fillColor('#6b7280').text('Autonomous AST Mutation Testing & Test Hardening Agent', { align: 'center' });
      doc.moveDown(1.5);

      // Metadata block
      doc.fontSize(10).fillColor('#1f2937');
      doc.text(`Run ID: ${reportData.runId}`);
      doc.text(`Target: ${reportData.targetDir}`);
      doc.text(`Started: ${new Date(reportData.startTime).toLocaleString()}`);
      doc.text(`Completed: ${new Date(reportData.endTime).toLocaleString()}`);
      doc.text(`Duration: ${Math.round(reportData.durationMs / 60000 * 10) / 10} minutes`);
      doc.text(`SonarQube Cloud Quality Gate: ${reportData.sonarStatus.qualityGateStatus} (Issues: ${reportData.sonarStatus.openIssues})`);
      doc.moveDown(1.5);

      // Mutation Score Summary
      doc.fontSize(14).fillColor('#1e1b4b').text('Mutation Score Summary');
      doc.fontSize(10).fillColor('#1f2937');
      doc.text(`- Initial Mutation Score: ${reportData.mutationScores.initial}%`);
      doc.text(`- Final Mutation Score: ${reportData.mutationScores.final}%`);
      doc.text(`- Improvement: +${reportData.mutationScores.improvement}%`);
      doc.text(`- New Tests Added: ${reportData.newTestsAdded}`);
      doc.moveDown(1.5);

      // Status Breakdown
      doc.fontSize(14).fillColor('#1e1b4b').text('Mutant Status Breakdown');
      doc.fontSize(10).fillColor('#1f2937');
      for (const [st, count] of Object.entries(reportData.stats)) {
        if (st === 'total') continue;
        const pct = reportData.stats.total > 0 ? Math.round((count / reportData.stats.total) * 1000) / 10 : 0;
        doc.text(`- ${st.toUpperCase()}: ${count} (${pct}%)`);
      }
      doc.moveDown(1.5);

      if (reportData.slayedMutants.length > 0) {
        doc.fontSize(14).fillColor('#1e1b4b').text(`Slayed Mutants (${reportData.slayedMutants.length})`);
        doc.fontSize(9);
        for (const m of reportData.slayedMutants) {
          doc.fillColor('#3b82f6').text(`• Mutant ${shortMutantId(m.id)} (${m.kind}) in ${m.file}:${m.line}`);
          doc.fillColor('#1f2937').text(`  Mutation: ${m.original} -> ${m.mutated}`);
          doc.moveDown(0.5);
        }
      }

      doc.end();
      stream.on('finish', () => resolvePromise(pdfPath));
      stream.on('error', (err: Error) => rejectPromise(err));
    } catch (err) {
      rejectPromise(err);
    }
  });
}

/**
 * Writes both markdown and HTML reports to disk, and exports PDF to Downloads.
 */
export async function reportMain(data: ReportData, outputDir: string = 'reports'): Promise<{ markdown: string; html: string; pdf: string }> {
  const fullOutputDir = resolve(outputDir);
  if (!existsSync(fullOutputDir)) {
    mkdirSync(fullOutputDir, { recursive: true });
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const baseName = `morning-report-${data.runId}-${timestamp}`;

  const markdown = generateMarkdownReport(data);
  const html = generateHtmlReport(data);

  const mdPath = resolve(fullOutputDir, `${baseName}.md`);
  const htmlPath = resolve(fullOutputDir, `${baseName}.html`);

  writeFileSync(mdPath, markdown, 'utf-8');
  writeFileSync(htmlPath, html, 'utf-8');

  const pdfPath = await exportReportPdf(htmlPath, data);

  return { markdown: mdPath, html: htmlPath, pdf: pdfPath };
}

export { reportMain as writeReports };

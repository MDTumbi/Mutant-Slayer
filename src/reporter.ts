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
    skippedMutants: options.skippedMutants.map(m => ({
      id: m.id,
      file: formatReportPath(m.file),
      kind: m.kind,
      reason: m.testResult?.error || 'No verification',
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
      md += `### Mutant \`${m.id}\` (${m.kind})\n`;
      md += `- **File:** \`${m.file}:${m.line}\`\n`;
      md += `- **Mutation:** \`${m.original}\` → \`${m.mutated}\`\n`;
      md += `- **Test Added:**\n\`\`ts\n${m.testAdded}\n\`\`\`\n\n`;
    }
  }

  if (data.skippedMutants.length > 0) {
    md += `## 🧟 Remaining Surviving Mutants (${data.skippedMutants.length})\n\n`;
    md += `| Mutant | File | Kind | Details |\n`;
    md += `|--------|------|------|--------|\n`;
    for (const m of data.skippedMutants) {
      md += `| \`${m.id}\` | \`${m.file}\` | \`${m.kind}\` | ${m.reason} |\n`;
    }
    md += `\n`;
  }

  md += `---
*Generated by Mutant Slayer — Night Shift Hackathon (WeMakeDevs × Sonar × Future AGI)*\n`;

  return md;
}

/**
 * Generates HTML morning report.
 */
export function generateHtmlReport(data: ReportData): string {
  const durationMinutes = Math.round(data.durationMs / 60000 * 10) / 10;
  const startLocal = new Date(data.startTime).toLocaleString();
  const endLocal = new Date(data.endTime).toLocaleString();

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
    @page { size: A4; margin: 14mm; }
    :root {
      --primary: #2563eb;
      --success: #22c55e;
      --danger: #ef4444;
      --warning: #eab308;
      --background: #f3f4f6;
      --card-bg: #ffffff;
      --text: #1f2937;
      --text-muted: #6b7280;
      --border: #e5e7eb;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; }
    body { background: var(--background); color: var(--text); line-height: 1.5; padding: 2rem; font-size: 11px; }
    .container { max-width: 960px; margin: 0 auto; background: var(--card-bg); border-radius: 16px; box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.1); overflow: hidden; }
    .header { background: linear-gradient(135deg, #1e1b4b 0%, #312e81 100%); color: #ffffff; padding: 2rem; text-align: center; break-inside: avoid; }
    .header h1 { font-size: 2rem; font-weight: 800; margin-bottom: 0.5rem; display: flex; align-items: center; justify-content: center; gap: 0.75rem; }
    .header p { color: #94a3b8; font-size: 0.95rem; }
    .meta-bar {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
      gap: 1rem;
      padding: 1.25rem 2rem;
      background: #fafafa;
      border-bottom: 1px solid #e5e7eb;
      break-inside: avoid;
    }
    .meta-item { text-align: center; word-break: break-word; }
    .meta-label { font-size: 0.7rem; text-transform: uppercase; letter-spacing: 0.05em; color: #6b7280; }
    .meta-value { font-size: 1rem; font-weight: 600; color: #1f2937; word-break: break-all; }
    .content { padding: 2rem; }
    .section { margin-bottom: 2rem; }
    .section h2 {
      font-size: 1.35rem;
      color: #1f2937;
      margin-bottom: 1rem;
      padding-bottom: 0.5rem;
      border-bottom: 2px solid #e5e7eb;
      break-inside: avoid;
    }
    .score-cards {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      align-items: stretch;
      gap: 1rem;
      break-inside: avoid;
    }
    .score-card {
      background: linear-gradient(135deg, #f3f4f6 0%, #e5e7eb 100%);
      border-radius: 12px;
      padding: 1rem;
      text-align: center;
      border: 1px solid #d1d5db;
      break-inside: avoid;
      display: flex;
      flex-direction: column;
      justify-content: center;
    }
    .score-card.initial { border-left: 4px solid #ef4444; }
    .score-card.final { border-left: 4px solid #22c55e; }
    .score-card.improvement { border-left: 4px solid #8b5cf6; }
    .score-card.tests { border-left: 4px solid #3b82f6; }
    .score-value { font-size: 1.75rem; font-weight: 700; color: #1f2937; }
    .score-label { font-size: 0.7rem; color: #6b7280; text-transform: uppercase; letter-spacing: 0.05em; white-space: nowrap; }
    table { width: 100%; border-collapse: collapse; margin-top: 1rem; table-layout: fixed; }
    tr { break-inside: avoid; }
    th, td { padding: 0.6rem 0.75rem; text-align: left; border-bottom: 1px solid #e5e7eb; word-break: break-word; font-size: 11px; }
    th { background: #f9fafb; font-weight: 600; color: #374151; }
    tr:hover td { background: #f9fafb; }
    .col-id { width: 28%; }
    .col-file { width: 32%; }
    .col-kind { width: 18%; }
    .col-details { width: 22%; }
    .status-badge {
      display: inline-flex;
      align-items: center;
      gap: 0.375rem;
      padding: 0.2rem 0.5rem;
      border-radius: 9999px;
      font-size: 0.7rem;
      font-weight: 600;
      text-transform: uppercase;
    }
    .mutant-card {
      background: #fafafa;
      border: 1px solid #e5e7eb;
      border-radius: 8px;
      padding: 1rem;
      margin-bottom: 1rem;
      break-inside: avoid;
    }
    .mutant-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 0.5rem;
    }
    .mutant-id { font-family: monospace; font-size: 0.8rem; color: #6b7280; word-break: break-all; }
    .code-block {
      background: #1f2937;
      color: #e5e7eb;
      padding: 0.75rem;
      border-radius: 6px;
      overflow-x: auto;
      font-family: 'Monaco', 'Menlo', monospace;
      font-size: 10px;
      margin-top: 0.35rem;
      white-space: pre-wrap;
      word-break: break-all;
    }
    .footer { text-align: center; padding: 1.25rem; background: #fafafa; border-top: 1px solid #e5e7eb; color: #6b7280; font-size: 0.8rem; break-inside: avoid; }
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
        <div class="meta-value" style="font-size: 0.8rem; font-family: monospace;">${data.runId}</div>
      </div>
      <div class="meta-item">
        <div class="meta-label">Target Directory</div>
        <div class="meta-value" style="font-size: 0.8rem; font-family: monospace;">${data.targetDir}</div>
      </div>
      <div class="meta-item">
        <div class="meta-label">Duration</div>
        <div class="meta-value">${durationMinutes} mins</div>
      </div>
      <div class="meta-item">
        <div class="meta-label">SonarQube Gate</div>
        <div class="meta-value" style="color: ${data.sonarStatus.qualityGateStatus === 'OK' ? '#22c55e' : '#eab308'};">${data.sonarStatus.qualityGateStatus}</div>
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
            <tr style="font-weight: 600; background: #f9fafb;">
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
        <p style="margin-bottom: 1rem; color: var(--text-muted);">These mutants survived initially but were successfully killed by newly generated tests:</p>`;

    for (const m of data.slayedMutants) {
      html += `
        <div class="mutant-card">
          <div class="mutant-header">
            <span class="status-badge" style="background: ${statusColors.slayed}20; color: ${statusColors.slayed};">
              ${statusEmojis.slayed} Slayed
            </span>
            <span class="mutant-id">${m.id}</span>
          </div>
          <div style="margin-bottom: 0.35rem; word-break: break-all;"><strong>File:</strong> <code>${m.file}:${m.line}</code></div>
          <div style="margin-bottom: 0.35rem;"><strong>Kind:</strong> <code>${m.kind}</code></div>
          <div style="margin-bottom: 0.75rem; word-break: break-all;"><strong>Mutation:</strong> <code>${m.original}</code> → <code>${m.mutated}</code></div>
          <div><strong>Test Added:</strong></div>
          <pre class="code-block">${escapeHtml(m.testAdded)}</pre>
        </div>`;
    }

    html += `</section>`;
  }

  if (data.skippedMutants.length > 0) {
    html += `
      <section class="section">
        <h2>🧟 Remaining Surviving Mutants (${data.skippedMutants.length})</h2>
        <p style="margin-bottom: 1rem; color: var(--text-muted);">These surviving mutants could not be automatically slayed during this run:</p>
        <table>
          <thead>
            <tr><th class="col-id">Mutant ID</th><th class="col-file">File:Line</th><th class="col-kind">Kind</th><th class="col-details">Details</th></tr>
          </thead>
          <tbody>`;

    for (const m of data.skippedMutants) {
      html += `
            <tr>
              <td><code>${m.id}</code></td>
              <td><code>${m.file}</code></td>
              <td><code>${m.kind}</code></td>
              <td style="word-break: break-all;">${escapeHtml(m.reason)}</td>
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
          doc.fillColor('#3b82f6').text(`• Mutant ${m.id} (${m.kind}) in ${m.file}:${m.line}`);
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
export async function writeReports(data: ReportData, outputDir: string = 'reports'): Promise<{ markdown: string; html: string; pdf: string }> {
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

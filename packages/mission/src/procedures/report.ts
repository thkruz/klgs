import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from '@klgs/host/fs';
import { join } from '@klgs/host/path';
import { reportsSecurity } from './define';
import type { Report, ReportSummary } from './types';

const hms = (ms: number | null) => (ms === null ? '-' : new Date(ms).toISOString().slice(11, 19) + 'Z');
const secs = (ms: number | null) => (ms === null ? '-' : `${(ms / 1000).toFixed(1)} s`);
const cell = (s: string | null | undefined) => (s ?? '').replace(/\|/g, '/').replace(/\r?\n/g, ' ');

export function reportMarkdown(r: Report): string {
  const lines: string[] = [];
  lines.push(`# Procedure report: ${r.title}`, '');
  lines.push(`- Run: ${r.runId}`);
  lines.push(`- Procedure: ${r.procedureId} (${r.purpose})`);
  lines.push(`- Target: ${r.target}`);
  lines.push(`- Run by: ${r.startedBy.role} at the ${r.startedBy.position} position`);
  lines.push(`- Started: ${r.startedIso}`);
  lines.push(`- Ended: ${r.endedIso} (${secs(r.durationMs)})`);
  lines.push(`- Outcome: ${r.outcome.toUpperCase()}${r.singleStep ? ' (single-step run)' : ''}`);
  const c = (x: string) => r.steps.filter((s) => s.result === x).length;
  lines.push(`- Steps: ${c('passed')} passed, ${c('failed')} failed, ${c('skipped')} skipped, ${c('pending')} not reached, of ${r.steps.length}`, '');
  lines.push('| # | Step | Result | Time | Value seen | Commands | Notes |', '|---|------|--------|------|------------|----------|-------|');
  for (const s of r.steps) {
    const cmds = s.commands.map((x) => `#${x.commandId} ${x.text} (${x.finalStage})`).join('; ');
    const notes = [s.condition ? `condition ${s.condition}` : '', s.detail ?? '', s.attempts > 1 ? `${s.attempts} attempts` : ''].filter(Boolean).join('; ');
    lines.push(`| ${s.n} | ${cell(s.label)} | ${s.result === 'pending' ? 'not reached' : s.result} | ${s.startedAtMs ? hms(s.startedAtMs) : '-'} (${secs(s.durationMs)}) | ${cell(s.seen) || '-'} | ${cell(cmds) || '-'} | ${cell(notes) || '-'} |`);
  }
  lines.push('');
  return lines.join('\n');
}

/** Writes <dir>/<runId>.json and <dir>/<runId>.md. Returns the run id. */
export function writeReport(dir: string, r: Report): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${r.runId}.json`), JSON.stringify(r, null, 1));
  writeFileSync(join(dir, `${r.runId}.md`), reportMarkdown(r));
  return r.runId;
}

/** Path of a stored report file, or null when the id or type is not valid or the file is missing. */
export function reportPath(dir: string, runId: string, ext: string): string | null {
  if (!/^[a-z0-9-]+$/.test(runId) || (ext !== 'json' && ext !== 'md')) return null;
  const f = join(dir, `${runId}.${ext}`);
  return existsSync(f) ? f : null;
}

export function summaryOf(report: Report): ReportSummary {
  const c = (x: string) => report.steps.filter((s) => s.result === x).length;
  return { runId: report.runId, procedureId: report.procedureId, title: report.title, outcome: report.outcome, startedBy: `${report.startedBy.role} at ${report.startedBy.position}`,
    endedAtMs: report.endedAtMs, passed: c('passed'), failed: c('failed'), skipped: c('skipped'), total: report.steps.length };
}

/** Whether a stored report has values of the link security. True as well when nobody can tell. */
export function storedReportHasSecurity(dir: string, runId: string): boolean {
  try { return reportsSecurity(JSON.parse(readFileSync(join(dir, `${runId}.json`), 'utf8')) as Report); } catch { return true; }
}

/** Summaries of the reports stored in [dir] (a session's procedures folder), newest first; unreadable files are skipped. [security]: also those with values of the link security. */
export function listReportSummaries(dir: string, security: boolean): ReportSummary[] {
  let names: string[] = [];
  try { names = readdirSync(dir).filter((n) => /^[a-z0-9-]+\.json$/.test(n)); } catch { return []; }
  const out: ReportSummary[] = [];
  for (const n of names) {
    try {
      const rep = JSON.parse(readFileSync(join(dir, n), 'utf8')) as Report;
      if (rep && typeof rep.runId === 'string' && Array.isArray(rep.steps) && (security || !reportsSecurity(rep))) out.push(summaryOf(rep));
    } catch { /* torn or foreign file */ }
  }
  return out.sort((a, b) => b.endedAtMs - a.endedAtMs);
}

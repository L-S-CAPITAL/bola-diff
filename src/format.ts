import type { OutputFormat, RunReport, Verdict } from './types.js';

function useColor(): boolean {
  if (process.env['NO_COLOR'] !== undefined) return false;
  if (process.env['FORCE_COLOR'] === '1') return true;
  return Boolean(process.stdout.isTTY);
}

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
};

function paint(text: string, code: string, enabled: boolean): string {
  return enabled ? `${code}${text}${ANSI.reset}` : text;
}

function verdictColor(verdict: Verdict): string {
  switch (verdict) {
    case 'BYPASS':
      return `${ANSI.bold}${ANSI.red}`;
    case 'REVIEW':
      return `${ANSI.bold}${ANSI.yellow}`;
    case 'SCOPED':
      return ANSI.cyan;
    case 'BLOCKED':
      return ANSI.green;
    case 'PUBLIC':
      return ANSI.gray;
    case 'SKIP':
      return ANSI.dim;
  }
}

function fmtStatus(s: number | null): string {
  return s === null ? '—' : String(s);
}

function fmtPct(v: number | null): string {
  return v === null ? '—' : `${Math.round(v * 100)}%`;
}

function shortPath(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return `${u.pathname}${u.search}`;
  } catch {
    return rawUrl;
  }
}

function pad(text: string, width: number): string {
  if (text.length >= width) return text;
  return `${text}${' '.repeat(width - text.length)}`;
}

function formatTerminal(report: RunReport): string {
  const color = useColor();
  const lines: string[] = [];

  const title = report.demo ? `bola-diff v${report.version} (offline demo)` : `bola-diff v${report.version}`;
  lines.push(paint(title, `${ANSI.bold}${ANSI.cyan}`, color));
  lines.push(
    paint(
      `Summary: ${report.summary.total} tested | ${report.summary.bypass} bypass | ${report.summary.review} review | ${report.summary.scoped} scoped | ${report.summary.blocked} blocked | ${report.summary.public} public | ${report.summary.skip} skip`,
      ANSI.dim,
      color,
    ),
  );
  lines.push('');

  const headers = ['VERDICT', 'METHOD', 'ENDPOINT', 'A', 'B', 'UNAUTH', 'OVERLAP', 'LEAKED FIELDS'];
  const rows = report.results.map((r) => [
    r.verdict,
    r.method,
    shortPath(r.url),
    fmtStatus(r.statusA),
    fmtStatus(r.statusB),
    fmtStatus(r.statusUnauth),
    fmtPct(r.valueOverlap),
    r.leakedFields.length > 0 ? r.leakedFields.join(', ') : '—',
  ]);

  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((row) => (row[i] ?? '').length)));

  lines.push(paint(headers.map((h, i) => pad(h, widths[i] ?? h.length)).join('  '), ANSI.bold, color));
  lines.push(paint(widths.map((w) => '─'.repeat(w)).join('  '), ANSI.dim, color));

  for (let rIdx = 0; rIdx < rows.length; rIdx++) {
    const row = rows[rIdx]!;
    const verdict = report.results[rIdx]!.verdict;
    const cells = row.map((cell, cIdx) => {
      const padded = pad(cell, widths[cIdx] ?? cell.length);
      return cIdx === 0 ? paint(padded, verdictColor(verdict), color) : padded;
    });
    lines.push(cells.join('  '));
  }

  const actionable = report.results.filter((r) => r.verdict === 'BYPASS' || r.verdict === 'REVIEW');
  if (actionable.length > 0) {
    lines.push('');
    lines.push(paint('Findings & Reproducers', ANSI.bold, color));
    for (const item of actionable) {
      lines.push(
        `  ${paint(`[${item.verdict}]`, verdictColor(item.verdict), color)} ${item.method} ${shortPath(item.url)} — ${item.reason}`,
      );
      if (item.reproCurl) {
        lines.push(`    ${paint(item.reproCurl, ANSI.dim, color)}`);
      }
    }
  }

  return lines.join('\n');
}

function escapeMd(text: string): string {
  return text.replace(/\|/g, '\\|');
}

function formatMarkdown(report: RunReport): string {
  const lines: string[] = [];
  lines.push(`## bola-diff Report${report.demo ? ' (demo)' : ''}`);
  lines.push('');
  lines.push(
    `**Summary:** ${report.summary.total} tested · **${report.summary.bypass} bypass** · ${report.summary.review} review · ${report.summary.scoped} scoped · ${report.summary.blocked} blocked · ${report.summary.public} public · ${report.summary.skip} skip`,
  );
  lines.push('');
  lines.push('| Verdict | Method | Endpoint | User A | User B | Unauth | Overlap | Leaked Fields |');
  lines.push('| :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |');
  for (const r of report.results) {
    const leaked = r.leakedFields.length > 0 ? r.leakedFields.map((f) => `\`${escapeMd(f)}\``).join(', ') : '—';
    lines.push(
      `| **${r.verdict}** | \`${r.method}\` | \`${escapeMd(shortPath(r.url))}\` | ${fmtStatus(r.statusA)} | ${fmtStatus(r.statusB)} | ${fmtStatus(r.statusUnauth)} | ${fmtPct(r.valueOverlap)} | ${leaked} |`,
    );
  }
  const actionable = report.results.filter((r) => r.verdict === 'BYPASS' || r.verdict === 'REVIEW');
  if (actionable.length > 0) {
    lines.push('');
    lines.push('### Findings');
    for (const item of actionable) {
      lines.push(`- **${item.verdict}** \`${item.method} ${shortPath(item.url)}\`: ${item.reason}`);
      if (item.reproCurl) {
        lines.push(`  \`\`\`bash\n  ${item.reproCurl}\n  \`\`\``);
      }
    }
  }
  return lines.join('\n');
}

export function formatReport(report: RunReport, format: OutputFormat): string {
  switch (format) {
    case 'json':
      return JSON.stringify(report, null, 2);
    case 'markdown':
      return formatMarkdown(report);
    case 'terminal':
      return formatTerminal(report);
  }
}

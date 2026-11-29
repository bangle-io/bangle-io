import { appendFileSync } from 'node:fs';
import type { ReporterDescription } from '@playwright/test';
import type {
  FullConfig,
  FullResult,
  Reporter,
  Suite,
} from '@playwright/test/reporter';

export function playwrightReporters(
  suite: 'e2e' | 'component',
): ReporterDescription[] {
  const reporters: ReporterDescription[] = [
    ['html', { outputFolder: `./playwright-report/${suite}` }],
  ];
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (summaryFile) {
    reporters.push([
      './scripts/playwright-reporters.ts',
      { suite, summaryFile },
    ]);
  }
  return reporters;
}

export default class JobSummaryReporter implements Reporter {
  private suite?: Suite;

  constructor(
    private readonly options: { suite: string; summaryFile: string },
  ) {}

  printsToStdio() {
    return false;
  }

  onBegin(_config: FullConfig, suite: Suite) {
    this.suite = suite;
  }

  onEnd(result: FullResult) {
    const counts = { expected: 0, unexpected: 0, flaky: 0, skipped: 0 };
    const details: string[] = [];
    for (const test of this.suite?.allTests() ?? []) {
      const outcome = test.outcome();
      counts[outcome]++;
      if (outcome === 'flaky' || outcome === 'unexpected') {
        const name = test.titlePath().filter(Boolean).join(' › ');
        const retries = test.results.at(-1)?.retry ?? 0;
        details.push(`${outcome} (retries: ${retries})  ${name}`);
      }
    }

    const lines = [
      `### Playwright ${this.options.suite} · ${result.status}`,
      '',
      `${counts.expected} expected · ${counts.unexpected} unexpected · ${counts.flaky} flaky · ${counts.skipped} skipped`,
    ];
    if (details.length) {
      const text = details
        .join('\n')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;');
      lines.push('', `<pre>${text}</pre>`);
    }
    appendFileSync(this.options.summaryFile, `${lines.join('\n')}\n\n`);
  }
}

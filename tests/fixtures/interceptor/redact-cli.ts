// Native-process regression harness: real engine and CLI host rendering.
import { readFileSync } from 'node:fs';
import { parseOpenClawHookRequest } from '../../../src/interceptor/adapters/openclaw.js';
import { emitVerdict } from '../../../src/interceptor/cli/hook.js';
import { ManagedRuleEngine } from '../../../src/interceptor/managed/engine.js';
import { ManagedRegexRunner } from '../../../src/interceptor/managed/regex-runner.js';
import type { EvaluateHookResponse } from '../../../src/interceptor/types.js';

async function main(): Promise<void> {
  const request = parseOpenClawHookRequest(JSON.parse(readFileSync(0, 'utf8')));
  if (!request) throw new Error('invalid fixture request');
  const regex = new ManagedRegexRunner(2000);
  try {
    let verdict: EvaluateHookResponse;
    if ((request.toolResponse as { details?: { oversizedVerdict?: boolean } })?.details?.oversizedVerdict) {
      // Exercise the CLI's defense for an oversized verdict from any evaluator.
      verdict = { action: 'redact', evaluatedRules: [],
        sanitizedToolResponse: { content: [{ type: 'text', text: '\u0000'.repeat(1500000) }] } };
    } else {
      const expand = (request.toolResponse as { details?: { expand?: boolean } })?.details?.expand;
      const engine = new ManagedRuleEngine({ config: { rules: [{ id: 'secret', version: '1', kind: 'pattern',
        match: 'substring', keywords: ['secret'], action: 'redact', replacement: expand ? 'R'.repeat(2000) : '[REDACTED]',
        agents: ['openclaw'], events: ['PostToolUse'] }] },
        rules: [], runners: {}, regex, regexTimeoutMs: 2000, budgetMs: 3500 });
      verdict = await engine.evaluate(request);
    }
    emitVerdict(request, verdict.action, verdict.reason, text => process.stdout.write(text), verdict.message, verdict);
  } finally { regex.stop(); }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });

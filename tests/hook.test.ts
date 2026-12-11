import { describe, expect, it } from 'vitest';
import {
  compactSession,
  costCheck,
  decisionLog,
  decisionLogLines,
  handoffSeed,
  replyForOrigin,
  handoffThreshold,
  parseCostArgs,
  recordKeepRatio,
  renderCostCheck,
  renderHandoff,
  resolveHookConfig,
  summarize,
  toSessionMessages,
  type CostState,
} from '../hooks/fast-jev.ts';
import {
  applyDecisions,
  collectToolCalls,
  COST_DEFAULTS,
  decideCall,
  type CompactResult,
  type Message,
} from '../src/index.js';

type SessionMessage = Message & { handle?: string };

function message(role: Message['role'], text: string, extra: Partial<SessionMessage> = {}): SessionMessage {
  return { role, text, toolUses: [], ...extra };
}

function call(id: string, tool: string, input: Record<string, unknown>, text: string): SessionMessage {
  return message('assistant', '', {
    toolUses: [{ tool_use_id: id, tool, input, text }],
    handle: `h-${id}`,
  });
}

function result(id: string, text: string, isError = false): SessionMessage {
  return message('user', '', { toolResults: [{ tool_use_id: id, text, isError }], handle: `r-${id}` });
}

const fileA = 'export const a = 1;\n'.repeat(50);

function transcript(): SessionMessage[] {
  return [
    message('user', 'Fix the failing test.', { handle: 'h-0' }),
    call('tool-1', 'Read', { file_path: 'src/a.ts' }, fileA),
    result('tool-1', fileA),
    call('tool-2', 'Bash', { command: 'npm test' }, 'FAIL'),
    result('tool-2', 'FAIL b.test.ts: expected 2 to be 3', true),
    message('assistant', 'Fixing now.', { handle: 'h-5' }),
    message('user', 'go ahead', { handle: 'h-6' }),
  ];
}

function jevFetch(answer: (name: string) => number, bodies: string[] = []) {
  return async (_url: string, init?: { body?: string }) => {
    bodies.push(init?.body ?? '');
    const { questions } = JSON.parse(init?.body ?? '{}') as { questions: Record<string, unknown> };
    const answers = Object.fromEntries(
      Object.keys(questions).map((key) => [key, { type: 'noul', noul: answer(key) }]),
    );
    return { status: 200, ok: true, text: JSON.stringify({ answers }) };
  };
}

describe('hook config', () => {
  it('reads userConfig values and falls back to defaults', () => {
    expect(resolveHookConfig({})).toEqual({
      ...COST_DEFAULTS,
      trigger: 'percent',
      compactAtPercent: 60,
      minReductionRatio: 0.25,
      model: 'jev-latest',
      apiKeyEnv: 'TYPESAFE_API_KEY',
      autoAction: 'compact',
      handoffReply: 'wait',
    });
    expect(
      resolveHookConfig({ apiKey: 'k', keepThreshold: 0.3, maxStateTokens: 1000, model: 'jev-x', goal: 'g', compactAtPercent: 'no' }),
    ).toEqual({
      ...COST_DEFAULTS,
      trigger: 'percent',
      apiKey: 'k',
      keepThreshold: 0.3,
      maxStateTokens: 1000,
      model: 'jev-x',
      goal: 'g',
      compactAtPercent: 60,
      minReductionRatio: 0.25,
      apiKeyEnv: 'TYPESAFE_API_KEY',
      autoAction: 'compact',
      handoffReply: 'wait',
    });
    expect(
      resolveHookConfig({ baseUrl: 'https://openrouter.ai/api/v1/systemone', apiKeyEnv: 'OPENROUTER_API_KEY' }),
    ).toMatchObject({ baseUrl: 'https://openrouter.ai/api/v1/systemone', apiKeyEnv: 'OPENROUTER_API_KEY' });
    expect(resolveHookConfig({ autoAction: 'handoff' }).autoAction).toBe('handoff');
    expect(resolveHookConfig({ autoAction: 'summary' }).autoAction).toBe('compact');
    expect(resolveHookConfig({}).handoffReply).toBe('wait');
    expect(resolveHookConfig({ handoffReply: 'continue' }).handoffReply).toBe('continue');
    expect(resolveHookConfig({ handoffReply: 'stop' }).handoffReply).toBe('wait');
    expect(resolveHookConfig({ trigger: 'cost', expectedTurns: 4, jevCostUsd: 'x' })).toMatchObject({
      trigger: 'cost',
      expectedTurns: 4,
      jevCostUsd: COST_DEFAULTS.jevCostUsd,
    });
    expect(resolveHookConfig({ trigger: 'always' }).trigger).toBe('percent');
  });
});

describe('cost check', () => {
  const config = resolveHookConfig({});
  const now = 1_000_000;

  it('parses the /jev-cost arguments and ignores bad ones', () => {
    expect(parseCostArgs('')).toEqual({ measure: false });
    expect(parseCostArgs('turns=8 keep=0.3 measure')).toEqual({ turns: 8, keepRatio: 0.3, measure: true });
    expect(parseCostArgs('turns=0 keep=2 turns=x keep=')).toEqual({ measure: false });
  });

  it('returns nothing before the session has a token count', () => {
    expect(costCheck(config, {}, {}, now)).toBeUndefined();
    expect(costCheck(config, {}, { tokens: 0 }, now)).toBeUndefined();
  });

  it('uses the assumed keep ratio, then the measured one, then the given one', () => {
    const context = { tokens: 100_000 };
    expect(costCheck(config, {}, context, now)).toMatchObject({ keepRatioSource: 'assumed' });
    expect(costCheck(config, { keepRatio: 0.3 }, context, now)).toMatchObject({
      keepRatioSource: 'measured',
      input: { keepRatio: 0.3 },
    });
    expect(costCheck(config, { keepRatio: 0.3 }, context, now, { keepRatio: 0.1, turns: 3 })).toMatchObject({
      keepRatioSource: 'given',
      input: { keepRatio: 0.1, expectedTurns: 3 },
    });
  });

  it('treats the cache as expired after the TTL, unless the caller says the turn just ended', () => {
    const context = { tokens: 100_000 };
    const idle = { lastTurnAt: now - 6 * 60_000 };
    expect(costCheck(config, idle, context, now)).toMatchObject({ input: { cacheCold: true } });
    expect(costCheck(config, { lastTurnAt: now - 60_000 }, context, now)).toMatchObject({
      input: { cacheCold: false },
    });
    expect(costCheck(config, idle, context, now, { cacheCold: false })).toMatchObject({
      input: { cacheCold: false },
    });
  });

  it('gives a verdict that follows the size of the context', () => {
    expect(costCheck(config, {}, { tokens: 120_000 }, now)?.estimate.verdict).toBe('compact');
    expect(costCheck(config, {}, { tokens: 20_000 }, now)?.estimate.verdict).toBe('keep');
  });

  it('prints a report with the verdict', () => {
    const check = costCheck(config, {}, { tokens: 120_000 }, now)!;
    const text = renderCostCheck(check, { window: 200_000, percent: 60 });
    expect(text).toContain('120,000 tokens (60% of 200,000)');
    expect(text).toContain('Verdict: COMPACT.');
  });

  it('records the keep ratio of a prune', () => {
    const state: CostState = {};
    recordKeepRatio(state, {
      messages: [],
      decisions: [],
      stats: { charsBefore: 1000, charsAfter: 250 } as CompactResult['stats'],
    });
    expect(state.keepRatio).toBe(0.25);
  });
});

describe('session message mapping', () => {
  it('returns the engine objects for untouched messages and handle-less copies for rebuilt ones', () => {
    const messages = transcript();
    const calls = collectToolCalls(messages, 0);
    const decisions = [
      decideCall(calls[0]!, { keepCall: 0.9, keepResult: 0.1 }, { keepThreshold: 0.5 }),
      decideCall(calls[1]!, { keepCall: 0.9, keepResult: 0.9 }, { keepThreshold: 0.5 }),
    ];
    messages[1]!.toolUses[0]!.text = 'x'.repeat(2000);
    messages[2]!.toolResults![0]!.text = 'x'.repeat(2000);
    const out = toSessionMessages(messages, applyDecisions(messages, decisions, calls, 300));
    expect(out).toHaveLength(messages.length);
    expect(out[0]).toBe(messages[0]);
    expect(out[1]?.handle).toBeUndefined();
    expect(out[1]?.toolUses[0]?.text).toMatch(
      new RegExp(`^${'x'.repeat(300)}\\n\\[fast-jev-compaction truncated 1700 chars`),
    );
    expect(out[2]?.handle).toBeUndefined();
    expect(out[2]?.toolResults?.[0]?.text).toMatch(
      new RegExp(`^${'x'.repeat(300)}\\n\\[fast-jev-compaction truncated 1700 chars`),
    );
    expect(out[2]?.toolResults?.[0]).toMatchObject({ tool_use_id: 'tool-1', isError: false });
    expect(out[3]).toBe(messages[3]);
    expect(out[4]).toBe(messages[4]);
  });

  it('preserves short dropped-result messages and their handles', () => {
    const messages = transcript();
    messages[1]!.toolUses[0]!.text = 'y'.repeat(100);
    messages[2]!.toolResults![0]!.text = 'y'.repeat(100);
    const calls = collectToolCalls(messages, 0);
    const decisions = [
      decideCall(calls[0]!, { keepCall: 0.9, keepResult: 0.1 }, { keepThreshold: 0.5 }),
      decideCall(calls[1]!, { keepCall: 0.9, keepResult: 0.9 }, { keepThreshold: 0.5 }),
    ];
    const out = toSessionMessages(messages, applyDecisions(messages, decisions, calls, 300));
    expect(out[1]).toBe(messages[1]);
    expect(out[2]).toBe(messages[2]);
  });
});

describe('compactSession', () => {
  it('runs the library over the engine fetch and reports the outcome', async () => {
    const bodies: string[] = [];
    const config = { ...resolveHookConfig({ preserveRecentMessages: 1 }), apiKey: 'k', model: 'jev-x' };
    const { result: output, messages } = await compactSession(
      transcript(),
      config,
      jevFetch((name) => (name === 'call_t2' || name === 'result_t2' ? 0.9 : 0.1), bodies),
    );
    expect(bodies).toHaveLength(1);
    expect(JSON.parse(bodies[0]!).model).toBe('jev-x');
    expect(output.decisions.map((d) => d.action)).toEqual(['drop_call', 'keep']);
    expect(messages.map((m) => m.handle)).toEqual(['h-0', 'h-tool-2', 'r-tool-2', 'h-5', 'h-6']);
    expect(summarize(output)).toMatch(/^\d+% reduction; 1 kept, 1 call_dropped; state ~\d+ tokens \(full\) in 1 request\(s\)$/);
    expect(decisionLog(output)).toBe('t1:Read:drop_call/call=0.10/result=0.10 t2:Bash:keep/call=0.90/result=0.90');
    expect(decisionLogLines(output)).toEqual([`decisions: ${decisionLog(output)}`]);
  });

  it('sends the requests to the configured baseUrl', async () => {
    const urls: string[] = [];
    const answer = jevFetch(() => 0.9);
    const config = {
      ...resolveHookConfig({ preserveRecentMessages: 1, baseUrl: 'https://openrouter.ai/api/v1/systemone' }),
      apiKey: 'k',
    };
    await compactSession(transcript(), config, async (url, init) => {
      urls.push(url);
      return answer(url, init);
    });
    expect(urls).toEqual(['https://openrouter.ai/api/v1/systemone']);
  });

  it('splits a long decision log into ui.log lines under the host limit', async () => {
    const config = { ...resolveHookConfig({ preserveRecentMessages: 1 }), apiKey: 'k' };
    const { result: output } = await compactSession(transcript(), config, jevFetch(() => 0.1));
    const lines = decisionLogLines(output, 60);
    expect(lines).toEqual([
      'decisions (1/2): t1:Read:drop_call/call=0.10/result=0.10',
      'decisions (2/2): t2:Bash:drop_call/call=0.10/result=0.10',
    ]);
    expect(lines.every((line) => line.length <= 60)).toBe(true);
    expect(decisionLogLines({ ...output, decisions: [] })).toEqual(['decisions: (none)']);
  });

  it('throws on a missing key and on failed requests so the hook falls back', async () => {
    const config = resolveHookConfig({ preserveRecentMessages: 1 });
    await expect(compactSession(transcript(), config, jevFetch(() => 0))).rejects.toThrow(/TYPESAFE_API_KEY/);
    await expect(
      compactSession(transcript(), { ...config, apiKeyEnv: 'OPENROUTER_API_KEY' }, jevFetch(() => 0)),
    ).rejects.toThrow(/OPENROUTER_API_KEY/);
    await expect(
      compactSession(transcript(), { ...config, apiKey: 'k' }, async () => ({ status: 500, ok: false, text: 'x' })),
    ).rejects.toThrow(/500/);
  });
});

describe('handoff', () => {
  it('reads a keep threshold between 0 and 1 from the command arguments', () => {
    expect(handoffThreshold('0.3')).toBe(0.3);
    expect(handoffThreshold(' 1 ')).toBe(1);
    expect(handoffThreshold('')).toBeUndefined();
    expect(handoffThreshold('1.5')).toBeUndefined();
    expect(handoffThreshold('abc')).toBeUndefined();
  });

  it('renders texts and kept results verbatim, results from the user message or the call', () => {
    const markdown = renderHandoff(
      [
        message('user', 'Fix it.'),
        message('assistant', 'Reading.', {
          toolUses: [
            { tool_use_id: 'a', tool: 'Read', input: { file_path: 'a.md' } },
            { tool_use_id: 'b', tool: 'Bash', input: { command: 'npm test' }, text: 'FAIL', isError: true },
          ],
        }),
        message('user', '', { toolResults: [{ tool_use_id: 'a', text: 'x ``` y' }] }),
        message('user', ''),
      ],
      'session-1',
    );
    expect(markdown).toContain('continues session session-1');
    expect(markdown).toContain('## User\n\nFix it.');
    expect(markdown).toContain('Result:\n````\nx ``` y\n````');
    expect(markdown).toContain('Result (error):\n```\nFAIL\n```');
    expect(markdown.match(/^## /gm)).toHaveLength(2);
  });

  it('inlines a short history in the first prompt and points to the file for a long one', () => {
    expect(handoffSeed('history', 'f.md', 3)).toBe(
      'history\n\n---\n\nReply with one line, "Context loaded: 3 messages.", and wait for the next instruction.',
    );
    const seed = handoffSeed('x'.repeat(100_001), 'f.md', 3);
    expect(seed).toMatch(/^The history of the previous session is in f\.md\./);
    expect(seed.length).toBeLessThan(300);
  });

  it('uses handoffReply only when another plugin runs the command', () => {
    expect(replyForOrigin({ kind: 'plugin' }, 'continue')).toBe('continue');
    expect(replyForOrigin({ kind: 'composer' }, 'continue')).toBe('wait');
    expect(replyForOrigin(undefined, 'continue')).toBe('wait');
    expect(replyForOrigin({ kind: 'plugin' }, 'wait')).toBe('wait');
  });

  it('asks the new session to continue the work when handoffReply is continue', () => {
    expect(handoffSeed('history', 'f.md', 3, 'continue')).toBe(
      'history\n\n---\n\nStart your reply with one line, "Context loaded: 3 messages.", then continue the work of the previous session from where it stopped.',
    );
    const seed = handoffSeed('x'.repeat(100_001), 'f.md', 3, 'continue');
    expect(seed).toMatch(/^The history of the previous session is in f\.md\. Read the whole file first\. Start your reply/);
    expect(seed).toMatch(/then continue the work of the previous session from where it stopped\.$/);
  });
});

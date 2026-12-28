import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  buildPrompt,
  cleanArgs,
  history,
  parseCommand,
  renderMarkdown,
  resolveProvider,
} from '../scripts/agy-handoff.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/agy-handoff.mjs', import.meta.url));

function runHook(payload) {
  const result = spawnSync(process.execPath, [SCRIPT, '--hook'], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
  });
  assert.equal(result.status, 0, `stderr: ${result.stderr}`);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

test('parseCommand handles bare, threshold, wrapped, and invalid inputs', () => {
  assert.deepEqual(parseCommand('/jev-handoff'), { threshold: undefined, error: undefined });
  assert.deepEqual(parseCommand('  /jev-handoff 0.3  '), { threshold: 0.3, error: undefined });
  assert.deepEqual(
    parseCommand(
      '<USER_REQUEST>\n/jev-handoff 0.25\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>',
    ),
    { threshold: 0.25, error: undefined },
  );
  assert.deepEqual(parseCommand('/fast-jev-compaction:jev-handoff'), {
    threshold: undefined,
    error: undefined,
  });
  assert.deepEqual(parseCommand('/fast-jev-compaction:jev-handoff 0.3'), {
    threshold: 0.3,
    error: undefined,
  });
  assert.deepEqual(
    parseCommand('<USER_REQUEST>\n/fast-jev-compaction:jev-handoff 0.4\n</USER_REQUEST>'),
    { threshold: 0.4, error: undefined },
  );
  assert.equal(
    parseCommand('/fast-jev-compaction:jev-handoff 2').error,
    'Usage: /jev-handoff [threshold 0-1]',
  );
  assert.equal(parseCommand('explain /jev-handoff'), null);
  assert.equal(parseCommand('hello world'), null);
  assert.equal(parseCommand('/jev-handoff 1.5').error, 'Usage: /jev-handoff [threshold 0-1]');
  assert.equal(parseCommand('/jev-handoff abc').error, 'Usage: /jev-handoff [threshold 0-1]');
  assert.equal(parseCommand('/jev-handoff 0.3 extra').error, 'Usage: /jev-handoff [threshold 0-1]');
});

test('cleanArgs decodes JSON-encoded values and preserves raw strings', () => {
  assert.deepEqual(
    cleanArgs({
      Path: '"C:\\\\repo\\\\a.ts"',
      WaitMsBeforeAsync: '5000',
      Enabled: 'true',
      Raw: 'not-json',
      PlainNum: 42,
    }),
    {
      Path: 'C:\\repo\\a.ts',
      WaitMsBeforeAsync: 5000,
      Enabled: true,
      Raw: 'not-json',
      PlainNum: 42,
    },
  );
  assert.deepEqual(cleanArgs(null), {});
  assert.deepEqual(cleanArgs(['a']), {});
});

test('history strips wrappers, pairs tools positionally, handles errors and checkpoints', () => {
  const rows = [
    {
      step_index: 0,
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\nold prompt\n</USER_REQUEST>',
    },
    {
      step_index: 1,
      type: 'CHECKPOINT',
      content: '# Resuming from compaction\nSummary here.',
    },
    {
      step_index: 2,
      type: 'USER_INPUT',
      content:
        '<USER_REQUEST>\ncheck repo\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nmeta\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nchange\n</USER_SETTINGS_CHANGE>',
    },
    {
      step_index: 3,
      type: 'ERROR_MESSAGE',
      error: 'transient',
    },
    {
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      thinking: 'secret chain of thought',
      content: 'Checking now.',
      tool_calls: [
        { name: 'read_file', args: { Path: '"a.ts"' } },
        { name: 'run_command', args: { CommandLine: '"exit 1"' } },
      ],
    },
    {
      step_index: 5,
      type: 'SYSTEM_MESSAGE',
      content: 'ignore me',
    },
    {
      step_index: 6,
      type: 'GENERIC',
      status: 'DONE',
      content: 'file contents',
    },
    {
      step_index: 7,
      type: 'GENERIC',
      status: 'DONE',
      exit_code: 1,
      content: 'boom',
    },
    {
      step_index: 8,
      type: 'PLANNER_RESPONSE',
      content: 'Interrupted call.',
      tool_calls: [{ name: 'read_file', args: { Path: '"missing.ts"' } }],
    },
    {
      step_index: 9,
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\n/jev-handoff 0.3\n</USER_REQUEST>',
    },
  ];

  const messages = history(rows);
  assert.deepEqual(messages, [
    { role: 'assistant', text: '# Resuming from compaction\nSummary here.', toolUses: [] },
    { role: 'user', text: 'check repo', toolUses: [] },
    {
      role: 'assistant',
      text: 'Checking now.',
      toolUses: [
        { tool_use_id: 'step_4_0', tool: 'read_file', input: { Path: 'a.ts' } },
        { tool_use_id: 'step_4_1', tool: 'run_command', input: { CommandLine: 'exit 1' } },
      ],
    },
    {
      role: 'user',
      text: '',
      toolUses: [],
      toolResults: [
        { tool_use_id: 'step_4_0', text: 'file contents', isError: false },
        { tool_use_id: 'step_4_1', text: 'boom', isError: true },
      ],
    },
    { role: 'assistant', text: 'Interrupted call.', toolUses: [] },
  ]);

  assert.throws(() => history([{ step_index: 0, type: 'USER_INPUT', content: '/jev-handoff' }]));
  assert.throws(() =>
    history([{ step_index: 0, type: 'USER_INPUT', content: '/fast-jev-compaction:jev-handoff' }]),
  );
});

test('resolveProvider respects overrides and key priority order', () => {
  assert.equal(
    resolveProvider({ OPENCODE_API_KEY: 'oc', OPENROUTER_API_KEY: 'or', TYPESAFE_API_KEY: 'ts' })
      .keyEnv,
    'OPENCODE_API_KEY',
  );
  assert.equal(
    resolveProvider({ OPENROUTER_API_KEY: 'or', TYPESAFE_API_KEY: 'ts' }).keyEnv,
    'OPENROUTER_API_KEY',
  );
  assert.equal(resolveProvider({ TYPESAFE_API_KEY: 'ts' }).keyEnv, 'TYPESAFE_API_KEY');
  const overridden = resolveProvider(
    { OPENCODE_API_KEY: 'oc', OPENROUTER_API_KEY: 'or' },
    { keyEnv: 'OPENROUTER_API_KEY', baseUrl: 'https://example.test', model: 'custom' },
  );
  assert.deepEqual(overridden, {
    keyEnv: 'OPENROUTER_API_KEY',
    apiKey: 'or',
    baseUrl: 'https://example.test',
    model: 'custom',
  });
  assert.throws(() => resolveProvider({}));
});

test('renderMarkdown uses dynamic fences and buildPrompt formats path', () => {
  const md = renderMarkdown(
    [
      {
        role: 'assistant',
        text: 'Found snippet',
        toolUses: [{ tool_use_id: 'step_1_0', tool: 'read_file', input: { Path: 'a.md' } }],
      },
      {
        role: 'user',
        text: '',
        toolUses: [],
        toolResults: [{ tool_use_id: 'step_1_0', text: '```js\nx()\n```', isError: false }],
      },
    ],
    'conv-1',
  );
  assert.match(md, /# Previous Antigravity session conv-1/);
  assert.match(md, /````\n```js\nx\(\)\n```\n````/);

  const prompt = buildPrompt('C:\\Users\\demo\\jev-handoffs\\a.md', 12);
  assert.match(prompt, /"C:\/Users\/demo\/jev-handoffs\/a\.md"/);
  assert.match(prompt, /Context loaded: 12 messages\./);
});

test('hook subprocess returns {} for normal turns and follow-up invocations, and terminates on invalid threshold', () => {
  assert.deepEqual(runHook({ invocationNum: 0, lastUserInput: 'hello world' }), {});
  assert.deepEqual(runHook({ invocationNum: 1, lastUserInput: '/jev-handoff' }), {});
  const invalid = runHook({ invocationNum: 0, lastUserInput: '/jev-handoff 99' });
  assert.deepEqual(invalid, {
    injectSteps: [{ errorMessage: { userMessage: 'Usage: /jev-handoff [threshold 0-1]' } }],
    terminationBehavior: 'terminate',
  });
  const invalidNamespaced = runHook({
    invocationNum: 0,
    lastUserInput: '/fast-jev-compaction:jev-handoff 99',
  });
  assert.deepEqual(invalidNamespaced, {
    injectSteps: [{ errorMessage: { userMessage: 'Usage: /jev-handoff [threshold 0-1]' } }],
    terminationBehavior: 'terminate',
  });
});

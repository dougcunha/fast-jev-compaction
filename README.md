# fast-jev-compaction

Claude Code plugin that replaces the compaction summary with Jev decisions:
every tool call and result is scored in one fast request, stale ones are
dropped or truncated, everything kept stays verbatim. Also usable as an npm
library.

> This is a fork of
> [tamaratran/fast-jev-compaction](https://github.com/tamaratran/fast-jev-compaction).
> It adds two plugin options, `baseUrl` and `apiKeyEnv`, so the plugin can call
> Jev through [OpenRouter](#other-system-one-providers) or OpenCode Zen, and the
> [`/jev-handoff`](#handoff-to-a-new-session) command that continues a session
> in a new one when `session.compact` hooks cannot run.

## What and why

Most context compaction asks an LLM to summarize old turns. A summary is
lossy: a file path, exact error, constraint, or command can disappear even when
it matters later. This library never rewrites anything. It only deletes tool
calls and tool results Jev says are no longer needed, and it asks Jev while
showing it the whole conversation. User and assistant text stays verbatim and
in order.

The repository is both an npm package (`src/`) and a Claude Code plugin
(`hooks/`, `.claude-plugin/`) that uses the package to replace Claude Code's
built-in compaction summary with the original messages.

## How it works

1. Every `tool_use` is paired with its `tool_result` by `tool_use_id`. Calls in
   the first message or in the newest `preserveRecentMessages` messages are
   pinned and never touched.
2. The **state** sent to Jev is the whole conversation so far, oldest first,
   with every tool result replaced by a short note (`ok, 4213 chars (omitted)`).
   Tool inputs are included, texts are included, nothing is summarized.
3. The state is fitted into `maxStateTokens` (25k by default) in stages, each
   applied only if the previous one was not enough: tool inputs truncated to
   1000, then 200, then 60 characters; long texts abridged to head + tail,
   oldest non-pinned messages first; old non-pinned messages collapsed to a
   `[… N chars omitted …]` note; old tool calls reduced to one line each
   (`t12 Read file_path=src/a.ts → ok 480ch`); old call-less messages left
   out; runs of old call-only messages folded into one entry. If it still
   does not fit, compaction throws. Tokens are estimated without a tokenizer (a
   word per six letters, half a token per digit, ~one per other symbol),
   calibrated to land a little above the counts Jev reports.
4. For every non-pinned call Jev gets two `noul` questions: should the **call**
   stay (knowing it was made, with its input, still matters), and should the
   **result** stay verbatim (its contents are still needed and re-running the
   tool would not do).
5. Questions are split into as many requests as needed so state plus questions
   stays under `maxRequestTokens` (30k by default, under Jev's 32k request
   limit). The same full state is resent with every request; requests run
   concurrently and their answers are merged.
6. Decisions per call, against `keepThreshold`:
   - `keepResult ≥ threshold` → keep call and result;
   - else `keepCall ≥ threshold` → keep the call, truncate the result to its
     first `truncateHeadChars` characters plus a one-line note;
   - else → remove the call together with its result.
7. The message list is rebuilt: a message that loses all its content is
   removed, untouched messages are returned as the same objects, and no result
   is ever left without its call.

Jev failures, malformed answers, a missing key, or a history that cannot be
fitted throw; the caller (or the Claude Code hook) decides what to fall back to.

## Install and usage

```sh
npm install fast-jev-compaction
export TYPESAFE_API_KEY=...
```

```ts
import { compactMessages, reductionRatio, type Message } from 'fast-jev-compaction';

const transcript: Message[] = [
  { role: 'user', text: 'Fix the failing test. Never edit src/generated.', toolUses: [] },
  {
    role: 'assistant',
    text: '',
    toolUses: [{ tool_use_id: 'toolu_1', tool: 'Read', input: { file_path: 'src/a.ts' } }],
  },
  { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'toolu_1', text: '…file…' }] },
  // …
];

const result = await compactMessages(transcript, { preserveRecentMessages: 4 });
console.log(result.messages, result.decisions, result.stats);
if (reductionRatio(result) < 0.25) {
  // not worth it: keep the original transcript, or summarize instead
}
```

`Message` is a subset of Claude Code's `SessionMessage`, so a session transcript
can be passed in as is.

To bring your own transport, implement `JevAsker` (one `ask(state, questions)`
method) and call `compact(messages, asker, options)`; `buildJevRequest` and
`parseJevResponse` give you the HTTP request body and response validation.
The building blocks (`collectToolCalls`, `fitState`, `batchCalls`,
`decideCall`, `applyDecisions`) are exported too.

`apiKey` defaults to `process.env.TYPESAFE_API_KEY`. Never commit the key or
put it in a source file.

## Options

| Option | Default | Description |
| --- | --- | --- |
| `apiKey` | `TYPESAFE_API_KEY` | TypeSafe API key (`compactMessages`/`JevClient`) |
| `model` | `jev-latest` | Jev model name |
| `baseUrl` | `https://api.typesafe.ai/v1/systemone` | System One endpoint |
| `fetch` | native `fetch` | Injectable fetch implementation for tests |
| `goal` | last 3 user prompts | Ongoing task description included in the state |
| `keepThreshold` | `0.5` | Minimum keep probability for a call or result to stay |
| `preserveRecentMessages` | `6` | Newest messages never touched (the first is always kept) |
| `maxStateTokens` | `25000` | Estimated token ceiling for the state |
| `maxRequestTokens` | `30000` | Estimated ceiling for state plus one batch of questions |
| `truncateHeadChars` | `300` | Characters of a dropped tool result retained before its note |

`result.stats` reports message and character counts before and after, the
per-reason decision counts, the state size in estimated tokens, which fitting
stage was needed, and the number of requests.

## Limitations

- Only tool calls and results are candidates; text messages are never removed
  or shortened in the output (they are only abridged in the state Jev sees).
- Token sizes are estimates from character counts, not a tokenizer.
- Calibration is at the request level; a probability is not a proof that a
  result is safe to delete. The assistant can always re-run the tool.
- The full state is repeated with every request, so a history near the state
  ceiling costs one request per handful of questions.

## Claude Code plugin

The repository root is a Claude Code function-hook plugin: `hooks/fast-jev.ts`
is a thin adapter that feeds `session.compact` transcripts through `src/` and
falls back to Claude Code's built-in summary on errors or insufficient
reduction. See [`hooks/README.md`](hooks/README.md) for configuration and the
Claude Code 2.1.274 type reference.

### Install in Claude Code

Function hooks are an early-access Claude Code feature (2.1.274+), so the
opt-in flag must be set wherever Claude Code runs, e.g. in `~/.claude/settings.json`:

```json
{ "env": { "CLAUDE_CODE_ENABLE_FUNCTION_HOOKS": "1", "TYPESAFE_API_KEY": "<your key>" } }
```

Then add this repository as a plugin marketplace and install the plugin,
either from the shell or as slash commands inside a session:

```sh
claude plugin marketplace add dougcunha/fast-jev-compaction
claude plugin install fast-jev-compaction@fast-jev-local
```

The install prompts for the plugin options (API key, thresholds, `truncateHeadChars`,
…); leave them at their defaults to use `TYPESAFE_API_KEY` from the environment.
Restart Claude Code or run `/reload-plugins`. From then on `/compact` (and
auto-compaction) goes through Jev: the toast reads
`fast-jev-compaction: kept N/M messages, no summary (…)` when the pruned history
replaced the built-in summary, or `fallback to built-in summary (…)` when Jev
could not remove enough (short sessions, or when it fails).

To run from a checkout without installing: `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1 claude --plugin-dir .`
from the repository root. No publishing step is required; the marketplace is
just the repo's `.claude-plugin/marketplace.json`.

### Other System One providers

OpenRouter and OpenCode Zen serve Jev through the same System One protocol
(`POST …/systemone` with `model`, `state` and `questions`). Two plugin options
select the provider:

| Option | Default | Description |
| --- | --- | --- |
| `baseUrl` | `https://api.typesafe.ai/v1/systemone` | System One endpoint |
| `apiKeyEnv` | `TYPESAFE_API_KEY` | Environment variable that holds the key: `TYPESAFE_API_KEY`, `OPENROUTER_API_KEY` or `OPENCODE_API_KEY` |

| Provider | `baseUrl` | `apiKeyEnv` | Models |
| --- | --- | --- | --- |
| TypeSafe | `https://api.typesafe.ai/v1/systemone` | `TYPESAFE_API_KEY` | `jev-latest` |
| OpenRouter | `https://openrouter.ai/api/v1/systemone` | `OPENROUTER_API_KEY` | `jev-latest` (mapped to `~typesafe/jev-latest`) |
| OpenCode Zen | `https://opencode.ai/zen/v1/systemone` | `OPENCODE_API_KEY` | `jev-1.13`, `jev-1.13-free` (set `model`) |

Set them at install time:

```sh
claude plugin install fast-jev-compaction@fast-jev-local   --config baseUrl=https://openrouter.ai/api/v1/systemone   --config apiKeyEnv=OPENROUTER_API_KEY
```

or later with `/plugin configure fast-jev-compaction@fast-jev-local`. The
sensitive `apiKey` option, when set, wins over the environment variable.
`$.env.get` accepts literal names only, so `apiKeyEnv` is limited to the three
names above.

### Cost check and cost trigger

Pruning has a price: the Jev run, and a cache miss on the first turn after the
prune, because the pruned history is a new prompt prefix. It pays back because
every later turn reads a smaller cached context. `/jev-cost` compares the two
options and prints a verdict:

```text
/jev-cost                       # uses the option defaults
/jev-cost turns=20 keep=0.25    # what-if: 20 more turns, the prune keeps 25%
/jev-cost measure               # runs Jev on the session now to measure keep
```

```text
Context: 120,000 tokens (60% of 200,000).
Cache: warm (TTL 5 min). Idle for 0.5 min.
Prune keeps 30% of the context (measured).
Keep context: $0.36
Prune now:    $0.24 (Jev $0.0100 + cache write $0.14 + cache reads $0.0972)
Saving:       $0.12
Break-even:   6 turns
Verdict: COMPACT. Pruning saves $0.12 over 10 turns. It pays back after 6 turns.
```

For a context of `C` tokens that the prune cuts to `r · C`, with `N` turns left,
`k` the cache-read multiplier (0.1) and `w` the cache-write multiplier (1.25):

```text
keep   = k·C + (N−1)·k·C                       (w·C for the first turn if the cache expired)
prune  = Jev + w·r·C + (N−1)·k·r·C
break-even N = 1 + (Jev + w·r·C − k·C) / (k·C·(1−r))
```

Context growth cancels out, so with a free Jev the break-even does not depend on
`C`: only on `r`. At `r` = 0.3 pruning pays back after 5 turns; at `r` = 0.5,
after 12. If the cache expired (idle longer than `cacheTtlMinutes`), the next
turn rewrites the whole context anyway and pruning wins at once.

Set `trigger` to `cost` and `turn.complete` acts (`autoAction`: `compact` or
`handoff`) as soon as the verdict is COMPACT, not only at `compactAtPercent`,
which stays as the ceiling. The keep ratio `r` is the one measured by the last
prune of the session (any `/compact`, handoff or `/jev-cost measure`), or
`assumedKeepRatio` before that. The turn just ended, so the trigger always
assumes a warm cache. Subagent turns never trigger.

| Option | Default | Meaning |
| --- | ---: | --- |
| `trigger` | `percent` | `percent`: act at `compactAtPercent`. `cost`: act when pruning is cheaper |
| `inputPricePerMTok` | `3` | Base input price, USD per 1M tokens |
| `cacheReadMultiplier` | `0.1` | Cache read price, as a multiple of the base price |
| `cacheWriteMultiplier` | `1.25` | Cache write price (`2` for the 1-hour TTL) |
| `cacheTtlMinutes` | `5` | Idle time after which the cache expires |
| `jevCostUsd` | `0.01` | Your estimate of one Jev run (an assumption, not a measurement) |
| `expectedTurns` | `10` | Turns you expect to do after now |
| `assumedKeepRatio` | `0.4` | Fraction kept by a prune, until one was measured |
| `minSavingUsd` | `0.02` | The cost trigger needs at least this saving |

The model does not count the tokens that a prune cannot remove (system prompt,
tools), so the real `r` is a little higher than the history's. `expectedTurns` is
a guess; use `/jev-cost turns=N` to see how the verdict changes with it.

### Handoff to a new session

Some setups skip user-tier `session.compact` hooks (for example, a managed
plugin in the `prepend` tier that sends the event past them), so the plugin
never runs and `/compact` falls back to the built-in summary. The
`/jev-handoff` command gives the same result through other events:

1. It reads the session with `$.session.messages()` and prunes it with Jev, as
   `session.compact` does.
2. It writes the kept messages, verbatim, to a Markdown file in `TEMP`
   (`jev-handoff-<session id>-<time>.md`), before anything is cleared.
3. It runs `/clear` with `$.command.run`, waits for the new session id, and
   submits the history as the first prompt of the new session with
   `$.prompt.submit`. A history longer than 100,000 characters is not inlined:
   the prompt tells Claude to read the file instead.

```text
/jev-handoff          # uses keepThreshold
/jev-handoff 0.3      # keeps more tool calls and results
```

To hand off automatically, set the `autoAction` plugin option to `handoff`.
At `compactAtPercent`, the `turn.complete` hook of a main-session turn then
runs the handoff instead of `/compact`. An automatic handoff stops, with a
toast, when Jev removes less than `minReductionRatio`, so a history that hardly
shrinks does not hand off on every turn.

| `autoAction` | At `compactAtPercent` |
| --- | --- |
| `compact` (default) | `/compact`, as upstream |
| `handoff` | `/jev-handoff` |
| `off` | nothing |

The new session answers `Context loaded: N messages.` and waits. With the
`handoffReply` plugin option set to `continue`, a handoff that another plugin
starts answers the same line and then continues the work of the previous
session, without a keystroke. A `/jev-handoff` that you type always waits. For example, ContextBrake can run
`/jev-handoff` instead of `/clear` when an agent ends its reply with
`[REQUEST_SESSION_RESET]` (its `autoRestart.restartCommand` set to
`jev-handoff` and `autoRestart.seed` set to `none`). If Jev fails,
nothing is cleared; if the first prompt fails, a toast names the file. The
`session.start` hook registers the command, and its `command.run` hook defers
the work with `$.clock.after`, because `$.command.run` rejects inside a hook the
turn is waiting on.

Limitations: the new session gets the history as one prompt, not as structured
turns; todos, panes and plugin state do not carry over. The default
`keepThreshold` of 0.5 can drop every tool call of a long session, because only
user and assistant text is always kept; pass a lower threshold to keep more
results.

#### Fallback script

When `command.run` hooks are skipped too, `scripts/handoff.mjs` does the same
without hooks: it reads the session transcript file, prunes it, writes the
Markdown file and opens a new window with
`claude --append-system-prompt-file <file>`.

```sh
npm ci && npm run build   # once: the script imports dist/
node scripts/handoff.mjs [--threshold 0.3] [--preserve 6] [--no-launch]
```

Run it from a Bash tool call inside the session (it reads
`CLAUDE_CODE_SESSION_ID`), or pass `--session <id>`. Other options:
`--config-dir` (defaults to `CLAUDE_CONFIG_DIR` or `~/.claude`), `--cwd`,
`--key-env`, `--base-url` and `--model`. The key comes from the first of
`OPENROUTER_API_KEY`, `TYPESAFE_API_KEY` and `OPENCODE_API_KEY` that is set,
and `--base-url` defaults to that provider's endpoint. The file goes to
`<config dir>/jev-handoffs/`. The new window is opened with PowerShell
(`pwsh`), so the launch is Windows-only; with `--no-launch` the script prints
the `claude` command instead. The old session stays open.

## Codex CLI in Herdr on Windows

Use `!jev-handoff` at an empty Codex prompt. The leading `!` runs a local shell command. An optional threshold such as `!jev-handoff 0.3` keeps more tool results. Wait for the new chat to load before typing.

The helper reads the rollout for `CODEX_THREAD_ID`, excluding the shell turn that invoked it. It uses Jev through OpenCode Go (`OPENCODE_API_KEY`, model `jev-1.16`). Jev receives conversation and tool data for scoring. No Codex model request is needed in the source chat. The helper saves Markdown under `CODEX_HOME/jev-handoffs` (default `~/.codex/jev-handoffs`), runs `/clear`, and checks that the session ID changed before asking the new chat to read the file. The new chat uses model tokens. If delivery stops, check the adjacent `.status` file and the terminal before retrying.

This integration targets the English Codex CLI 0.180 terminal UI, Herdr, Node 22 or later and local JSONL rollouts. Run `npm ci` and `npm run build` first. Place two Windows command files on the user PATH. In `jev-handoff.cmd`, use `@node "<absolute path to scripts/codex-handoff.mjs>" %*`. In `jevverify.cmd`, use `@echo JEV-SESSION:%CODEX_THREAD_ID%`. Run the helper tests with `node --test tests/codex-handoff.node.mjs`.

## Antigravity CLI

Run `/fast-jev-compaction:jev-handoff` (or `/jev-handoff`, with an optional threshold like `0.3` to keep more tool calls and results) inside Antigravity CLI (`agy`).

The plugin registers the `/fast-jev-compaction:jev-handoff` skill and a `PreInvocation` hook (`scripts/agy-handoff.mjs --hook`). On `invocationNum === 0`, the hook reads `transcript_full.jsonl`, prunes tool calls and results with Jev, writes the verbatim Markdown handoff to `~/.gemini/antigravity-cli/jev-handoffs/`, and returns `terminationBehavior: "terminate"` so the LLM is never called on the old context.

Inside Herdr (`HC_TERMINAL_ID` pointing to an `antigravity` terminal), a detached worker clears the session with `/clear`, confirms the clear (session ID change or marker disappearing from the screen), and sends the prompt to read the handoff file. Outside Herdr, the hook prints the file path and copy-paste `/clear` instructions.

Provider priority is `OPENCODE_API_KEY` (`https://opencode.ai/zen/go/v1/systemone`, `jev-1.16`), then `OPENROUTER_API_KEY`, then `TYPESAFE_API_KEY` (override with `JEV_API_KEY_ENV`, `JEV_BASE_URL`, or `JEV_MODEL`).

Setup:

1. Run `npm ci && npm run build`.
2. Copy `agy-plugin/` to `~/.gemini/config/plugins/fast-jev-compaction/` and replace `<absolute path to scripts/agy-handoff.mjs>` in `hooks.json` with your local path.
3. Restart `agy` so the new plugin's `hooks.json` is loaded.
4. Verify discovery with `agy plugin list --json`.
5. Run `node --test tests/agy-handoff.node.mjs`.

## Development

```sh
npm install
npm run typecheck        # library + hook
npm test
npm run build
npm run validate:plugin  # claude plugin validate
TYPESAFE_API_KEY="$(cat ~/.typesafe_key)" npm run demo
```

The unit tests use a fake Jev and never contact TypeSafe. The demo is the live
network check.

## Animated demo (macOS)

`demo/JevDemo` is a small native SwiftUI app that plays a scripted, dramatized
version of the compaction flow inside a Claude Code-style terminal: the tool
calls of a canned transcript are scored, results and calls Jev lets go turn red
and collapse away, and the rest stays verbatim. It never calls the API; it
exists to be screen recorded.

```sh
demo/JevDemo/build.sh   # builds demo/JevDemo/build/JevDemo.app and launches it
```

Press space in the app to replay from the start.

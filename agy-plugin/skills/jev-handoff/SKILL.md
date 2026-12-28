---
name: jev-handoff
description: >-
  Invoke only when the user explicitly runs /jev-handoff. Prunes the current
  session transcript with Jev and hands off to a fresh Antigravity CLI session
  without resending expired context to the LLM.
---

# /jev-handoff

This command is intercepted by the `fast-jev-handoff` `PreInvocation` hook
before the model is called.

If you are reading these instructions, the `PreInvocation` hook did not
intercept `/jev-handoff`. Do not summarize the conversation or run extra
tools; tell the user to verify that the `fast-jev-compaction` plugin and its
`hooks.json` are enabled (`agy plugin list --json`) and run `/skills reload`
or restart `agy`.

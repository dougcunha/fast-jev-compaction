import test from "node:test";
import assert from "node:assert/strict";
import { history, isDraft } from "../scripts/codex-handoff.mjs";

const event = type => ({type:"event_msg", payload:{type}});
const message = (role, text) => ({type:"response_item", payload:{type:"message", role, content:[{text}]}});

test("keeps the last completed turn and excludes the handoff and private instructions", () => {
  const rows = [event("task_started"), message("developer","ignore"), message("user","question"),
    message("assistant","answer"), event("task_complete")];
  const texts = items => history(items).map(m => m.text);
  assert.deepEqual(texts(rows), ["question","answer"]);
  assert.deepEqual(texts([...rows, event("task_started"), message("user","!jev-handoff")]), ["question","answer"]);
  assert.throws(() => history([event("task_started")]));
});

test("only submits the expected wrapped draft", () => {
  const screen = "› Read file abc-\n  123.md\n  GPT-6 · Ready · test";
  assert.ok(isDraft(screen, "Read file abc-123.md"));
  assert.ok(!isDraft(screen + "\n› other draft", "Read file abc-123.md"));
  assert.ok(!isDraft(screen, "Read file abc-123.md more"));
});

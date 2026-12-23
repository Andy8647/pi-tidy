/**
 * `thinkingOpen`: start thinking blocks open instead of folded to a single row,
 * while keeping click-to-fold and turn-fold reset behaviour. Real pi components throughout.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { AssistantMessageComponent, initTheme, ToolExecutionComponent, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { Container, Markdown } from "@earendil-works/pi-tui";
import { patchToolBoxFrames } from "../src/frame.ts";
import { thinkingOpen, tidyEnabled } from "../src/live.ts";
import { resetGroups } from "../src/tools/tool-groups.ts";
import { TurnStore, turnOptions, turnStore } from "../src/turns/turn-state.ts";

initTheme("dark");
const ui = { requestRender: () => {} };
const strip = (s: string) => s.replace(/\x1b(?:\[[0-9;:?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?)/g, "").trimEnd();

const WIDTH = 90;
const LONG_THOUGHT = "First line of reasoning about the config loader.\n\nSecond paragraph with the full trace details.";

function renderFrames(chat: Container, width = WIDTH): string[] {
  let lines: readonly string[] = [];
  for (let i = 0; i < 3; i++) lines = chat.render(width);
  return lines.map(strip);
}

function clickLine(chat: Container, predicate: (line: string) => boolean, width = WIDTH): void {
  const lines = renderFrames(chat, width);
  const y = lines.findIndex(predicate);
  assert.ok(y >= 0, `no row matched:\n${lines.join("\n")}`);
  const x = Math.max(0, lines[y]!.search(/\S/));
  chat.handleMouse({
    type: "click",
    button: "left",
    x,
    y,
    screenX: x,
    screenY: y,
    width,
    height: lines.length,
    shift: false,
    alt: false,
    ctrl: false,
  } as any);
}

function tool(name: string, id: string, args: unknown) {
  const c = new ToolExecutionComponent(name, id, args, {}, undefined, ui as any, process.cwd());
  c.setExpanded(false);
  c.setArgsComplete();
  c.markExecutionStarted();
  c.updateResult({ content: [{ type: "text", text: "ok" }], isError: false, durationMs: 120 } as any, false);
  return c;
}

function resetState(opts: { thinkingOpen?: boolean; groupOpen?: boolean; collapseTurns?: "afterRun" | "live" | "off"; frameFinalReply?: boolean } = {}) {
  turnStore.set(new TurnStore());
  turnOptions.set({
    collapseTurns: opts.collapseTurns ?? "off",
    frameFinalReply: opts.frameFinalReply ?? false,
    replyStyle: "rail",
    icons: true,
    assistantColor: "border",
    timeFormat: "auto",
    headerStyle: "inline",
    replyMetrics: false,
    codeBlocks: false,
    splitDiff: false,
    splitDiffMinWidth: 72,
    foldedReplyGap: false,
  });
  patchToolBoxFrames({
    icons: true,
    groupTools: true,
    groupOpen: opts.groupOpen ?? false,
    thinkingOpen: opts.thinkingOpen ?? false,
  });
  tidyEnabled.set(true);
  resetGroups();
}

test("thinkingOpen: standalone thinking blocks start open, and clicking folds them back", () => {
  resetState({ thinkingOpen: true });
  const chat = new Container();
  chat.addChild(new AssistantMessageComponent({
    role: "assistant",
    content: [
      { type: "thinking", thinking: LONG_THOUGHT },
      { type: "text", text: "Here is the answer." },
    ],
    stopReason: "stop",
  } as any));

  const openLines = renderFrames(chat).join("\n");
  assert.ok(openLines.includes("Second paragraph with the full trace details."), openLines);
  assert.ok(openLines.includes("Here is the answer."), openLines);

  // Clicking the opened thinking box folds it back to one row.
  clickLine(chat, (line) => line.includes("thinking"));
  const foldedLines = renderFrames(chat).join("\n");
  assert.ok(!foldedLines.includes("Second paragraph with the full trace details."), foldedLines);
  assert.ok(foldedLines.includes("thinking"), foldedLines);
});

test("thinkingOpen: grouped carrier thinking starts open inside an open group, and clicking folds it", () => {
  resetState({ thinkingOpen: true, groupOpen: true });
  const chat = new Container();
  chat.addChild(new AssistantMessageComponent({
    role: "assistant",
    content: [{ type: "text", text: "Checking." }, { type: "toolCall", id: "b1", name: "bash", arguments: {} }],
    stopReason: "toolUse",
  } as any));
  chat.addChild(tool("bash", "b1", { command: "ls" }));
  chat.addChild(new AssistantMessageComponent({
    role: "assistant",
    content: [{ type: "thinking", thinking: LONG_THOUGHT }, { type: "toolCall", id: "r1", name: "read", arguments: {} }],
    stopReason: "toolUse",
  } as any));
  chat.addChild(tool("read", "r1", { path: "/tmp/config.ts" }));
  chat.addChild(new AssistantMessageComponent({
    role: "assistant",
    content: [{ type: "text", text: "Done." }],
    stopReason: "stop",
  } as any));

  const openLines = renderFrames(chat).join("\n");
  assert.ok(openLines.includes("Second paragraph with the full trace details."), openLines);

  // Clicking the opened thinking row folds it back.
  clickLine(chat, (line) => line.includes("thinking"));
  const foldedLines = renderFrames(chat).join("\n");
  assert.ok(!foldedLines.includes("Second paragraph with the full trace details."), foldedLines);
  assert.ok(foldedLines.includes("thinking"), foldedLines);
});

test("thinkingOpen: opens thinking even when pi's hideThinkingBlock is true", () => {
  resetState({ thinkingOpen: true, groupOpen: true });
  const chat = new Container();
  // Boundary message constructed with hideThinkingBlock = true.
  chat.addChild(new AssistantMessageComponent({
    role: "assistant",
    content: [{ type: "thinking", thinking: LONG_THOUGHT }, { type: "text", text: "Step one." }, { type: "toolCall", id: "b1", name: "bash", arguments: {} }],
    stopReason: "toolUse",
  } as any, true));
  chat.addChild(tool("bash", "b1", { command: "ls" }));
  // Carrier message constructed with hideThinkingBlock = true.
  chat.addChild(new AssistantMessageComponent({
    role: "assistant",
    content: [{ type: "thinking", thinking: "Carrier trace line one.\n\nCarrier trace line two." }, { type: "toolCall", id: "r1", name: "read", arguments: {} }],
    stopReason: "toolUse",
  } as any, true));
  chat.addChild(tool("read", "r1", { path: "/tmp/a.ts" }));

  const lines = renderFrames(chat).join("\n");
  assert.ok(lines.includes("Second paragraph with the full trace details."), lines);
  assert.ok(lines.includes("Carrier trace line two."), lines);
});

test("thinkingOpen: keeps settled final reply thinking visible, and turn fold resets manual folds", () => {
  resetState({ thinkingOpen: true, groupOpen: true, collapseTurns: "afterRun", frameFinalReply: true });
  const store = new TurnStore();
  turnStore.set(store);

  const user = { role: "user", content: "Explain it", timestamp: 1000 };
  const step = {
    role: "assistant",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    content: [{ type: "thinking", thinking: LONG_THOUGHT }, { type: "toolCall", id: "r1", name: "read", arguments: {} }],
    stopReason: "toolUse",
    timestamp: 1100,
  };
  const final = {
    role: "assistant",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    content: [{ type: "thinking", thinking: "Final trace one.\n\nFinal trace two." }, { type: "text", text: "All done." }],
    stopReason: "stop",
    timestamp: 1500,
  };

  store.begin(1000);
  store.note(user);
  store.note(step);
  store.note(final);
  store.settle(false, 1600);

  const chat = new Container();
  chat.addChild(new UserMessageComponent("Explain it"));
  chat.addChild(new AssistantMessageComponent(step as any));
  chat.addChild(tool("read", "r1", { path: "/tmp/a.ts" }));
  chat.addChild(new AssistantMessageComponent(final as any));

  // Settled and folded: final reply's thinking stays visible with thinkingOpen: true.
  const settled = renderFrames(chat).join("\n");
  assert.ok(settled.includes("Final trace two."), settled);
  assert.ok(settled.includes("All done."), settled);

  // Open the turn: process thinking starts open too.
  clickLine(chat, (line) => line.includes("took"));
  const opened = renderFrames(chat).join("\n");
  assert.ok(opened.includes("Second paragraph with the full trace details."), opened);
  assert.ok(opened.includes("├─"), opened);

  // Manually fold the process thinking, then fold and reopen the turn:
  // reopening forgets the manual fold and starts open again.
  clickLine(chat, (line) => line.includes("First line of reasoning"));
  assert.ok(!renderFrames(chat).join("\n").includes("Second paragraph with the full trace details."));
  clickLine(chat, (line) => line.includes("took"));
  clickLine(chat, (line) => line.includes("took"));
  assert.ok(renderFrames(chat).join("\n").includes("Second paragraph with the full trace details."));
});

test("thinkingOpen: toggling live updates untouched messages immediately", () => {
  resetState({ thinkingOpen: false });
  const chat = new Container();
  chat.addChild(new AssistantMessageComponent({
    role: "assistant",
    content: [{ type: "thinking", thinking: LONG_THOUGHT }, { type: "text", text: "Answer." }],
    stopReason: "stop",
  } as any));

  assert.ok(!renderFrames(chat).join("\n").includes("Second paragraph with the full trace details."));

  thinkingOpen.set(true);
  assert.ok(renderFrames(chat).join("\n").includes("Second paragraph with the full trace details."));

  thinkingOpen.set(false);
  assert.ok(!renderFrames(chat).join("\n").includes("Second paragraph with the full trace details."));
});

test("thinkingOpen: a folded tool group hides its thinking until opened", () => {
  resetState({ thinkingOpen: true, groupOpen: false, collapseTurns: "off" });
  const chat = new Container();
  chat.addChild(new AssistantMessageComponent({
    role: "assistant",
    content: [{ type: "thinking", thinking: LONG_THOUGHT }, { type: "toolCall", id: "b1", name: "bash", arguments: {} }],
    stopReason: "toolUse",
  } as any));
  chat.addChild(tool("bash", "b1", { command: "ls" }));
  chat.addChild(new AssistantMessageComponent({
    role: "assistant",
    content: [{ type: "thinking", thinking: "Second step thought.\n\nSecond step details." }, { type: "toolCall", id: "r1", name: "read", arguments: {} }],
    stopReason: "toolUse",
  } as any));
  chat.addChild(tool("read", "r1", { path: "/tmp/config.ts" }));

  const folded = renderFrames(chat).join("\n");
  assert.ok(folded.includes("2 calls"), folded);
  assert.ok(!folded.includes("/tmp/config.ts"), folded);
  assert.ok(!folded.includes("Second paragraph with the full trace details."), folded);
  assert.ok(!folded.includes("Second step details."), folded);

  // Opening the group reveals both thinking blocks open.
  clickLine(chat, (line) => line.includes("2 calls"));
  const opened = renderFrames(chat).join("\n");
  assert.ok(opened.includes("Second paragraph with the full trace details."), opened);
  assert.ok(opened.includes("Second step details."), opened);
});

test("thinkingOpen: a folded turn hides intermediate thinking, while final reply thinking can still be clicked to fold", () => {
  resetState({ thinkingOpen: true, groupOpen: false, collapseTurns: "afterRun", frameFinalReply: true });
  const store = new TurnStore();
  turnStore.set(store);

  const user = { role: "user", content: "Inspect it", timestamp: 1000 };
  const step1 = {
    role: "assistant",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    content: [{ type: "thinking", thinking: LONG_THOUGHT }, { type: "toolCall", id: "b1", name: "bash", arguments: {} }],
    stopReason: "toolUse",
    timestamp: 1100,
  };
  const step2 = {
    role: "assistant",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    content: [
      { type: "thinking", thinking: "Mid-turn thought.\n\nMid-turn details." },
      { type: "text", text: "Intermediate chatter that should stay folded." },
      { type: "toolCall", id: "r1", name: "read", arguments: {} },
    ],
    stopReason: "toolUse",
    timestamp: 1300,
  };
  const final = {
    role: "assistant",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    content: [
      { type: "thinking", thinking: "Final trace first paragraph with enough words to overflow the folded single-row preview.\n\nFinal trace unique tail." },
      { type: "text", text: "Final answer." },
    ],
    stopReason: "stop",
    timestamp: 1500,
  };

  store.begin(1000);
  store.note(user);
  store.note(step1);
  store.note(step2);
  store.note(final);
  store.settle(false, 1600);

  const chat = new Container();
  chat.addChild(new UserMessageComponent("Inspect it"));
  chat.addChild(new AssistantMessageComponent(step1 as any));
  chat.addChild(tool("bash", "b1", { command: "ls" }));
  chat.addChild(new AssistantMessageComponent(step2 as any));
  chat.addChild(tool("read", "r1", { path: "/tmp/a.ts" }));
  chat.addChild(new AssistantMessageComponent(final as any));

  const settled = renderFrames(chat).join("\n");
  assert.ok(settled.includes("took"), settled);
  // Intermediate thinking, tools, and prose stay hidden while the turn is folded.
  assert.ok(!settled.includes("Second paragraph with the full trace details."), settled);
  assert.ok(!settled.includes("Mid-turn details."), settled);
  assert.ok(!settled.includes("Intermediate chatter that should stay folded."), settled);
  assert.ok(!settled.includes("/tmp/a.ts"), settled);
  // Final reply and its thinking are visible.
  assert.ok(settled.includes("Final trace unique tail."), settled);
  assert.ok(settled.includes("Final answer."), settled);

  // Clicking the final reply's thinking inside the folded turn folds it, and the fold sticks across frames.
  clickLine(chat, (line) => line.includes("Final trace first paragraph"));
  const afterFold = renderFrames(chat).join("\n");
  assert.ok(!afterFold.includes("Final trace unique tail."), afterFold);
});

test("thinkingOpen: a live-folded running turn hides intermediate thinking until opened", () => {
  resetState({ thinkingOpen: true, groupOpen: false, collapseTurns: "live", frameFinalReply: true });
  const store = new TurnStore();
  turnStore.set(store);

  const user = { role: "user", content: "Inspect it", timestamp: 1000 };
  const step1 = {
    role: "assistant",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    content: [{ type: "thinking", thinking: LONG_THOUGHT }, { type: "toolCall", id: "b1", name: "bash", arguments: {} }],
    stopReason: "toolUse",
    timestamp: 1100,
  };
  const step2 = {
    role: "assistant",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    content: [
      { type: "thinking", thinking: "Live step first paragraph long enough to truncate cleanly in the preview row.\n\nLive step unique tail." },
      { type: "text", text: "Mid-run progress." },
      { type: "toolCall", id: "r1", name: "read", arguments: {} },
    ],
    stopReason: "toolUse",
    timestamp: 1200,
  };

  store.begin(1000);
  store.note(user);
  store.note(step1);
  store.note(step2);

  const chat = new Container();
  chat.addChild(new UserMessageComponent("Inspect it"));
  chat.addChild(new AssistantMessageComponent(step1 as any));
  chat.addChild(tool("bash", "b1", { command: "ls" }));
  chat.addChild(new AssistantMessageComponent(step2 as any));
  chat.addChild(tool("read", "r1", { path: "/tmp/a.ts" }));

  const foldedRunning = renderFrames(chat).join("\n");
  assert.ok(foldedRunning.includes("running"), foldedRunning);
  assert.ok(foldedRunning.includes("Mid-run progress."), foldedRunning);
  assert.ok(!foldedRunning.includes("Live step unique tail."), foldedRunning);
  assert.ok(!foldedRunning.includes("Second paragraph with the full trace details."), foldedRunning);

  // Opening the running turn shows the step's thinking open.
  clickLine(chat, (line) => line.includes("running"));
  const openedRunning = renderFrames(chat).join("\n");
  assert.ok(openedRunning.includes("Live step unique tail."), openedRunning);
});

test("thinkingOpen: toggling off folds untouched messages even when pi's hideThinkingBlock is true", () => {
  resetState({ thinkingOpen: true });
  const chat = new Container();
  chat.addChild(new AssistantMessageComponent({
    role: "assistant",
    content: [
      { type: "thinking", thinking: "Long first paragraph so the folded preview row truncates.\n\nUNIQUE_TAIL_HIDE_TRUE" },
      { type: "text", text: "Answer." },
    ],
    stopReason: "stop",
  } as any, true));

  assert.ok(renderFrames(chat).join("\n").includes("UNIQUE_TAIL_HIDE_TRUE"));
  thinkingOpen.set(false);
  assert.ok(!renderFrames(chat).join("\n").includes("UNIQUE_TAIL_HIDE_TRUE"));
  thinkingOpen.set(true);
  assert.ok(renderFrames(chat).join("\n").includes("UNIQUE_TAIL_HIDE_TRUE"));
});

test("thinkingOpen: default off seeds pi overrides so streaming thinking skips full Markdown renders", () => {
  resetState({ thinkingOpen: false });
  let mdRenders = 0;
  const origRender = Markdown.prototype.render;
  Markdown.prototype.render = function (w: number) {
    mdRenders++;
    return origRender.call(this, w);
  };
  try {
    const msg: any = { role: "assistant", content: [{ type: "thinking", thinking: "Step 0" }], stopReason: "stop" };
    const comp = new AssistantMessageComponent(msg, false);
    let txt = "";
    for (let i = 0; i < 30; i++) {
      txt += `\n\nParagraph ${i}: **bold** and \`code\` reasoning.`;
      msg.content = [{ type: "thinking", thinking: txt }];
      comp.updateContent(msg, true);
      comp.render(WIDTH);
    }
    assert.ok(mdRenders <= 4, `expected folded streaming thinking to skip Markdown renders, got ${mdRenders}`);
  } finally {
    Markdown.prototype.render = origRender;
  }
});

test("thinkingOpen: rebuilding hidden thinking on a tool-calling step does not inject OSC 133 markers", () => {
  resetState({ thinkingOpen: true, groupOpen: true });
  const comp = new AssistantMessageComponent({
    role: "assistant",
    content: [
      { type: "thinking", thinking: LONG_THOUGHT },
      { type: "text", text: "Checking." },
      { type: "toolCall", id: "b1", name: "bash", arguments: {} },
    ],
    stopReason: "toolUse",
  } as any, true);
  const raw = comp.render(WIDTH).join("\n");
  assert.ok(!raw.includes("\x1b]133;"), `tool-calling step should not emit OSC 133 markers: ${JSON.stringify(raw)}`);
});

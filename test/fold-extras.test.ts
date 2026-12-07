import assert from "node:assert/strict";
import { test } from "node:test";
import { InteractiveMode, initTheme } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text } from "@earendil-works/pi-tui";
import { visibleText } from "../src/draw/frame-draw.ts";
import { tidyEnabled } from "../src/live.ts";
import { getTheme } from "../src/theme-access.ts";
import { extraCounts, foldExtrasOptions, installFoldExtras, promptPatterns } from "../src/turns/turn-extras.ts";
import { TurnStore, turnFor, turnOptions, turnStore, TURN_ENTRY, type Turn } from "../src/turns/turn-state.ts";
import { hasProcess, summaryLine } from "../src/turns/turn-view.ts";

initTheme("dark");
const W = 80;

/**
 * pi's own shapes, as `InteractiveMode` builds them: a message is a blank, then its
 * component; a status row is a blank, then a `Text`. Tidy's hook wraps whatever pi adds.
 */
const proto: any = (InteractiveMode as any).prototype;
const realAdd = proto.addMessageToChat;
const realNotify = proto.showExtensionNotify;
proto.addMessageToChat = function (this: any, message: any) {
  this.chatContainer.addChild(new Spacer(1));
  this.chatContainer.addChild(new Text(`MESSAGE ${message.customType ?? message.role}`, 0, 0));
};
proto.showExtensionNotify = function (this: any, message: string) {
  this.chatContainer.addChild(new Spacer(1));
  this.chatContainer.addChild(new Text(message, 1, 0));
};
installFoldExtras();
test.after(() => { proto.addMessageToChat = realAdd; proto.showExtensionNotify = realNotify; });

const user = { role: "user", timestamp: 1000, content: "Check the build" };
const answer = { role: "assistant", provider: "openai", model: "test", timestamp: 1100, durationMs: 10, stopReason: "stop", content: [{ type: "text", text: "Done" }] };
const card = { role: "custom", customType: "background-task-notification", timestamp: 1200, content: "[bg completed] build", display: true };
const other = { role: "custom", customType: "my-card", timestamp: 1300, content: "keep me", display: true };
const goal = { role: "user", timestamp: 2000, content: "Continue the active /goal until it is complete" };

function setup(options: Partial<{ notices: boolean; messages: string[]; prompts: string[] }> = {}, collapse: "afterRun" | "off" = "afterRun") {
  tidyEnabled.set(true);
  turnStore.set(new TurnStore());
  turnOptions.set({ ...turnOptions.get(), collapseTurns: collapse, frameFinalReply: false, icons: false });
  foldExtrasOptions.set({ notices: options.notices ?? false, messages: options.messages ?? [], prompts: promptPatterns(options.prompts ?? []) });
  const mode = Object.create(proto);
  mode.chatContainer = new Container();
  return mode;
}

/** One run: your message, the answer, then whatever the test sends while it is still going. */
function run(mode: any, during: (store: TurnStore) => void): Turn {
  const store = turnStore.get();
  store.begin(900);
  for (const message of [user, answer]) { store.note(message as any, true); mode.addMessageToChat(message); }
  during(store);
  store.settle(false, 1500);
  return turnFor(answer as any)!;
}

const rows = (mode: any) => mode.chatContainer.children.flatMap((child: any) => child.render(W)).map(visibleText).join("\n");

test("a listed message folds into its run and is counted; other messages keep their box", () => {
  const mode = setup({ messages: ["background-task-notification"] });
  const turn = run(mode, (store) => {
    for (const message of [card, other]) { store.note(message as any, true); mode.addMessageToChat(message); }
  });
  assert.doesNotMatch(rows(mode), /background-task-notification/, "folded, the card draws nothing");
  assert.match(rows(mode), /MESSAGE my-card/, "a type nobody listed stays");
  assert.deepEqual(extraCounts(turn), { notices: 0, messages: 1, prompts: 0 });
  assert.match(visibleText(summaryLine(turn, getTheme()!, 200, false, 2000)), /1 message\b/);
  turn.open = true;
  assert.match(rows(mode), /│MESSAGE background-task-notification/, "open, it draws where it arrived, on the run's line");
});

test("an extension's prompt folds into the run it starts; your own message does not", () => {
  const mode = setup({ prompts: ["^Continue the active /goal"] });
  run(mode, () => {});
  const store = turnStore.get();
  store.begin(1900);
  store.note(goal as any, true); mode.addMessageToChat(goal);
  const reply = { ...answer, timestamp: 2100 };
  store.note(reply as any, true); mode.addMessageToChat(reply);
  store.settle(false, 2200);
  const turn = turnFor(goal as any)!;
  assert.equal(turn, turnFor(reply as any), "the prompt is the run's own start");
  const texts = mode.chatContainer.children.map((child: any) => child.render(W).map(visibleText).join("").trim());
  assert.equal(texts.filter((text: string) => text === "MESSAGE user").length, 1, "your own message stays, the prompt and its blank go");
  assert.equal(mode.chatContainer.children.filter((child: any) => child.render(W).length === 0).length, 2);
  assert.ok(hasProcess(turn), "a run holding a folded prompt gets the line that counts it");
  assert.match(visibleText(summaryLine(turn, getTheme()!, 200, false, 2300)), /1 prompt\b/);
});

test("an info notice folds into the run it arrived in, or the run that just ended; warnings stay", () => {
  const mode = setup({ notices: true });
  const turn = run(mode, () => { mode.showExtensionNotify("💾 Memory auto-reviewed and updated", "info"); });
  mode.showExtensionNotify("🧠 Session backfill complete", "info");
  mode.showExtensionNotify("dcg blocked a command", "warning");
  const text = rows(mode);
  assert.doesNotMatch(text, /Memory auto-reviewed|backfill/, "both notices fold, the late one into the run that ended");
  assert.match(text, /dcg blocked a command/, "a warning keeps its row");
  assert.equal(extraCounts(turn).notices, 2);
  assert.match(visibleText(summaryLine(turn, getTheme()!, 200, false, 2000)), /2 notices\b/);
  turn.open = true;
  assert.match(rows(mode), /Memory auto-reviewed/);
});

test("off by default, and with turn folding off nothing moves", () => {
  let mode = setup();
  run(mode, (store) => {
    store.note(card as any, true); mode.addMessageToChat(card);
    mode.showExtensionNotify("💾 saved", "info");
  });
  assert.match(rows(mode), /background-task-notification[\s\S]*saved/);
  mode = setup({ notices: true, messages: ["*"] }, "off");
  run(mode, (store) => {
    store.note(card as any, true); mode.addMessageToChat(card);
    mode.showExtensionNotify("💾 saved", "info");
  });
  assert.match(rows(mode), /background-task-notification[\s\S]*saved/);
});

test("a reloaded session's extension message joins the run of the message before it", () => {
  setup({ messages: ["*"] });
  const store = turnStore.get();
  store.restore([
    { type: "message", message: user },
    { type: "message", message: answer },
    { type: "custom_message", customType: "scheduled-task", content: "tick", timestamp: new Date(1234).toISOString() },
    { type: "custom", customType: TURN_ENTRY, data: { keys: ["user:1000::", "assistant:1100:openai:test"], startedAt: 900, endedAt: 1500, outcome: "completed" } },
  ]);
  const turn = turnFor(answer as any)!;
  assert.equal(turnFor({ role: "custom", timestamp: 1234 } as any), turn);
  assert.equal(extraCounts(turn).messages, 1);
});

test("a message an extension sends between runs folds into the run that just ended", () => {
  const mode = setup({ messages: ["background-task-notification"] });
  const turn = run(mode, () => {});
  turnStore.get().note(card as any, true); mode.addMessageToChat(card);
  assert.equal(turnFor(card as any), turn);
  assert.doesNotMatch(rows(mode), /background-task-notification/);
  assert.equal(extraCounts(turn).messages, 1);
  // pi draws a message sent while idle without any run noting it: drawing it is enough.
  const idle = { ...card, timestamp: 1600 };
  mode.addMessageToChat(idle);
  assert.equal(turnFor(idle as any), turn);
  assert.equal(extraCounts(turn).messages, 2);
  assert.doesNotMatch(rows(mode), /background-task-notification/);
});

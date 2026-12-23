import assert from "node:assert/strict";
import { test } from "node:test";
import { InteractiveMode, initTheme } from "@earendil-works/pi-coding-agent";
import { Container, Spacer, Text } from "@earendil-works/pi-tui";
import { visibleText } from "../src/draw/frame-draw.ts";
import { tidyEnabled } from "../src/live.ts";
import { getTheme } from "../src/theme-access.ts";
import { extraCounts, foldExtrasOptions, installFoldExtras, markActedAfter, promptPatterns, watchInput } from "../src/turns/turn-extras.ts";
import { restoreBranchTurns } from "../src/turns/turn-lifecycle.ts";
import { messageKey, TurnStore, turnFor, turnOptions, turnStore, TURN_ENTRY, type Turn } from "../src/turns/turn-state.ts";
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
/** Every render of a message's own component, in order: tool grouping reads boundaries from them. */
const drawn: string[] = [];
proto.addMessageToChat = function (this: any, message: any) {
  this.chatContainer.addChild(new Spacer(1));
  const text = new Text(`MESSAGE ${message.customType ?? message.role}`, 0, 0);
  const render = text.render.bind(text);
  text.render = (width: number) => { drawn.push(`MESSAGE ${message.customType ?? message.role}`); return render(width); };
  this.chatContainer.addChild(text);
};
proto.showExtensionNotify = function (this: any, message: string) {
  this.showStatus(message);
};
// pi's own `showStatus`: when the chat ends with the status row it added last, it rewrites
// that row in place instead of adding one.
const realStatus = proto.showStatus;
proto.showStatus = function (this: any, message: string) {
  const children = this.chatContainer.children;
  if (this.lastStatusText && children.at(-1) === this.lastStatusText && children.at(-2) === this.lastStatusSpacer) {
    this.lastStatusText.setText(message);
    return;
  }
  this.lastStatusSpacer = new Spacer(1);
  this.lastStatusText = new Text(message, 1, 0);
  this.chatContainer.addChild(this.lastStatusSpacer);
  this.chatContainer.addChild(this.lastStatusText);
};
installFoldExtras();
test.after(() => { proto.addMessageToChat = realAdd; proto.showExtensionNotify = realNotify; proto.showStatus = realStatus; });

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
  assert.match(rows(mode), /^MESSAGE background-task-notification/m, "open, a card after the reply draws plain, where it arrived");
});

test("open, only a row that arrived inside the run's process hangs on the run's line", () => {
  const mode = setup({ notices: true, messages: ["background-task-notification"] });
  const woke = { ...card, timestamp: 950 };
  const step = { ...answer, timestamp: 1050, stopReason: "toolUse", content: [{ type: "text", text: "Checking" }, { type: "toolCall", id: "r1", name: "read", arguments: {} }] };
  const inside = { ...card, timestamp: 1060, content: "[bg completed] inside" };
  const store = turnStore.get();
  store.begin(900);
  for (const message of [woke, step, inside, answer]) {
    store.note(message as any, true); mode.addMessageToChat(message);
    if (message === step) mode.showExtensionNotify("notice inside", "info");
  }
  store.settle(false, 1500);
  mode.showExtensionNotify("notice after", "info");
  const turn = turnFor(answer as any)!;
  turn.open = true;
  const text = rows(mode);
  assert.match(text, /│ ?notice inside[\s\S]*│MESSAGE background-task-notification/, "between the first step and the reply: on the line");
  assert.match(text, /^MESSAGE background-task-notification/m, "the message that woke the run: plain, above");
  assert.match(text, /^ ?notice after/m, "a notice after the reply: plain, below");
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
  mode = setup({ notices: true, messages: ["background-task-notification"] }, "off");
  run(mode, (store) => {
    store.note(card as any, true); mode.addMessageToChat(card);
    mode.showExtensionNotify("💾 saved", "info");
  });
  assert.match(rows(mode), /background-task-notification[\s\S]*saved/);
});

test("a reloaded session's extension message joins the run of the message before it", () => {
  setup({ messages: ["scheduled-task"] });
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

test("a folded notice gets a row of its own: it neither takes over pi's status row nor swallows pi's next one", () => {
  const mode = setup({ notices: true });
  const turn = run(mode, () => {
    mode.showStatus("Thinking level: high");
    mode.showExtensionNotify("💾 Memory auto-reviewed and updated", "info");
    mode.showStatus("Thinking level: low");
  });
  const text = rows(mode);
  assert.match(text, /Thinking level: high/, "pi's status row before the notice is not rewritten");
  assert.match(text, /Thinking level: low/, "pi's status row after the notice draws");
  assert.doesNotMatch(text, /Memory auto-reviewed/, "the notice folds");
  assert.equal(extraCounts(turn).notices, 1);
});

test("turning foldNotices off draws earlier notices again and stops counting them", () => {
  const mode = setup({ notices: true });
  const turn = run(mode, () => { mode.showExtensionNotify("💾 Memory auto-reviewed and updated", "info"); });
  assert.doesNotMatch(rows(mode), /Memory auto-reviewed/);
  foldExtrasOptions.set({ ...foldExtrasOptions.get(), notices: false });
  assert.match(rows(mode), /Memory auto-reviewed/, "the notice draws without a rebuild");
  assert.equal(extraCounts(turn).notices, 0);
  assert.doesNotMatch(visibleText(summaryLine(turn, getTheme()!, 200, false, 2000)), /notice/);
});

test("turning a message type off draws its earlier messages again", () => {
  const mode = setup({ messages: ["background-task-notification"] });
  const turn = run(mode, (store) => { store.note(card as any, true); mode.addMessageToChat(card); });
  assert.doesNotMatch(rows(mode), /background-task-notification/);
  foldExtrasOptions.set({ ...foldExtrasOptions.get(), messages: [] });
  assert.match(rows(mode), /MESSAGE background-task-notification/);
  assert.equal(extraCounts(turn).messages, 0);
});

test("a message pi does not draw (display: false) is not counted, live or reloaded", () => {
  setup({ messages: ["background-task-notification"] });
  const hidden = { ...card, timestamp: 1250, display: false };
  const store = turnStore.get();
  store.begin(900);
  for (const message of [user, answer, hidden]) store.note(message as any, true);
  store.settle(false, 1500);
  assert.equal(extraCounts(turnFor(answer as any)!).messages, 0);
  store.restore([
    { type: "message", message: user },
    { type: "message", message: answer },
    { type: "custom_message", customType: "background-task-notification", content: "x", display: false, timestamp: new Date(1234).toISOString() },
    { type: "custom", customType: TURN_ENTRY, data: { keys: ["user:1000::", "assistant:1100:openai:test"], startedAt: 900, endedAt: 1500, outcome: "completed" } },
  ]);
  assert.equal(extraCounts(turnFor(answer as any)!).messages, 0);
});

test("a listed message that names the call it reports on is left to that call", () => {
  setup({ messages: ["my-jobs"] });
  const report = { role: "custom", customType: "my-jobs", timestamp: 1260, content: "fixture build failed", display: true,
    details: { backgroundJob: { toolCallId: "call-1", id: "job-1", status: "failed", exitCode: 3 } } };
  const store = turnStore.get();
  store.begin(900);
  for (const message of [user, answer, report]) store.note(message as any, true);
  store.settle(false, 1500);
  assert.equal(extraCounts(turnFor(answer as any)!).messages, 0);
});

test("a folded prompt still runs its own render, so tool grouping sees the run's boundary", () => {
  const mode = setup({ prompts: ["^Continue the active /goal"] });
  run(mode, () => {});
  const store = turnStore.get();
  store.begin(1900);
  store.note(goal as any, true); mode.addMessageToChat(goal);
  store.settle(false, 2200);
  drawn.length = 0;
  assert.doesNotMatch(rows(mode), /MESSAGE user[\s\S]*MESSAGE user/, "folded, the prompt draws nothing");
  assert.equal(drawn.filter((row) => row === "MESSAGE user").length, 2, "both user messages rendered, the hidden prompt too");
});

test("an idle notice joins the run before it only until you press Enter", () => {
  let press: ((data: string) => undefined) | undefined;
  watchInput({ onTerminalInput: (handler) => { press = handler; return () => {}; } });
  const mode = setup({ notices: true });
  const turn = run(mode, () => {});
  mode.showExtensionNotify("💾 Memory auto-reviewed and updated", "info");
  press!("\r");
  mode.showExtensionNotify("pi-tidy: saved", "info");
  const text = rows(mode);
  assert.doesNotMatch(text, /Memory auto-reviewed/, "before Enter, it folds into the run that ended");
  assert.match(text, /pi-tidy: saved/, "after Enter, a command's feedback keeps its row");
  assert.equal(extraCounts(turn).notices, 1);
});

test("two notices in a row keep their own text, even when pi builds the rows later", () => {
  const mode = setup({ notices: false });
  // pi's real status row reads its text from the mode when it first draws.
  mode.showStatus = function (this: any, message: string) {
    this.lastStatusMessage = message;
    const row: any = new Text("", 1, 0);
    row.build = () => this.lastStatusMessage;
    const render = row.render.bind(row);
    row.render = (width: number) => { row.setText(row.build()); return render(width); };
    this.chatContainer.addChild(new Spacer(1));
    this.chatContainer.addChild(row);
  };
  mode.lastStatusMessage = "";
  foldExtrasOptions.set({ ...foldExtrasOptions.get(), notices: true });
  run(mode, () => {
    mode.showExtensionNotify("first notice", "info");
    mode.showExtensionNotify("second notice", "info");
  });
  turnFor(answer as any)!.open = true;
  const text = rows(mode);
  assert.match(text, /first notice/);
  assert.match(text, /second notice/);
});

test("on reload, the message that woke a run belongs to that run", () => {
  setup({ messages: ["background-task-notification"] });
  const woke = { ...card, timestamp: 1600 };
  const second = { ...answer, timestamp: 1700 };
  const store = turnStore.get();
  store.restore([
    { type: "message", message: user },
    { type: "message", message: answer },
    { type: "custom", customType: TURN_ENTRY, data: { keys: [messageKey(user as any), messageKey(answer as any)], startedAt: 900, endedAt: 1500, outcome: "completed" } },
    { type: "custom_message", customType: woke.customType, content: woke.content, display: true, timestamp: new Date(1600).toISOString() },
    { type: "message", message: second },
    { type: "custom", customType: TURN_ENTRY, data: { keys: [messageKey(woke as any), messageKey(second as any)], startedAt: 1550, endedAt: 1800, outcome: "completed" } },
  ]);
  assert.equal(extraCounts(turnFor(answer as any)!).messages, 0, "not the run before it");
  assert.equal(extraCounts(turnFor(second as any)!).messages, 1, "the run it woke");
});

test("on reload, drifted persist timestamps still attach waking and mid-run custom messages in place", () => {
  const mode = setup({ messages: ["background-task-notification"] });
  const idleAfterFirst = { ...card, timestamp: 1520, content: "[bg] idle" };
  const wokePersisted = { ...card, timestamp: 1620, content: "[bg] woke" };
  const step = { ...answer, timestamp: 1650, stopReason: "toolUse", content: [{ type: "text", text: "Checking" }, { type: "toolCall", id: "r1", name: "read", arguments: {} }] };
  const midPersisted = { ...card, timestamp: 1900, content: "[bg] mid" };
  const second = { ...answer, timestamp: 2000 };
  const store = turnStore.get();
  // Live keys record enqueue/creation times (1580, 1660) while JSONL entries carry later persist times (1620, 1900).
  store.restore([
    { type: "message", message: user },
    { type: "message", message: answer },
    { type: "custom", customType: TURN_ENTRY, data: { keys: [messageKey(user as any), messageKey(answer as any)], startedAt: 900, endedAt: 1500, outcome: "completed" } },
    { type: "custom_message", customType: card.customType, content: idleAfterFirst.content, display: true, timestamp: new Date(1520).toISOString() },
    { type: "custom_message", customType: card.customType, content: wokePersisted.content, display: true, timestamp: new Date(1620).toISOString() },
    { type: "message", message: step },
    { type: "custom_message", customType: card.customType, content: midPersisted.content, display: true, timestamp: new Date(1900).toISOString() },
    { type: "message", message: second },
    { type: "custom", customType: TURN_ENTRY, data: { keys: ["custom:1580::", messageKey(step as any), "custom:1660::", messageKey(second as any)], startedAt: 1585, endedAt: 2100, outcome: "completed" } },
  ]);
  const firstTurn = turnFor(answer as any)!;
  const secondTurn = turnFor(second as any)!;
  assert.equal(turnFor(idleAfterFirst as any), firstTurn, "idle card before second run started stays on first run");
  assert.equal(turnFor(wokePersisted as any), secondTurn, "waking card joins the run it woke despite timestamp drift");
  assert.equal(turnFor(midPersisted as any), secondTurn, "mid-run card joins the second run despite timestamp drift");
  assert.equal(extraCounts(firstTurn).messages, 1);
  assert.equal(extraCounts(secondTurn).messages, 2);
  // Check order inside secondTurn: waking sits before firstAssistant (no rail), mid sits between step and reply (on rail).
  const keys = [...secondTurn.messages.keys()];
  assert.ok(keys.indexOf(messageKey(wokePersisted as any)!) < keys.indexOf(secondTurn.firstAssistant!), `waking before first step: ${keys}`);
  assert.ok(keys.indexOf(messageKey(midPersisted as any)!) > keys.indexOf(secondTurn.firstAssistant!), `mid after first step: ${keys}`);
  assert.ok(keys.indexOf(messageKey(midPersisted as any)!) < keys.indexOf(secondTurn.final!), `mid before final reply: ${keys}`);
  // Replay UI addition: mid card gets the rail when opened, waking card draws plain above.
  mode.addMessageToChat(wokePersisted, { messageId: "m-woke" });
  mode.addMessageToChat(midPersisted, { messageId: "m-mid" });
  secondTurn.open = true;
  const text = rows(mode);
  assert.match(text, /^MESSAGE background-task-notification\s*$/m, text);
  assert.match(text, /^│MESSAGE background-task-notification\s*$/m, text);
});

test("resuming a branch marks its last turn as acted past, so startup notices do not fold into history", () => {
  const mode = setup({ notices: true });
  restoreBranchTurns({
    sessionManager: {
      getBranch: () => [
        { type: "message", message: user },
        { type: "message", message: answer },
        { type: "custom", customType: TURN_ENTRY, data: { keys: [messageKey(user as any), messageKey(answer as any)], startedAt: 900, endedAt: 1500, outcome: "completed" } },
      ],
    } as any,
  });
  const historical = turnFor(answer as any)!;
  mode.showExtensionNotify("Extension loaded", "info");
  assert.match(rows(mode), /Extension loaded/, "startup notice keeps its row");
  assert.equal(extraCounts(historical).notices, 0, "historical turn is not modified");
});

test("watchInput replaces its previous listener and shares actedAfter via liveSlot across reloads", () => {
  let unsubscribed = 0;
  let active: ((data: string) => undefined) | undefined;
  const ui = {
    onTerminalInput: (handler: (data: string) => undefined) => {
      active = handler;
      return () => { unsubscribed++; };
    },
  };
  watchInput(ui);
  watchInput(ui);
  assert.equal(unsubscribed, 1, "re-subscribing cleans up the previous listener");
  const mode = setup({ notices: true });
  const turn = run(mode, () => {});
  active!("\r");
  mode.showExtensionNotify("after enter", "info");
  assert.match(rows(mode), /after enter/);
  assert.equal(extraCounts(turn).notices, 0);
  markActedAfter(undefined);
});

test("a folded notice restores lastStatusMessage so an earlier lazy pi status row keeps its own text", () => {
  const mode = setup({ notices: false });
  mode.showStatus = function (this: any, message: string) {
    this.lastStatusMessage = message;
    const row: any = new Text("", 1, 0);
    row.build = () => this.lastStatusMessage;
    const render = row.render.bind(row);
    row.render = (width: number) => { row.setText(row.build()); return render(width); };
    this.chatContainer.addChild(new Spacer(1));
    this.chatContainer.addChild(row);
  };
  mode.lastStatusMessage = "";
  foldExtrasOptions.set({ ...foldExtrasOptions.get(), notices: true });
  run(mode, () => {
    mode.showStatus("Thinking level: high");
    mode.showExtensionNotify("💾 Memory saved", "info");
  });
  const text = rows(mode);
  assert.match(text, /Thinking level: high/, "pi status row retains its own text on lazy render");
  assert.doesNotMatch(text, /Memory saved/, "folded notice stays hidden");
});

test("when tidy is disabled, notice and message hooks pass through without side effects", () => {
  const mode = setup({ notices: true, messages: ["background-task-notification"] });
  const turn = run(mode, () => {});
  tidyEnabled.set(false);
  mode.showStatus("Thinking level: high");
  const prevStatusText = mode.lastStatusText;
  mode.showExtensionNotify("pi-tidy disabled notice", "info");
  // pi's native showStatus rewrites lastStatusText in place when tidy does not interfere.
  assert.equal(mode.lastStatusText, prevStatusText);
  assert.equal(extraCounts(turn).notices, 0);
  const idle = { ...card, timestamp: 1650 };
  mode.addMessageToChat(idle);
  assert.equal(turnFor(idle as any), undefined, "disabled tidy does not attach idle messages");
});


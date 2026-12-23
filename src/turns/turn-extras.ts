/**
 * Things other extensions put in the transcript that belong to a run but are not
 * its process: an info notice (`ctx.ui.notify`), a custom message such as a job's
 * completion card, and a prompt an extension sends as if you typed it (a goal's
 * continuation, a scheduled task firing). Each one draws as a box of its own, so
 * a folded run still leaves them standing in the transcript.
 *
 * `foldNotices`, `foldMessages` and `foldPrompts` hand them to the run they arrived
 * in: folded, the run draws nothing of them and its summary counts them
 * (`2 notices`); open, each draws where it arrived: inside the run's process on the run's
 * line, a row that woke the run above it, and a row after the reply below it. Only the screen changes —
 * the model reads every message as before. All three are off by default.
 *
 * The hook is pi's own: `addMessageToChat` for messages and `showExtensionNotify`
 * for notices, so pi's own status rows and every warning or error keep their rows.
 */

import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import { liveSlot, tidyEnabled } from "../live.ts";
import { reportsOnWork } from "../tools/launched-work.ts";
import { getTheme } from "../theme-access.ts";
import { folded, messageKey, turnFor, turnOptions, turnStore, type Turn, type TurnMessage } from "./turn-state.ts";
import { hasProcess, railRows, TURN_RAIL_CELLS } from "./turn-view.ts";

/** What folds into a run. Read live, so a changed setting needs no reload. */
export interface FoldExtrasOptions {
  /** Fold an extension's info notice into the run it arrived in. */
  notices: boolean;
  /** `customType`s whose messages fold into their run. */
  messages: string[];
  /** Patterns: a user message whose text matches one folds into its run. */
  prompts: RegExp[];
}

/** Set from `foldNotices`, `foldMessages` and `foldPrompts` in index.ts. */
export const foldExtrasOptions = liveSlot<FoldExtrasOptions>("fold-extras-options", { notices: false, messages: [], prompts: [] });

/** Patterns from settings; one that does not compile is left out rather than failing the load. */
export function promptPatterns(sources: readonly unknown[]): RegExp[] {
  return sources.flatMap((source) => {
    if (typeof source !== "string" || !source) return [];
    try { return [new RegExp(source)]; } catch { return []; }
  });
}

function userText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block: any) => (block?.type === "text" && typeof block.text === "string" ? block.text : "")).join("\n");
}

/**
 * What a message folds as, or undefined when it keeps its own row. A message pi
 * never draws (`display: false`) has no row to fold, and one that reports on work
 * a call launched already hangs under that call.
 */
export function extraKind(message: TurnMessage | undefined, options = foldExtrasOptions.get()): "message" | "prompt" | undefined {
  if (!message) return undefined;
  if (message.role === "custom") {
    const type = (message as any).customType;
    if (typeof type !== "string" || !options.messages.includes(type) || (message as any).display === false) return undefined;
    return reportsOnWork(message) ? undefined : "message";
  }
  if (message.role === "user" && options.prompts.length) {
    const text = userText(message.content).trimStart();
    return options.prompts.some((pattern) => pattern.test(text)) ? "prompt" : undefined;
  }
  return undefined;
}

/**
 * Runtime state shared across `/reload` module instances. Mutated in place so
 * Enter keypresses and notice counts do not bump `optionsRevision`.
 */
const extrasState = liveSlot<{
  notices: WeakMap<Turn, number>;
  /**
   * The run that had settled when you last pressed Enter (or when the branch was
   * restored). A notice that comes after a run ends belongs to it (a memory save,
   * a review), but not once you have done something else or resumed a session.
   */
  actedAfter?: Turn;
  unwatch?: () => void;
}>("fold-extras-state", { notices: new WeakMap<Turn, number>() });

/** Enter in any of its encodings: plain, and the kitty keyboard protocol's. */
const ENTER = /\r|\n|\x1b\[13(?:;\d+)?u/;

/** Mark a settled turn as already acted past so startup/resume/tree notices do not fold into it. */
export function markActedAfter(turn: Turn | undefined = turnStore.get().last): void {
  extrasState.get().actedAfter = turn;
}

/** Watch for Enter, so an idle notice stops joining the run before it. */
export function watchInput(ui: { onTerminalInput?(handler: (data: string) => undefined): () => void } | undefined): void {
  const state = extrasState.get();
  state.unwatch?.();
  state.unwatch = undefined;
  state.actedAfter = turnStore.get().last;
  if (typeof ui?.onTerminalInput === "function") {
    state.unwatch = ui.onTerminalInput((data) => {
      if (ENTER.test(data)) state.actedAfter = turnStore.get().last;
      return undefined;
    });
  }
}

/** How many of each the run holds; a folded summary line shows the ones it has. */
export function extraCounts(turn: Turn): { notices: number; messages: number; prompts: number } {
  let messages = 0;
  let prompts = 0;
  for (const message of turn.messages.values()) {
    const kind = extraKind(message);
    if (kind === "message") messages++;
    else if (kind === "prompt") prompts++;
  }
  // counted only while notices fold: turned off, they draw again
  return { notices: foldExtrasOptions.get().notices ? extrasState.get().notices.get(turn) ?? 0 : 0, messages, prompts };
}

/** Whether anything folded into the run: it then needs the summary line that counts it. */
export function hasExtras(turn: Turn): boolean {
  const counts = extraCounts(turn);
  return counts.notices + counts.messages + counts.prompts > 0;
}

const GATED = Symbol.for("pi-tidy:fold-extra");

const order = new WeakMap<Turn, { version: number | undefined; index: Map<string, number> }>();

/** Where a message sits among its run's messages, in the order they arrived. */
function indexIn(turn: Turn, key: string | undefined): number | undefined {
  if (key === undefined) return undefined;
  let cached = order.get(turn);
  if (!cached || cached.version !== turn.version || cached.index.size !== turn.messages.size) {
    cached = { version: turn.version, index: new Map([...turn.messages.keys()].map((each, i) => [each, i])) };
    order.set(turn, cached);
  }
  return cached.index.get(key);
}

/**
 * Whether a row that arrived after `arrived` of its run's messages sits inside the
 * open run's process: after its first step and not after its reply. A message that
 * woke the run comes before the summary line, and a row after the reply below it,
 * so neither belongs on the line.
 */
function insideProcess(turn: Turn, arrived: number): boolean {
  const first = indexIn(turn, turn.firstAssistant);
  if (first === undefined || arrived <= first) return false;
  const reply = indexIn(turn, turn.final);
  return reply === undefined || arrived <= reply;
}

/**
 * Draw nothing while the run that owns it is folded. Open, a row that arrived inside
 * the run's process hangs on the run's line with its calls; `arrived` is undefined for a
 * prompt, which starts the run and stays above it. `folds` is read on every render, so a
 * setting turned off in `/tidy settings` draws the row again without a rebuild. Wraps a
 * component once.
 */
function gate(child: any, owner: () => Turn | undefined, arrived: ((turn: Turn) => number | undefined) | undefined, folds: () => boolean): void {
  if (!child || typeof child.render !== "function" || child[GATED]) return;
  const render = child.render;
  child[GATED] = true;
  child.render = function (this: any, width: number) {
    if (tidyEnabled.get() && turnOptions.get().collapseTurns !== "off" && folds()) {
      const turn = owner();
      // Hidden, it still draws: a prompt's own render is where tool grouping sees the
      // boundary in front of the run's calls, and without it they join the run before.
      if (turn && folded(turn)) {
        render.call(this, width);
        return [];
      }
      const theme = getTheme();
      const at = turn && arrived?.(turn);
      if (turn && at !== undefined && theme && hasProcess(turn) && insideProcess(turn, at) && width > TURN_RAIL_CELLS + 1) {
        return railRows(render.call(this, width - TURN_RAIL_CELLS), theme);
      }
    }
    return render.call(this, width);
  };
}

/** pi builds a status row from its last status message on first draw and theme change: use this notice's own. */
function ownText(child: any, mode: any, message: string): void {
  if (!child || typeof child.build !== "function" || !("lastStatusMessage" in mode)) return;
  const build = child.build;
  child.build = function (this: any) {
    const latest = mode.lastStatusMessage;
    mode.lastStatusMessage = message;
    try { return build.call(this); } finally { mode.lastStatusMessage = latest; }
  };
}

/** pi's record of its last status row (`showStatus`), the one it rewrites in place. */
function forgetStatusRow(mode: any): void {
  if (!mode || typeof mode !== "object") return;
  if ("lastStatusText" in mode) mode.lastStatusText = undefined;
  if ("lastStatusSpacer" in mode) mode.lastStatusSpacer = undefined;
}

const MESSAGE_PATCH = Symbol.for("pi-tidy:fold-extras-message");
const NOTICE_PATCH = Symbol.for("pi-tidy:fold-extras-notice");

/** Installed once; the options are read live, so a reload with them off makes it a pass-through. */
export function installFoldExtras(): void {
  const proto = (InteractiveMode as any)?.prototype;
  const addMessage = proto?.addMessageToChat;
  if (typeof addMessage === "function" && !addMessage[MESSAGE_PATCH]) {
    const wrapped = function (this: any, message: any, options?: any) {
      const chat = this?.chatContainer;
      const before = Array.isArray(chat?.children) ? chat.children.length : -1;
      const result = addMessage.call(this, message, options);
      if (!tidyEnabled.get()) return result;
      // pi shows a message an extension sends while idle without a run, so it reaches no turn
      // on its own: it belongs to the run going on, or to the one that just ended. Skip
      // session-replay messages (`options.messageId`), which `TurnStore.restore` already placed.
      const kind = extraKind(message);
      const store = turnStore.get();
      const owner = store.current ?? store.last;
      if (kind === "message" && !turnFor(message) && !options?.messageId && owner) store.attach(owner, message);
      // The blank pi puts in front goes with the message, or a folded run keeps a hole.
      if (before >= 0 && kind) {
        const arrived = kind === "message" ? (turn: Turn) => indexIn(turn, messageKey(message)) : undefined;
        for (let i = before; i < chat.children.length; i++) gate(chat.children[i], () => turnFor(message), arrived, () => extraKind(message) === kind);
      }
      return result;
    };
    (wrapped as any)[MESSAGE_PATCH] = true;
    proto.addMessageToChat = wrapped;
  }
  const notify = proto?.showExtensionNotify;
  if (typeof notify === "function" && !notify[NOTICE_PATCH]) {
    const wrapped = function (this: any, message: string, type?: string) {
      const chat = this?.chatContainer;
      const options = foldExtrasOptions.get();
      const store = turnStore.get();
      const state = extrasState.get();
      const turn = store.current ?? (store.last !== state.actedAfter ? store.last : undefined);
      if (!tidyEnabled.get() || !options.notices || type === "error" || type === "warning" || !turn || !Array.isArray(chat?.children)) {
        return notify.call(this, message, type);
      }
      // pi rewrites its last status row in place when the chat ends with it, and builds
      // status rows lazily from `lastStatusMessage`. Forgetting the row before and after
      // gives this notice a row of its own, and restoring `lastStatusMessage` keeps an
      // earlier pi status row from picking up this notice's text on render or theme switch.
      forgetStatusRow(this);
      const before = chat.children.length;
      const hadLastMessage = "lastStatusMessage" in this;
      const previousMessage = hadLastMessage ? this.lastStatusMessage : undefined;
      let result: unknown;
      try {
        result = notify.call(this, message, type);
        for (let i = before; i < chat.children.length; i++) ownText(chat.children[i], this, message);
      } finally {
        forgetStatusRow(this);
        if (hadLastMessage) this.lastStatusMessage = previousMessage;
      }
      const arrived = turn.messages.size;
      for (let i = before; i < chat.children.length; i++) gate(chat.children[i], () => turn, () => arrived, () => foldExtrasOptions.get().notices);
      state.notices.set(turn, (state.notices.get(turn) ?? 0) + 1);
      turn.version = (turn.version ?? 0) + 1;
      return result;
    };
    (wrapped as any)[NOTICE_PATCH] = true;
    proto.showExtensionNotify = wrapped;
  }
}

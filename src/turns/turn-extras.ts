/**
 * Things other extensions put in the transcript that belong to a run but are not
 * its process: an info notice (`ctx.ui.notify`), a custom message such as a job's
 * completion card, and a prompt an extension sends as if you typed it (a goal's
 * continuation, a scheduled task firing). Each one draws as a box of its own, so
 * a folded run still leaves them standing in the transcript.
 *
 * `foldNotices`, `foldMessages` and `foldPrompts` hand them to the run they arrived
 * in: folded, the run draws nothing of them and its summary counts them
 * (`2 notices`); open, they draw where they always did. Only the screen changes —
 * the model reads every message as before. All three are off by default.
 *
 * The hook is pi's own: `addMessageToChat` for messages and `showExtensionNotify`
 * for notices, so pi's own status rows and every warning or error keep their rows.
 */

import { InteractiveMode } from "@earendil-works/pi-coding-agent";
import { liveSlot, tidyEnabled } from "../live.ts";
import { getTheme } from "../theme-access.ts";
import { folded, turnFor, turnOptions, turnStore, type Turn, type TurnMessage } from "./turn-state.ts";
import { hasProcess, railRows, TURN_RAIL_CELLS } from "./turn-view.ts";

export interface FoldExtrasOptions {
  notices: boolean;
  messages: string[];
  prompts: RegExp[];
}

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

export function extraKind(message: TurnMessage | undefined, options = foldExtrasOptions.get()): "message" | "prompt" | undefined {
  if (!message) return undefined;
  if (message.role === "custom") {
    const type = (message as any).customType;
    return typeof type === "string" && (options.messages.includes("*") || options.messages.includes(type)) ? "message" : undefined;
  }
  if (message.role === "user" && options.prompts.length) {
    const text = userText(message.content).trimStart();
    return options.prompts.some((pattern) => pattern.test(text)) ? "prompt" : undefined;
  }
  return undefined;
}

const notices = new WeakMap<Turn, number>();

export function extraCounts(turn: Turn): { notices: number; messages: number; prompts: number } {
  let messages = 0;
  let prompts = 0;
  for (const message of turn.messages.values()) {
    const kind = extraKind(message);
    if (kind === "message") messages++;
    else if (kind === "prompt") prompts++;
  }
  return { notices: notices.get(turn) ?? 0, messages, prompts };
}

export function hasExtras(turn: Turn): boolean {
  const counts = extraCounts(turn);
  return counts.notices + counts.messages + counts.prompts > 0;
}

const GATED = Symbol.for("pi-tidy:fold-extra");

/**
 * Draw nothing while the run that owns it is folded. Open, a notice or a message
 * hangs on the run's line with its calls; a prompt starts the run, so it stays above it.
 * Wraps a component once.
 */
function gate(child: any, owner: () => Turn | undefined, onRail: boolean): void {
  if (!child || typeof child.render !== "function" || child[GATED]) return;
  const render = child.render;
  child[GATED] = true;
  child.render = function (this: any, width: number) {
    if (tidyEnabled.get() && turnOptions.get().collapseTurns !== "off") {
      const turn = owner();
      if (turn && folded(turn)) return [];
      const theme = getTheme();
      if (onRail && turn && theme && hasProcess(turn) && width > TURN_RAIL_CELLS + 1) {
        return railRows(render.call(this, width - TURN_RAIL_CELLS), theme);
      }
    }
    return render.call(this, width);
  };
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
      // The blank pi puts in front goes with the message, or a folded run keeps a hole.
      // pi shows a message an extension sends while idle without a run, so it reaches no turn
      // on its own: it belongs to the run going on, or to the one that just ended.
      const kind = extraKind(message);
      const store = turnStore.get();
      const owner = store.current ?? store.last;
      if (kind === "message" && !turnFor(message) && owner) store.attach(owner, message);
      if (before >= 0 && kind) {
        for (let i = before; i < chat.children.length; i++) gate(chat.children[i], () => turnFor(message), kind === "message");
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
      const turn = store.current ?? store.last;
      if (!options.notices || type === "error" || type === "warning" || !turn || !Array.isArray(chat?.children)) {
        return notify.call(this, message, type);
      }
      const before = chat.children.length;
      const result = notify.call(this, message, type);
      // pi rewrites its last status row in place when two arrive in a row: that row is gated already.
      for (let i = before; i < chat.children.length; i++) gate(chat.children[i], () => turn, true);
      notices.set(turn, (notices.get(turn) ?? 0) + 1);
      turn.version = (turn.version ?? 0) + 1;
      return result;
    };
    (wrapped as any)[NOTICE_PATCH] = true;
    proto.showExtensionNotify = wrapped;
  }
}

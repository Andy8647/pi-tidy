/**
 * Isolated test for `CustomEntryComponent` discovery when tidy starts with
 * `frameMessages: false` and enables it later (via `/tidy settings` or
 * `/reload`). Its own file because `CustomEntryComponent.prototype` is shared
 * across tests in the same process.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { initTheme, InteractiveMode } from "@earendil-works/pi-coding-agent";
import { Box, Container, Text } from "@earendil-works/pi-tui";
import { patchContainerBoxes } from "../src/frame.ts";
import { chromeStyle } from "../src/live.ts";

initTheme("dark");

const BG_FILL_RE = /\x1b\[48;[0-9;]*m|\x1b\[(?:4[0-7]|10[0-7])m/;
const plainRow = (line: string) => line.replace(/\x1b\][^\x07]*\x07/g, "").replace(/\x1b\[[0-9;]*m/g, "");
const COLORS = { user: "border", custom: "warning" };

test("starting with frameMessages: false keeps CustomEntryComponent untouched, then live enable frames already-mounted entries", () => {
  chromeStyle.set("rail");
  patchContainerBoxes(COLORS, { icons: true, includeUser: false, enabled: false });

  const chatContainer = new Container();
  const mode: any = {
    chatContainer,
    outputPad: 1,
    toolOutputExpanded: false,
    session: {
      extensionRunner: {
        getEntryRenderer: (type: string) => {
          if (type === "hidden-entry") return () => undefined;
          if (type === "startup-entry") {
            return (_entry: any, _opts: any, theme: any) => {
              const box = new Box(1, 1, (text: string) => theme.bg("customMessageBg", text));
              box.addChild(new Text("startup summary (Ctrl+O to expand)"));
              return box;
            };
          }
          return undefined;
        },
      },
    },
  };

  // An invisible entry before the first visible one must not block prototype discovery.
  (InteractiveMode.prototype as any).addCustomEntryToChat.call(mode, {
    type: "custom",
    customType: "hidden-entry",
    data: {},
    id: "e0",
    parentId: null,
    timestamp: "2026-12-24T00:00:00Z",
  });
  assert.equal(chatContainer.children.length, 0);

  // Visible startup entry arrives while frameMessages is off.
  (InteractiveMode.prototype as any).addCustomEntryToChat.call(mode, {
    type: "custom",
    customType: "startup-entry",
    data: {},
    id: "e1",
    parentId: null,
    timestamp: "2026-12-24T00:00:00Z",
  });
  assert.equal(chatContainer.children.length, 1);

  const component = chatContainer.children[0] as any;
  const proto = Object.getPrototypeOf(component);
  assert.equal(proto.__toolboxFramed, undefined, "prototype stays unpatched while frameMessages is false");

  const nativeRows = component.render(60) as string[];
  assert.equal(nativeRows[0], "", "native Spacer(1) preserved");
  assert.ok(nativeRows.some((line) => BG_FILL_RE.test(line)), "native customMessageBg fill preserved");

  // Enabling frameMessages live (as `/tidy settings` or `/reload` does) patches the discovered prototype immediately.
  patchContainerBoxes(COLORS, { icons: true, includeUser: false, enabled: true });
  assert.equal(proto.__toolboxFramed, true, "discovered prototype patched once enabled");

  const railed = component.render(60) as string[];
  assert.equal(railed.length, 3, "framed as top rule + body + bottom rule");
  assert.match(plainRow(railed[0]!), /^── \u{f12e} ─+$/u, "rail top rule with custom glyph");
  assert.ok(plainRow(railed[1]!).includes("startup summary"), "entry content kept");
  assert.ok(!railed.some((line) => BG_FILL_RE.test(line)), "background fill stripped");

  // Turning frameMessages back off reverts live without restart.
  patchContainerBoxes(COLORS, { icons: true, includeUser: false, enabled: false });
  const reverted = component.render(60) as string[];
  assert.ok(reverted.some((line) => BG_FILL_RE.test(line)), "reverts to native fill when disabled again");
});

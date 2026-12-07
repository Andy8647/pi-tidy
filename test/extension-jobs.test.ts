/**
 * Background jobs from any extension: a start result may name its jobs in
 * `details.backgroundJobs`, and a custom message reports how one ended in
 * `details.backgroundJob`. Jobs are keyed by the starting call's `toolCallId`
 * plus `id`; there are no live events or lookups, so what the transcript says
 * is the whole state.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  connectJobs,
  type JobProvider,
  jobDetails,
  jobForTool,
  jobKey,
  jobReports,
  jobsForTool,
  noteJobMessage,
  registerNestedJobs,
  resetJobs,
  setJobOptions,
  toggleJobDetails,
} from "../src/tools/background-jobs.ts";

const start = (jobs: unknown, extra: object = {}) => ({
  toolCallId: "call-1",
  toolName: "bash",
  args: { command: "make" },
  isPartial: false,
  result: { isError: false, details: jobs === undefined ? {} : { backgroundJobs: jobs } },
  ...extra,
});
const job = (id: string, extra: object = {}) =>
  ({ id, name: `build ${id}`, startTime: 1_000, command: "make", cwd: "/work", ...extra });
const report = (backgroundJob: unknown, content: unknown = "Background job finished.") => ({
  customType: "background-job",
  content,
  details: { backgroundJob },
});
const ended = (id: string, extra: object = {}) => ({ toolCallId: "call-1", id, status: "done", exitCode: 0, ...extra });

test("a start result's backgroundJobs give the call a job row, and its report folds into it", () => {
  resetJobs();
  const row = jobForTool(start([job("bg1")]));
  assert.equal(row?.id, "bg1");
  assert.equal(row?.name, "build bg1");
  assert.equal(row?.status, "running");
  assert.equal(row?.startTime, 1_000);
  assert.equal(noteJobMessage(report(ended("bg1", { status: "failed", exitCode: 3, endTime: 9_000 }))), true);
  const after = jobForTool(start([job("bg1")]));
  assert.equal(after?.status, "failed");
  assert.equal(after?.exitCode, 3);
  assert.equal(after?.endTime, 9_000);
});

test("malformed starts and reports are ignored", () => {
  resetJobs();
  assert.equal(jobForTool(start([{ name: "no id", startTime: 1_000 }, null, "bg1"])), undefined);
  assert.equal(jobForTool(start([{ id: "bg1", name: "no start time" }])), undefined, "a declared job needs its start time");
  assert.equal(jobForTool(start(job("bg1"))), undefined, "backgroundJobs is a list");
  assert.equal(jobForTool(start([job("bg1")], { isPartial: true })), undefined, "a partial result has started nothing yet");
  const row = jobForTool(start([job("bg1")]))!;
  assert.equal(noteJobMessage(report(ended("bg1", { status: "running" }))), false, "a report says how a job ended");
  assert.equal(noteJobMessage(report(ended("bg1", { status: "exploded" }))), false);
  assert.equal(noteJobMessage(report({ id: "bg1", status: "done" })), false, "no toolCallId, no job");
  assert.equal(noteJobMessage(report(ended("bg1", { toolCallId: undefined, source: "jobs-ext" }))), false);
  assert.equal(noteJobMessage(report([ended("bg1")])), false, "one job per message");
  assert.equal(row.status, "running");
});

test("the same id from two calls is two jobs", () => {
  resetJobs();
  jobForTool(start([job("bg1")]));
  jobForTool(start([job("bg1")], { toolCallId: "call-2" }));
  noteJobMessage(report(ended("bg1", { toolCallId: "call-2" })));
  assert.equal(jobForTool(start([job("bg1")]))?.status, "running");
  assert.equal(jobForTool(start([job("bg1")], { toolCallId: "call-2" }))?.status, "done");
});

test("a call that starts two jobs owns both", () => {
  resetJobs();
  const tool = start([job("bg1"), job("bg2")]);
  assert.deepEqual(jobsForTool(tool).map((each) => each.id), ["bg1", "bg2"]);
  assert.equal(noteJobMessage(report(ended("bg1"))), true);
  assert.equal(noteJobMessage(report(ended("bg2", { status: "killed", exitCode: undefined, signal: "SIGTERM" }))), true);
  assert.deepEqual(jobsForTool(tool).map((each) => [each.status, each.exitCode, each.signal]), [["done", 0, undefined], ["killed", undefined, "SIGTERM"]]);
});

test("a report on a job its call never declared is taken in by that call's row", () => {
  resetJobs();
  let renders = 0;
  jobsForTool({ ...start(undefined, { toolCallId: "call-0" }), ui: { requestRender: () => renders++ } });
  const message = report(ended("bg1", { status: "failed", exitCode: 2, endTime: 4_000 }));
  assert.equal(noteJobMessage(message), false, "no row yet: the block is drawn");
  assert.equal(renders, 1, "and the next frame lets the call's row take it in");
  const [row] = jobsForTool(start(undefined));
  assert.deepEqual([row?.id, row?.status, row?.exitCode, row?.endTime], ["bg1", "failed", 2, 4_000]);
  assert.equal(noteJobMessage(message), true, "now the row shows it, so the block is hidden");
  assert.deepEqual(jobsForTool(start(undefined, { toolCallId: "call-3" })), [], "another call does not take it");
});

test("a report that arrives while its call is still streaming waits for the call's final result", () => {
  resetJobs();
  noteJobMessage(report(ended("quick")));
  assert.deepEqual(jobsForTool(start(undefined, { isPartial: true })), [], "a partial result may still declare it");
  assert.deepEqual(jobsForTool(start(undefined, { result: undefined })), [], "so may a call with no result yet");
  const row = jobForTool(start([job("quick")]));
  assert.deepEqual([row?.name, row?.startTime, row?.status], ["build quick", 1_000, "done"]);
});

test("a report that arrives before its declared start row is applied when the row appears", () => {
  resetJobs();
  assert.equal(noteJobMessage(report(ended("quick"))), false);
  noteJobMessage(report(ended("quick", { endTime: 4_000 })));
  noteJobMessage(report(ended("quick")));
  const row = jobForTool(start([job("quick")]));
  assert.equal(row?.status, "done");
  assert.equal(row?.name, "build quick", "the start still names it");
  assert.equal(row?.endTime, 4_000, "a later report that omits the end time keeps it");
});

test("an ended job stays ended", () => {
  resetJobs();
  jobForTool(start([job("bg1")]));
  noteJobMessage(report(ended("bg1")));
  noteJobMessage(report(ended("bg1", { status: "failed", exitCode: 1 })));
  assert.equal(jobForTool(start([job("bg1")]))?.status, "done");
});

test("a hidden report opens from the job's details, and is not repeated while its block is drawn", () => {
  resetJobs();
  const row = jobForTool(start([job("bg1")]))!;
  const text = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");
  assert.equal(noteJobMessage(report(ended("bg1"), [{ type: "text", text }])), true);
  toggleJobDetails(jobKey(row));
  const details = jobDetails(jobKey(row));
  assert.equal(details?.command, "make");
  assert.equal(details?.cwd, "/work");
  assert.deepEqual(details?.reports, text.split("\n"), "the whole report, not a tail");
  setJobOptions({ enabled: true, hideNotifications: false });
  try {
    assert.deepEqual(jobReports(row), [], "with notifications drawn, nothing repeats them");
    assert.equal(noteJobMessage(report(ended("bg1"))), false);
  } finally {
    setJobOptions({ enabled: true, hideNotifications: true });
  }
});

test("a report with an image keeps its block, and its row still takes the state", () => {
  resetJobs();
  const row = jobForTool(start([job("bg1")]))!;
  const message = report(ended("bg1", { status: "failed", exitCode: 1 }), [
    { type: "text", text: "screenshot of the page" },
    { type: "image", data: "AAAA", mimeType: "image/png" },
  ]);
  assert.equal(noteJobMessage(message), false);
  assert.equal(row.status, "failed");
  assert.deepEqual(jobReports(row), []);
});

test("a report is taken in once per message, so redrawing it asks for no frame", () => {
  resetJobs();
  let renders = 0;
  jobForTool({ ...start([job("bg1")]), ui: { requestRender: () => renders++ } });
  const message = report(ended("bg1"));
  noteJobMessage(message);
  const before = renders;
  for (let frame = 0; frame < 3; frame++) noteJobMessage(message);
  assert.equal(renders, before);
  assert.deepEqual(jobReports(jobForTool(start([job("bg1")]))!), ["Background job finished."]);
});

test("two reports on one job that disagree do not ask for a frame on every redraw", () => {
  resetJobs();
  let renders = 0;
  jobForTool({ ...start([job("bg1")]), ui: { requestRender: () => renders++ } });
  const first = report(ended("bg1"));
  const second = report(ended("bg1", { exitCode: 1, endTime: 9_000 }));
  noteJobMessage(first);
  noteJobMessage(second);
  const before = renders;
  for (let frame = 0; frame < 3; frame++) {
    noteJobMessage(first);
    noteJobMessage(second);
  }
  assert.equal(renders, before);
});

function host() {
  const handlers = new Map<string, Array<(event: any) => any>>();
  const pi = { on(name: string, handler: (event: any) => any) {
    handlers.set(name, [...(handlers.get(name) ?? []), handler]);
  } } as unknown as ExtensionAPI;
  registerNestedJobs(pi);
  return (name: string, event: any = {}) => {
    let result: any;
    for (const handler of handlers.get(name) ?? []) result = handler(event) ?? result;
    return result;
  };
}

test("a job started inside another tool is saved as it started and its report replays on resume", () => {
  resetJobs();
  const emit = host();
  emit("tool_result", {
    toolCallId: "outer/1", parentToolCallId: "outer", toolName: "bash", input: { command: "make" },
    isError: false, content: [], details: { backgroundJobs: [job("bg1")] },
  });
  const finished = report(ended("bg1", { toolCallId: "outer/1", status: "failed", exitCode: 3 }));
  noteJobMessage(finished);
  const saved = emit("tool_result", { toolCallId: "outer", toolName: "codemode", input: {}, content: [], details: {}, isError: false }).details;
  assert.equal(saved.tidyBackgroundJobs[0].status, "running", "saved as it started");
  resetJobs();
  const outer = { toolCallId: "outer", toolName: "codemode", isPartial: false, result: { details: saved } };
  const [restored] = jobsForTool(outer);
  assert.deepEqual([restored?.id, restored?.toolCallId, restored?.name], ["bg1", "outer/1", "build bg1"]);
  assert.equal(noteJobMessage(finished), true);
  assert.deepEqual([restored?.status, restored?.exitCode], ["failed", 3]);
});

test("one result can start jobs for pi-processes and for another extension", () => {
  resetJobs();
  const tool = {
    toolCallId: "call-1", toolName: "process", args: { action: "start" }, isPartial: false,
    result: { isError: false, details: { process: { id: "p1", name: "p1", status: "running", startTime: 1_000 }, backgroundJobs: [job("bg1")] } },
  };
  assert.deepEqual(jobsForTool(tool).map((each) => each.id).sort(), ["bg1", "p1"]);
});

test("a pi-processes notification is read by its own provider only", () => {
  resetJobs();
  jobForTool(start([job("bg1")]));
  const notice = {
    customType: "ad-process:notification",
    details: { kind: "success", processId: "p9", timestamp: 2_000, backgroundJob: ended("bg1") },
  };
  assert.equal(noteJobMessage(notice), false, "p9 has no row");
  assert.equal(jobForTool(start([job("bg1")]))?.status, "running", "and its backgroundJob field is not read");
});

test("a running job from another extension keeps the clock ticking", (t) => {
  resetJobs();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let renders = 0;
  jobForTool({ ...start([job("bg1", { startTime: Date.now() })]), ui: { requestRender: () => renders++ } });
  t.mock.timers.tick(1_000);
  assert.ok(renders > 0, "the spinner and elapsed time repaint");
  resetJobs();
});

test("a job's first state comes from the lookup of the provider that declared it", () => {
  const provider: JobProvider = {
    fromToolResult: (tool) => (tool.toolCallId === "call-1" ? { id: "bg1", toolCallId: "call-1", toolName: "bash", name: "build", status: "running" } : undefined),
    lookup: (_events, id) => (id === "bg1" ? { status: "done", exitCode: 0 } : null),
    fromMessage: () => undefined,
    subscribe: () => () => {},
  };
  resetJobs([provider]);
  connectJobs({ emit: () => {}, on: () => () => {} });
  const row = jobForTool(start(undefined));
  assert.equal(row?.status, "done");
  assert.equal(row?.exitCode, 0);
  connectJobs(undefined);
});

/**
 * Background jobs from any extension: a start result names its jobs in
 * `details.backgroundJobs`, a custom message reports on them in
 * `details.backgroundJob`. Jobs are keyed by `source` + `id`; there are no live
 * events or lookups, so what the transcript says is the whole state.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  connectJobs,
  extensionJobsProvider,
  jobDetails,
  jobForTool,
  jobKey,
  jobNotes,
  jobReports,
  jobsForTool,
  noteJobMessage,
  registerNestedJobs,
  resetJobs,
  setJobOptions,
  spinnerFrame,
  toggleJobDetails,
} from "../src/tools/background-jobs.ts";

const start = (jobs: unknown, extra: object = {}) => ({
  toolCallId: "call-1",
  toolName: "bash",
  args: { command: "make" },
  isPartial: false,
  result: { isError: false, details: { backgroundJobs: jobs } },
  ...extra,
});
const job = (id: string, source = "jobs-ext", extra: object = {}) =>
  ({ source, id, name: `build ${id}`, startTime: 1_000, command: "make", cwd: "/work", ...extra });
const report = (reports: unknown, content = "Background job finished.") => ({
  customType: "background-job",
  content,
  details: { backgroundJob: reports },
});

test("a start result's backgroundJobs give the call a job row, and its report folds into it", () => {
  resetJobs();
  const row = jobForTool(start([job("bg1")]));
  assert.equal(row?.id, "bg1");
  assert.equal(row?.name, "build bg1");
  assert.equal(row?.status, "running");
  assert.equal(noteJobMessage(report({ source: "jobs-ext", id: "bg1", status: "failed", exitCode: 3, endTime: 9_000 })), true);
  const ended = jobForTool(start([job("bg1")]));
  assert.equal(ended?.status, "failed");
  assert.equal(ended?.exitCode, 3);
  assert.equal(ended?.endTime, 9_000);
});

test("malformed starts and reports are ignored", () => {
  resetJobs();
  assert.equal(jobForTool(start([{ id: "no-source" }, { source: "jobs-ext" }, null, "bg1"])), undefined);
  assert.equal(jobForTool(start({ source: "jobs-ext", id: "not-a-list" })), undefined);
  assert.equal(jobForTool(start([job("bg1")], { isPartial: true })), undefined, "a partial result has started nothing yet");
  jobForTool(start([job("bg1")]));
  assert.equal(noteJobMessage(report({ source: "jobs-ext", id: "bg1", status: "exploded" })), true, "the job is still named");
  assert.equal(jobForTool(start([job("bg1")]))?.status, "running", "an unknown status changes nothing");
  assert.equal(noteJobMessage(report({ id: "bg1", status: "done" })), false, "no source, no job");
});

test("two sources with the same id are two jobs", () => {
  resetJobs();
  jobForTool(start([job("1", "first")]));
  jobForTool(start([job("1", "second")], { toolCallId: "call-2" }));
  noteJobMessage(report({ source: "second", id: "1", status: "done", exitCode: 0 }));
  assert.equal(jobForTool(start([job("1", "first")]))?.status, "running");
  assert.equal(jobForTool(start([job("1", "second")], { toolCallId: "call-2" }))?.status, "done");
});

test("a call that starts two jobs owns both; a message is hidden only when every job it names has a row", () => {
  resetJobs();
  const tool = start([job("bg1"), job("bg2")]);
  assert.deepEqual(jobsForTool(tool).map((each) => each.id), ["bg1", "bg2"]);
  assert.equal(noteJobMessage(report([
    { source: "jobs-ext", id: "bg1", status: "done", exitCode: 0 },
    { source: "jobs-ext", id: "bg2", status: "killed", signal: "SIGTERM" },
  ])), true);
  assert.deepEqual(jobsForTool(tool).map((each) => each.status), ["done", "killed"]);
  assert.equal(noteJobMessage(report([
    { source: "jobs-ext", id: "bg1", note: "still here" },
    { source: "jobs-ext", id: "bg9", status: "done" },
  ])), false, "bg9 has no row, so the message keeps its own block");
});

test("a report that arrives before the start row is applied when the row appears", () => {
  resetJobs();
  assert.equal(noteJobMessage(report({ source: "jobs-ext", id: "quick", status: "done", exitCode: 0 })), false);
  assert.equal(jobForTool(start([job("quick")]))?.status, "done");
});

test("ended jobs stay ended, and a lost job yields to a real answer", () => {
  resetJobs();
  jobForTool(start([job("bg1")]));
  noteJobMessage(report({ source: "jobs-ext", id: "bg1", status: "gone" }));
  noteJobMessage(report({ source: "jobs-ext", id: "bg1", status: "done", exitCode: 0 }));
  noteJobMessage(report({ source: "jobs-ext", id: "bg1", status: "running" }));
  assert.equal(jobForTool(start([job("bg1")]))?.status, "done");
});

test("a report's line lands under the row, and the hidden report opens from the row details", () => {
  resetJobs();
  const row = jobForTool(start([job("bg1")]))!;
  noteJobMessage(report({ source: "jobs-ext", id: "bg1", line: "\x1b[32mlistening\x1b[0m on :8000", at: 5_000 }, "Monitor bg1 event:\nlistening on :8000"));
  assert.deepEqual(row.notifications, [{ text: "listening on :8000", at: 5_000 }]);
  toggleJobDetails(jobKey(row));
  const details = jobDetails(jobKey(row));
  assert.equal(details?.command, "make");
  assert.equal(details?.cwd, "/work");
  assert.deepEqual(details?.reports, ["Monitor bg1 event:", "listening on :8000"]);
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

test("a start made inside another tool is kept with its source and restored on resume", () => {
  resetJobs();
  const emit = host();
  emit("tool_result", {
    toolCallId: "outer/1", parentToolCallId: "outer", toolName: "bash", input: { command: "make" },
    isError: false, content: [], details: { backgroundJobs: [job("bg1")] },
  });
  const saved = emit("tool_result", { toolCallId: "outer", toolName: "codemode", input: {}, content: [], details: {}, isError: false }).details;
  resetJobs();
  const outer = { toolCallId: "outer", toolName: "codemode", isPartial: false, result: { details: saved } };
  const [restored] = jobsForTool(outer);
  assert.equal(restored?.source, "jobs-ext");
  assert.equal(restored?.id, "bg1");
  assert.equal(noteJobMessage(report({ source: "jobs-ext", id: "bg1", status: "done", exitCode: 0 })), true);
  assert.equal(noteJobMessage(report({ source: "other-ext", id: "bg1", status: "done" })), false);
});

test("reports that arrive before the start row follow the same rules as reports after it", () => {
  resetJobs();
  noteJobMessage(report({ source: "jobs-ext", id: "early", status: "failed", exitCode: 2, endTime: 4_000 }));
  noteJobMessage(report({ source: "jobs-ext", id: "early", status: "running", note: "late line" }));
  const early = jobForTool(start([job("early")]));
  assert.equal(early?.status, "failed", "an ended job stays ended");
  assert.equal(early?.exitCode, 2);
  assert.equal(early?.endTime, 4_000, "a later report that omits a field keeps it");
  assert.equal(early?.note, "late line");
});

test("an id or source holding the key separator is not a job", () => {
  resetJobs();
  assert.equal(jobForTool(start([job("b\u0000c", "a")])), undefined);
  assert.equal(jobForTool(start([job("c", "a\u0000b")])), undefined);
});

test("one result can start jobs for pi-processes and for another extension", () => {
  resetJobs();
  const tool = {
    toolCallId: "call-1", toolName: "process", args: { action: "start" }, isPartial: false,
    result: { isError: false, details: { process: { id: "p1", name: "p1", status: "running", startTime: 1_000 }, backgroundJobs: [job("bg1")] } },
  };
  assert.deepEqual(jobsForTool(tool).map((each) => each.id).sort(), ["bg1", "p1"]);
});

test("a long report is readable in full from the row it was folded into", () => {
  resetJobs();
  const row = jobForTool(start([job("bg1")]))!;
  const text = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");
  assert.equal(noteJobMessage(report({ source: "jobs-ext", id: "bg1", status: "done", exitCode: 0 }, text)), true);
  toggleJobDetails(jobKey(row));
  assert.deepEqual(jobDetails(jobKey(row))?.reports, text.split("\n"));
});

test("a running job from another extension keeps the clock ticking", (t) => {
  resetJobs();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let renders = 0;
  jobForTool({ ...start([job("bg1", "jobs-ext", { startTime: Date.now() })]), ui: { requestRender: () => renders++ } });
  t.mock.timers.tick(1_000);
  assert.ok(renders > 0, "the spinner and elapsed time repaint");
  resetJobs();
});

test("reports that have been seen do not ask for another frame when they repaint", () => {
  resetJobs();
  let renders = 0;
  jobForTool({ ...start([job("bg1")]), ui: { requestRender: () => renders++ } });
  const first = report({ source: "jobs-ext", id: "bg1", note: "compiling" });
  const second = report({ source: "jobs-ext", id: "bg1", note: "linking" });
  noteJobMessage(first);
  noteJobMessage(second);
  const before = renders;
  for (let frame = 0; frame < 3; frame++) {
    noteJobMessage(first);
    noteJobMessage(second);
  }
  assert.equal(renders, before);
  assert.equal(jobForTool(start([job("bg1")]))?.note, "linking", "the later report wins");
});

test("a saved job whose id holds the key separator is not restored", () => {
  resetJobs();
  const saved = { tidyBackgroundJobs: [{ id: "a\u0000b", name: "x", status: "running" }] };
  assert.deepEqual(jobsForTool({ toolCallId: "outer", toolName: "codemode", isPartial: false, result: { details: saved } }), []);
});

test("a pi-processes id holding the key separator is not a job", () => {
  resetJobs();
  const tool = {
    toolCallId: "call-p", toolName: "process", args: { action: "start" }, isPartial: false,
    result: { isError: false, details: { process: { id: "a\u0000b", name: "x", status: "running", startTime: 1_000 } } },
  };
  assert.equal(jobForTool(tool), undefined);
  jobForTool(start([job("b", "a")]));
  assert.equal(noteJobMessage({
    customType: "ad-process:notification",
    details: { kind: "success", processId: "a\u0000b", timestamp: 2_000 },
  }), false);
  assert.equal(jobForTool(start([job("b", "a")]))?.status, "running", "the extension job a/b is untouched");
});

test("a message with several reports for one job applies them all, and only once", () => {
  resetJobs();
  let renders = 0;
  jobForTool({ ...start([job("bg1")]), ui: { requestRender: () => renders++ } });
  const message = report([
    { source: "jobs-ext", id: "bg1", note: "linking" },
    { source: "jobs-ext", id: "bg1", status: "failed", exitCode: 3 },
  ]);
  assert.equal(noteJobMessage(message), true);
  const row = jobForTool(start([job("bg1")]));
  assert.equal(row?.status, "failed");
  assert.equal(row?.exitCode, 3);
  assert.equal(row?.note, "linking");
  const before = renders;
  noteJobMessage(message);
  assert.equal(renders, before, "a redraw changes nothing");
});

test("a job without a start time stands still instead of turning forever", (t) => {
  resetJobs();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let renders = 0;
  const row = jobForTool({ ...start([job("bg1", "jobs-ext", { startTime: undefined })]), ui: { requestRender: () => renders++ } })!;
  assert.equal(spinnerFrame(row, 0), "●");
  t.mock.timers.tick(1_000);
  assert.equal(renders, 0, "no repaint a second");
  resetJobs();
});

test("a report that changes nothing on a finished row still asks for a frame to show its text", () => {
  resetJobs();
  let renders = 0;
  const row = jobForTool({ ...start([job("bg1")]), ui: { requestRender: () => renders++ } })!;
  noteJobMessage(report({ source: "jobs-ext", id: "bg1", status: "done", exitCode: 0 }, "finished"));
  const before = renders;
  assert.equal(noteJobMessage(report({ source: "jobs-ext", id: "bg1" }, "artifact at out/app")), true);
  assert.ok(renders > before);
  assert.deepEqual(jobReports(row), ["finished", "artifact at out/app"]);
});

test("a job that starts after an untimed one gets its spinner on time", (t) => {
  resetJobs();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
  let renders = 0;
  const ui = { requestRender: () => renders++ };
  jobForTool({ ...start([job("old", "jobs-ext", { startTime: undefined })]), ui });
  jobForTool({ ...start([job("new", "jobs-ext", { startTime: 100_000 })], { toolCallId: "call-2" }), ui });
  t.mock.timers.tick(1_000);
  assert.ok(renders > 0, "the young job repaints within a second");
  resetJobs();
});

test("report text is not repeated under the row while the message keeps its own block", () => {
  resetJobs();
  const row = jobForTool(start([job("bg1")]))!;
  const message = report([
    { source: "jobs-ext", id: "bg1", note: "half", line: "half way" },
    { source: "jobs-ext", id: "bg9", note: "other" },
  ], "two jobs\nhalf way");
  assert.equal(noteJobMessage(message), false);
  assert.deepEqual(jobReports(row), [], "bg9 has no row, so the block is drawn");
  assert.equal(row.note, "half", "the row still shows what the report says");
  assert.deepEqual(jobNotes(row), [], "but not its line, which the block shows");
  let renders = 0;
  jobForTool({ ...start([job("bg9")], { toolCallId: "call-9" }), ui: { requestRender: () => renders++ } });
  assert.ok(renders > 0, "bg9's row asks for the frame that hides the block");
  assert.equal(noteJobMessage(message), true);
  assert.deepEqual(jobReports(row), ["two jobs", "half way"], "the hidden block's text moves under the row");
  assert.deepEqual(jobNotes(row).map((note) => note.text), ["half way"], "and its line, once");
  noteJobMessage(message);
  assert.equal(jobNotes(row).length, 1);
  setJobOptions({ enabled: true, hideNotifications: false });
  toggleJobDetails(jobKey(row));
  assert.equal(jobDetails(jobKey(row))?.reports, undefined, "with notifications drawn, the details do not repeat them");
  setJobOptions({ enabled: true, hideNotifications: true });
});

test("a report drawn before its start row asks for a frame once the row takes it in", () => {
  resetJobs();
  assert.equal(noteJobMessage(report({ source: "jobs-ext", id: "quick", status: "done", exitCode: 0 })), false);
  let renders = 0;
  jobForTool({ ...start([job("quick")]), ui: { requestRender: () => renders++ } });
  assert.ok(renders > 0, "the next frame hides the block");
  assert.equal(noteJobMessage(report({ source: "jobs-ext", id: "quick", status: "done", exitCode: 0 })), true);
});

test("a nested job's early report is hidden once the outer call gives it a row", () => {
  resetJobs();
  const emit = host();
  emit("tool_result", {
    toolCallId: "outer/1", parentToolCallId: "outer", toolName: "bash", input: { command: "make" },
    isError: false, content: [], details: { backgroundJobs: [job("bg1")] },
  });
  const message = report({ source: "jobs-ext", id: "bg1", status: "done", exitCode: 0 }, "bg1 done");
  assert.equal(noteJobMessage(message), false);
  let renders = 0;
  const [row] = jobsForTool({ toolCallId: "outer", toolName: "codemode", isPartial: false, result: { details: {} }, ui: { requestRender: () => renders++ } });
  assert.ok(renders > 0, "the next frame hides the block");
  assert.equal(noteJobMessage(message), true, "and on that frame the block is hidden");
  assert.deepEqual(jobReports(row!), ["bg1 done"], "its text is under the job's row");
});

test("a refused status takes its exit details with it, before and after the row", () => {
  for (const early of [false, true]) {
    resetJobs();
    if (!early) jobForTool(start([job("bg1")]));
    noteJobMessage(report({ source: "jobs-ext", id: "bg1", status: "failed", exitCode: 3, endTime: 9_000 }));
    noteJobMessage(report({ source: "jobs-ext", id: "bg1", status: "done", exitCode: 0, endTime: 9_500, note: "cleaned up" }));
    const row = jobForTool(start([job("bg1")]));
    assert.equal(row?.status, "failed", `early: ${early}`);
    assert.equal(row?.exitCode, 3, `early: ${early}`);
    assert.equal(row?.endTime, 9_000, `early: ${early}`);
    assert.equal(row?.note, "cleaned up", `the rest of the report still applies (early: ${early})`);
  }
});

test("a report with an image keeps its block, and its text is not repeated under the row", () => {
  resetJobs();
  const row = jobForTool(start([job("bg1")]))!;
  const message = {
    customType: "background-job",
    content: [{ type: "text", text: "screenshot of the page" }, { type: "image", data: "AAAA", mimeType: "image/png" }],
    details: { backgroundJob: { source: "jobs-ext", id: "bg1", status: "done", exitCode: 0, line: "captured" } },
  };
  assert.equal(noteJobMessage(message), false);
  assert.equal(row.status, "done", "the row still takes the report's state");
  assert.deepEqual(jobReports(row), []);
  assert.deepEqual(jobNotes(row).map((note) => note.text), ["captured"], "a line the block does not show goes under the row");
  noteJobMessage(message);
  assert.equal(jobNotes(row).length, 1);
});

test("an empty report that changes nothing asks for no frame", () => {
  resetJobs();
  let renders = 0;
  jobForTool({ ...start([job("bg1")]), ui: { requestRender: () => renders++ } });
  const before = renders;
  assert.equal(noteJobMessage(report({ source: "jobs-ext", id: "bg1" }, "")), true);
  assert.equal(renders, before);
});

test("a restored nested job replays its reports to the state they left live", () => {
  resetJobs();
  const emit = host();
  emit("tool_result", {
    toolCallId: "outer/1", parentToolCallId: "outer", toolName: "bash", input: { command: "make" },
    isError: false, content: [], details: { backgroundJobs: [job("bg1")] },
  });
  const reports = () => [
    report({ source: "jobs-ext", id: "bg1", endTime: 8_000 }, "a"),
    report({ source: "jobs-ext", id: "bg1", status: "gone", endTime: 9_000 }, "b"),
    report({ source: "jobs-ext", id: "bg1", status: "failed", exitCode: 3 }, "c"),
  ];
  for (const message of reports()) noteJobMessage(message);
  const saved = emit("tool_result", { toolCallId: "outer", toolName: "codemode", input: {}, content: [], details: {}, isError: false }).details;
  const outer = { toolCallId: "outer", toolName: "codemode", isPartial: false, result: { details: saved } };
  const live = { ...jobsForTool(outer)[0] };
  resetJobs();
  const [restored] = jobsForTool(outer);
  for (const message of reports()) noteJobMessage(message);
  assert.deepEqual(
    { status: restored?.status, exitCode: restored?.exitCode, endTime: restored?.endTime },
    { status: live.status, exitCode: live.exitCode, endTime: live.endTime },
  );
});

test("a job is looked up through the provider that read its start", () => {
  const asked: string[] = [];
  const custom = {
    ...extensionJobsProvider,
    lookup(_events: unknown, id: string) {
      asked.push(id);
      return { status: "done" as const, exitCode: 0 };
    },
    subscribe: () => () => {},
  };
  resetJobs([custom]);
  connectJobs({ on: () => () => {}, emit: () => {} } as any);
  const row = jobForTool(start([job("bg1")]));
  assert.deepEqual(asked, ["bg1"]);
  assert.equal(row?.status, "done");
  connectJobs(undefined);
  resetJobs();
});

test("a pi-processes notification is read by its own provider only", () => {
  resetJobs();
  jobForTool(start([job("bg1")]));
  const notice = {
    customType: "ad-process:notification",
    details: { kind: "success", processId: "p9", timestamp: 2_000, backgroundJob: { source: "jobs-ext", id: "bg1", status: "done" } },
  };
  assert.equal(noteJobMessage(notice), false, "p9 has no row");
  assert.equal(jobForTool(start([job("bg1")]))?.status, "running", "and its backgroundJob field is not read");
});

test("a line already under the row does not come back when its report folds late", () => {
  resetJobs();
  const row = jobForTool(start([job("a")]))!;
  const older = report([{ source: "jobs-ext", id: "a", line: "early line", at: 1_000 }, { source: "jobs-ext", id: "b" }], "older report");
  noteJobMessage(older);
  for (let i = 0; i < 10; i++) noteJobMessage(report({ source: "jobs-ext", id: "a", line: `newer ${i}`, at: 2_000 + i }, `r${i}`));
  jobForTool(start([job("b")], { toolCallId: "call-b" }));
  assert.equal(noteJobMessage(older), true);
  assert.deepEqual(jobNotes(row).map((note) => note.text), Array.from({ length: 10 }, (_, i) => `newer ${i}`));
});

test("a line the drawn block holds is recognised whatever its spacing", () => {
  resetJobs();
  const row = jobForTool(start([job("a")]))!;
  noteJobMessage(report([{ source: "jobs-ext", id: "a", line: "READY  on port 8000" }, { source: "jobs-ext", id: "b" }], "READY  on port 8000"));
  assert.deepEqual(jobNotes(row), [], "the block shows it, so the row does not");
});

test("early pi-processes notifications replay in order after the row's live lookup", () => {
  resetJobs();
  const handlers = new Map<string, (payload: unknown) => void>();
  connectJobs({
    on: (name: string, handler: (payload: unknown) => void) => {
      handlers.set(name, handler);
      return () => {};
    },
    emit: (name: string, payload: any) => {
      if (name === "processes:request:get") payload.reply({ id: "p1", name: "p1", status: "exited", success: false, startTime: 1_000 });
    },
  } as any);
  const notify = handlers.get("processes:notification")!;
  notify({ kind: "success", processId: "p1", timestamp: 2_000 });
  notify({ kind: "failure", processId: "p1", timestamp: 3_000, exitCode: 3 });
  const row = jobForTool({
    toolCallId: "call-p", toolName: "process", args: { action: "start" }, isPartial: false,
    result: { isError: false, details: { process: { id: "p1", name: "p1", status: "running", startTime: 1_000 } } },
  });
  assert.equal(row?.status, "failed");
  assert.equal(row?.exitCode, 3);
  assert.equal(row?.endTime, 3_000);
  connectJobs(undefined);
  resetJobs();
});

test("a line is held by the drawn block only when the block shows it as a line", () => {
  resetJobs();
  const row = jobForTool(start([job("a")]))!;
  const message = {
    customType: "background-job",
    content: [{ type: "text", text: "BROKEN" }, { type: "image", data: "AAAA", mimeType: "image/png" }],
    details: { backgroundJob: { source: "jobs-ext", id: "a", line: "OK" } },
  };
  noteJobMessage(message);
  assert.deepEqual(jobNotes(row).map((note) => note.text), ["OK"]);
});

test("a later pi-processes notification without a timestamp leaves the live end time", () => {
  resetJobs();
  const handlers = new Map<string, (payload: unknown) => void>();
  connectJobs({
    on: (name: string, handler: (payload: unknown) => void) => {
      handlers.set(name, handler);
      return () => {};
    },
    emit: (name: string, payload: any) => {
      if (name === "processes:request:get") payload.reply({ id: "p2", name: "p2", status: "exited", success: false, startTime: 1_000, endTime: 5_000 });
    },
  } as any);
  const notify = handlers.get("processes:notification")!;
  notify({ kind: "success", processId: "p2", timestamp: 2_000 });
  notify({ kind: "failure", processId: "p2", exitCode: 3 });
  const row = jobForTool({
    toolCallId: "call-p2", toolName: "process", args: { action: "start" }, isPartial: false,
    result: { isError: false, details: { process: { id: "p2", name: "p2", status: "running", startTime: 1_000 } } },
  });
  assert.equal(row?.status, "failed");
  assert.equal(row?.endTime, 5_000);
  connectJobs(undefined);
  resetJobs();
});

test("a long line is not held by a block line that only starts with it", () => {
  resetJobs();
  const row = jobForTool(start([job("a")]))!;
  const long = "x".repeat(120);
  const message = {
    customType: "background-job",
    content: [{ type: "text", text: `${long} trailing text` }, { type: "image", data: "AAAA", mimeType: "image/png" }],
    details: { backgroundJob: { source: "jobs-ext", id: "a", line: long } },
  };
  noteJobMessage(message);
  assert.deepEqual(jobNotes(row).map((note) => note.text), [long]);
});

test("a line over the length cap is held by a block line equal to it", () => {
  resetJobs();
  const row = jobForTool(start([job("a")]))!;
  const long = "y".repeat(121);
  const message = {
    customType: "background-job",
    content: [{ type: "text", text: long }, { type: "image", data: "AAAA", mimeType: "image/png" }],
    details: { backgroundJob: { source: "jobs-ext", id: "a", line: long } },
  };
  noteJobMessage(message);
  assert.deepEqual(jobNotes(row), [], "the block shows it, so the row does not");
});

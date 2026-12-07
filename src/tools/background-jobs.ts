/**
 * Background jobs: work a tool call started that outlives the call — a dev
 * server, a test watcher. The call itself finishes in milliseconds, so to pi
 * (and to the grouping) it is done; the job's real state lives in whichever
 * extension runs it.
 *
 * pi has no notion of these, so each such extension gets a small provider
 * here. A provider says which tool results start a job, which messages report
 * on one, and where live updates come from. pi-processes is the first; any
 * other extension can use the second by filling two `details` fields (see
 * `extensionJobsProvider`). If a provider's protocol stops matching (renamed
 * fields, different events) it simply finds no jobs, and rows render the way
 * they did before.
 *
 * State is derived, not persisted: a job is seeded from its start call's
 * result, corrected by the extension's live answer, and — when a session is
 * reloaded — rebuilt from the notification messages the extension persisted.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { liveSlot } from "../live.ts";

export type JobStatus = "running" | "done" | "failed" | "killed" | "gone";

export interface JobState {
  id: string;
  /**
   * Set for another extension's job: the call that started it. With `id` it
   * is the job's key, so two calls can both start a `bg1`.
   */
  toolCallId?: string;
  /** The tool that started another extension's job, to label its own row. */
  toolName?: string;
  command?: string;
  cwd?: string;
  name: string;
  status: JobStatus;
  /** Epoch ms. */
  startTime?: number;
  endTime?: number;
  exitCode?: number | null;
  signal?: string;
  /** The latest thing worth surfacing, e.g. `READY matched`. */
  note?: string;
  /** What the job reported, oldest first: the rows under its own row. */
  notifications?: JobNotification[];
}

/** One thing a job told the session about itself — a matched log line, today. */
export interface JobNotification {
  /** One line, already stripped of what a terminal would obey. */
  text: string;
  /** Epoch ms, so the same report arriving twice (live event and its message) lands once. */
  at?: number;
}

export interface JobDetails {
  command?: string;
  cwd?: string;
  /** Undefined means unavailable; an empty array means no output yet. */
  logs?: Array<{ type: "stdout" | "stderr"; text: string }>;
  /** Another extension's job: the text of its reports that are no longer drawn. */
  reports?: string[];
}

export interface EventBusLike {
  emit(channel: string, data: unknown): void;
  on(channel: string, handler: (data: unknown) => void): () => void;
}

export interface ToolSnapshot {
  toolCallId?: string;
  toolName: string;
  args?: unknown;
  isPartial: boolean;
  result?: { isError?: boolean; details?: unknown };
}

export interface MessageSnapshot {
  customType?: unknown;
  content?: unknown;
  details?: unknown;
}

/** A message's report on one job; `toolCallId` is set for another extension's job. */
export interface JobHit {
  id: string;
  toolCallId?: string;
  patch: Partial<JobState>;
}

/** The store's key for a job: its id, prefixed by its call for another extension's job. */
export function jobKey(job: { id: string; toolCallId?: string }): string {
  return job.toolCallId === undefined ? job.id : `${job.toolCallId}\u0000${job.id}`;
}

export interface JobProvider {
  /** The job(s) a finished call started, as of its result. */
  fromToolResult(tool: ToolSnapshot): JobState | JobState[] | undefined;
  /** Ask the extension for the job's live state; `null` = it doesn't know it. */
  lookup(events: EventBusLike, id: string): Partial<JobState> | null | undefined;
  /** A message reporting on a job: which one, and what it says. */
  fromMessage(message: MessageSnapshot): JobHit | undefined;
  /** Live updates. Returns the unsubscribe. */
  subscribe(events: EventBusLike, update: (id: string, patch: Partial<JobState>) => void): () => void;
}

// ─────────────────────────────────────────────────────────────────────────────
// pi-processes (@aliou/pi-processes)
// ─────────────────────────────────────────────────────────────────────────────

interface ProcessInfoLike {
  id?: unknown;
  name?: unknown;
  command?: unknown;
  cwd?: unknown;
  status?: unknown;
  startTime?: unknown;
  endTime?: unknown;
  exitCode?: unknown;
  success?: unknown;
  endReason?: unknown;
  signal?: { name?: unknown } | null;
  errorMessage?: unknown;
}

const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const str = (value: unknown) => (typeof value === "string" && value ? value : undefined);

/**
 * A raw log line on its way into a row. Matched text is whatever the process
 * printed, so it can carry colours and control sequences a terminal obeys.
 */
function plainLine(value: string): string {
  return value
    .replace(/\x1b(?:\[[0-9;:?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?)/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

/** pi-processes' `ProcessInfo` → our state. */
function fromProcessInfo(info: ProcessInfoLike): Partial<JobState> {
  const live = info.status === "running" || info.status === "terminating" || info.status === "terminate_timeout";
  const status: JobStatus = live
    ? "running"
    : info.status === "killed" || info.endReason === "signal"
      ? "killed"
      : info.success === true
        ? "done"
        : "failed";
  const patch: Partial<JobState> = { status, startTime: num(info.startTime) };
  if (!live) {
    patch.endTime = num(info.endTime);
    patch.exitCode = num(info.exitCode) ?? null;
    patch.signal = str(info.signal?.name);
    if (status === "failed" && info.endReason !== "exit") patch.note = str(info.errorMessage) ?? str(info.endReason);
  }
  return patch;
}

const PROCESS_NOTIFICATION = "ad-process:notification";

/** A notification payload (live event or persisted message details) → a patch. */
function fromProcessNotification(details: unknown): { id: string; patch: Partial<JobState> } | undefined {
  const d = details as {
    kind?: unknown;
    processId?: unknown;
    timestamp?: unknown;
    exitCode?: unknown;
    signal?: { name?: unknown } | null;
    logMatch?: { pattern?: unknown; line?: unknown; stream?: unknown };
  };
  const id = str(d?.processId);
  if (!id) return undefined;
  const endTime = num(d.timestamp);
  switch (d.kind) {
    case "success":
      return { id, patch: { status: "done", endTime, exitCode: num(d.exitCode) ?? 0 } };
    case "failure":
    case "crash":
      return { id, patch: { status: "failed", endTime, exitCode: num(d.exitCode) ?? null } };
    case "killed":
      return { id, patch: { status: "killed", endTime, signal: str(d.signal?.name) } };
    case "log_match": {
      const pattern = str(d.logMatch?.pattern);
      if (!pattern) return undefined;
      // The pattern is what the row carries; the matched line is the part the
      // row cannot hold, and the reason the notifications get rows of their own.
      const line = plainLine(str(d.logMatch?.line) ?? "");
      const stream = str(d.logMatch?.stream) === "stderr" ? "stderr" : "stdout";
      return line
        ? { id, patch: { note: `${pattern} matched`, notifications: [{ text: `matched ${stream}: ${line}`, at: endTime }] } }
        : { id, patch: { note: `${pattern} matched` } };
    }
    default:
      return undefined;
  }
}

export const piProcessesProvider = {
  fromToolResult(tool) {
    if (tool.toolName !== "process" || tool.isPartial || tool.result?.isError) return undefined;
    if ((tool.args as { action?: unknown } | undefined)?.action !== "start") return undefined;
    const process = (tool.result?.details as { process?: ProcessInfoLike } | undefined)?.process;
    const id = str(process?.id);
    if (!process || !id) return undefined;
    return { id, name: str(process.name) ?? id, status: "running", ...fromProcessInfo(process) };
  },
  lookup(events, id) {
    let reply: ProcessInfoLike | null | undefined;
    events.emit("processes:request:get", {
      id,
      reply: (info: ProcessInfoLike | null | undefined) => {
        reply = info ?? null;
      },
    });
    if (reply === undefined) return undefined; // nobody answered: pi-processes isn't loaded
    return reply ? fromProcessInfo(reply) : null;
  },
  fromMessage(message) {
    return message.customType === PROCESS_NOTIFICATION ? fromProcessNotification(message.details) : undefined;
  },
  subscribe(events, update) {
    const off = [
      events.on("processes:ended", (info) => {
        const id = str((info as ProcessInfoLike)?.id);
        if (id) update(id, fromProcessInfo(info as ProcessInfoLike));
      }),
      events.on("processes:notification", (payload) => {
        const hit = fromProcessNotification(payload);
        if (hit) update(hit.id, hit.patch);
      }),
    ];
    return () => {
      for (const dispose of off) dispose();
    };
  },
} satisfies JobProvider;

// ─────────────────────────────────────────────────────────────────────────────
// Any other extension: two details fields
// ─────────────────────────────────────────────────────────────────────────────

const ENDED: readonly JobStatus[] = ["done", "failed", "killed"];

/** One entry of `details.backgroundJobs`: `{ id, name?, startTime, command?, cwd? }`. */
function fromStartEntry(entry: unknown, tool: ToolSnapshot): JobState | undefined {
  const e = entry as { id?: unknown; name?: unknown; startTime?: unknown; command?: unknown; cwd?: unknown } | null;
  const id = str(e?.id);
  const startTime = num(e?.startTime);
  // Without a start time a running row would never age out of its reveal delay.
  if (!e || !id || startTime === undefined || !tool.toolCallId) return undefined;
  return {
    id,
    toolCallId: tool.toolCallId,
    toolName: tool.toolName,
    name: plainLine(str(e.name) ?? id) || id,
    status: "running",
    startTime,
    command: str(e.command),
    cwd: str(e.cwd),
  };
}

/** `details.backgroundJob`: `{ toolCallId, id, status, exitCode?, signal?, endTime? }`. */
function fromReport(details: unknown): JobHit | undefined {
  const e = (details as { backgroundJob?: unknown } | undefined)?.backgroundJob as {
    toolCallId?: unknown; id?: unknown; status?: unknown; exitCode?: unknown; signal?: unknown; endTime?: unknown;
  } | null | undefined;
  const toolCallId = str(e?.toolCallId);
  const id = str(e?.id);
  if (!e || !toolCallId || !id || !ENDED.includes(e.status as JobStatus)) return undefined;
  const patch: Partial<JobState> = { status: e.status as JobStatus };
  // An omitted field must not erase one an earlier report gave, even merged early.
  if (num(e.endTime) !== undefined) patch.endTime = num(e.endTime);
  if (e.exitCode === null || num(e.exitCode) !== undefined) patch.exitCode = e.exitCode as number | null;
  const signal = plainLine(str(e.signal) ?? "");
  if (signal) patch.signal = signal;
  return { id, toolCallId, patch };
}

/**
 * Another extension's jobs. A tool result may declare what it started, so the
 * row shows them running; a custom message reports how one ended. There is no
 * live state to ask for: the transcript is all of it.
 */
export const extensionJobsProvider: JobProvider = {
  fromToolResult(tool) {
    if (tool.isPartial) return undefined;
    const raw = (tool.result?.details as { backgroundJobs?: unknown } | undefined)?.backgroundJobs;
    if (!Array.isArray(raw)) return undefined;
    const jobs = raw.map((entry) => fromStartEntry(entry, tool)).filter((job): job is JobState => job !== undefined);
    return jobs.length ? jobs : undefined;
  },
  lookup: () => undefined,
  fromMessage(message) {
    return message.customType === PROCESS_NOTIFICATION ? undefined : fromReport(message.details);
  },
  subscribe: () => () => {},
};

function providerFor(job: { toolCallId?: string }): JobProvider {
  return job.toolCallId === undefined ? piProcessesProvider : extensionJobsProvider;
}

const asList = <T>(value: T | T[] | undefined): T[] => (value === undefined ? [] : Array.isArray(value) ? value : [value]);

/** A report hides its block only when its row can give it back: text, not an image. */
function textOnly(content: unknown): boolean {
  if (content === undefined || typeof content === "string") return true;
  return Array.isArray(content) && content.every((part) => part?.type === "text");
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && part.type === "text" && typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
}

// ─────────────────────────────────────────────────────────────────────────────
// Store
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Global so a `/reload` shares it: the patches installed by the first load
 * read it, the reloaded module's event subscription writes it.
 */
interface Store {
  providers: JobProvider[];
  jobs: Map<string, JobState>;
  /** Jobs whose start row has rendered — their notifications are redundant. */
  rows: Set<string>;
  /** Call id → the jobs that call started, so a turn's summary can count what they said. */
  callJobs: Map<string, string[]>;
  /** Nested call → transcript-visible root, and the jobs owned by each root. */
  parents: Map<string, string>;
  nested: Map<string, JobState[]>;
  /** Notifications can arrive before the start result or its first render. */
  pending: Map<string, Partial<JobState>>;
  /** Presence means expanded; undefined means its cached snapshot is dirty. */
  details: Map<string, JobDetails | undefined>;
  /** Another extension's job → the text of each report message it no longer draws. */
  reports: Map<string, Map<object, string>>;
  /** Another extension's report messages already applied: each one counts once. */
  applied: WeakSet<object>;
  events?: EventBusLike;
  ui?: { requestRender?(): void };
  unsubscribe?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  /** When the pending tick fires, on `performance.now()`'s clock, as timers run. */
  timerDue?: number;
  options: { enabled: boolean; hideNotifications: boolean };
}

const store = liveSlot<Store | undefined>("background-jobs", undefined);

function jobsStore(): Store {
  let s = store.get();
  if (!s) {
    s = {
      providers: [piProcessesProvider, extensionJobsProvider],
      jobs: new Map(),
      rows: new Set(),
      callJobs: new Map(),
      parents: new Map(),
      nested: new Map(),
      pending: new Map(),
      details: new Map(),
      reports: new Map(),
      applied: new WeakSet(),
      options: { enabled: true, hideNotifications: true },
    };
    store.set(s);
  }
  // A /reload can inherit the store created by an earlier package version.
  // It keeps that version's providers: the render patches it installed read
  // one job per result. Other extensions' jobs appear after pi restarts.
  s.reports ??= new Map();
  s.applied ??= new WeakSet();
  s.parents ??= new Map();
  s.nested ??= new Map();
  s.pending ??= new Map();
  s.details ??= new Map();
  s.callJobs ??= new Map();
  return s;
}

export function setJobOptions(options: { enabled: boolean; hideNotifications: boolean }): void {
  jobsStore().options = options;
}

export function jobsEnabled(): boolean {
  return jobsStore().options.enabled;
}

/** A watcher that ticks every second must not grow the session file. */
const NOTE_LIMIT = 10;

/**
 * Notifications pile up; the same one arriving twice (event and message), or
 * repainted on every frame, lands once.
 */
function addNotes(list: JobNotification[], incoming: readonly JobNotification[]): boolean {
  let added = false;
  for (const note of incoming) {
    if (list.some((seen) => seen.text === note.text && seen.at === note.at)) continue;
    list.push(note);
    added = true;
  }
  if (list.length > NOTE_LIMIT) list.splice(0, list.length - NOTE_LIMIT);
  return added;
}

/** Ended states never go back to running; "gone" yields to a real answer. */
function refuses(was: JobStatus, next: JobStatus | undefined): boolean {
  if (next === undefined || next === was) return false;
  return next === "running" || (was !== "running" && was !== "gone");
}

function withoutEnding(patch: Partial<JobState>): Partial<JobState> {
  const { status: _status, exitCode: _exitCode, signal: _signal, startTime: _startTime, endTime: _endTime, ...rest } = patch;
  return rest;
}

function apply(s: Store, id: string, patch: Partial<JobState>): boolean {
  const job = s.jobs.get(id);
  if (!job) return false;
  // A refused ending brings no exit code, signal or times either: a done row
  // must not read "exited 1" from a later, contradicting answer.
  if (refuses(job.status, patch.status)) patch = withoutEnding(patch);
  let changed = false;
  for (const [key, value] of Object.entries(patch) as Array<[keyof JobState, unknown]>) {
    if (value === undefined || key === "notifications" || job[key] === value) continue;
    (job as unknown as Record<string, unknown>)[key] = value;
    changed = true;
  }
  if (patch.notifications?.length && addNotes((job.notifications ??= []), patch.notifications)) changed = true;
  return changed;
}

/**
 * Pending patches merge field by field; notifications append rather than replace.
 * A job that never shows up (its start compacted away) keeps its patch for the
 * session, and the message that made it renders on every frame.
 */
function mergePending(s: Store, id: string, patch: Partial<JobState>): void {
  const previous = s.pending.get(id);
  const notifications = [...(previous?.notifications ?? [])];
  addNotes(notifications, patch.notifications ?? []);
  s.pending.set(id, { ...previous, ...patch, ...(notifications.length ? { notifications } : {}) });
}

/** Which call started a job: a turn's summary counts what its calls' jobs said. */
function linkCall(s: Store, toolCallId: string | undefined, jobId: string): void {
  if (!toolCallId) return;
  const ids = s.callJobs.get(toolCallId) ?? [];
  if (!ids.includes(jobId)) s.callJobs.set(toolCallId, [...ids, jobId]);
}

function repaint(s: Store): void {
  s.ui?.requestRender?.();
}

/** Subscribe to every provider's live updates (replacing an earlier load's). */
export function connectJobs(events: EventBusLike | undefined): void {
  const s = jobsStore();
  s.unsubscribe?.();
  s.unsubscribe = undefined;
  s.events = events;
  if (!events) return;
  const disposers = s.providers.map((provider) =>
    provider.subscribe(events, (id, patch) => {
      const inspecting = invalidateJobDetails(s, id);
      if (!s.jobs.has(id)) mergePending(s, id, patch);
      const changed = apply(s, id, patch);
      if (changed || inspecting) repaint(s);
    }),
  );
  disposers.push(
    events.on("processes:output_changed", (payload) => {
      const id = str((payload as { id?: unknown })?.id);
      if (id && invalidateJobDetails(s, id)) repaint(s);
    }),
    events.on("processes:changed", (payload) => {
      if ((payload as { reason?: unknown })?.reason !== "cleared") return;
      for (const id of s.details.keys()) invalidateJobDetails(s, id);
      if (s.details.size) repaint(s);
    }),
  );
  s.unsubscribe = () => {
    for (const dispose of disposers) dispose();
  };
}

function invalidateJobDetails(s: Store, id: string): boolean {
  if (!s.details.has(id)) return false;
  s.details.set(id, undefined);
  return true;
}

export function toggleJobDetails(id: string): void {
  const s = jobsStore();
  if (s.details.has(id)) s.details.delete(id);
  else s.details.set(id, undefined);
}

export function closeJobDetails(ids: Iterable<string>): void {
  const s = jobsStore();
  for (const id of ids) s.details.delete(id);
}

/** Only expanded rows read logs, once per output/end event, never once per frame. */
export function jobDetails(id: string): JobDetails | undefined {
  const s = jobsStore();
  if (!s.details.has(id)) return undefined;
  // Another extension's job has no logs to ask for; its reports arrive as
  // messages, so this is read fresh rather than cached.
  const job = s.jobs.get(id);
  if (job?.toolCallId !== undefined) return { command: job.command, cwd: job.cwd, reports: jobReports(job) };
  const cached = s.details.get(id);
  if (cached) return cached;
  let info: ProcessInfoLike | null | undefined;
  let output: unknown;
  try {
    s.events?.emit("processes:request:get", { id, reply: (value: ProcessInfoLike | null) => { info = value; } });
    s.events?.emit("processes:request:combined_output", { id, tailLines: 20, reply: (value: unknown) => { output = value; } });
  } catch {
    // Missing/stale process providers must not break the transcript.
  }
  const details: JobDetails = { command: str(info?.command), cwd: str(info?.cwd) };
  if (Array.isArray(output)) {
    details.logs = output.slice(-20).filter((line): line is { type: "stdout" | "stderr"; text: string } =>
      line && (line.type === "stdout" || line.type === "stderr") && typeof line.text === "string",
    );
  }
  s.details.set(id, details);
  return details;
}

/** Seed once, then correct the snapshot from live state and early notifications. */
function rememberJob(s: Store, seed: JobState, provider = providerFor(seed)): JobState {
  const key = jobKey(seed);
  let job = s.jobs.get(key);
  if (!job) {
    job = { ...seed };
    s.jobs.set(key, job);
    const live = s.events ? provider.lookup(s.events, seed.id) : undefined;
    if (live === null) job.status = "gone";
    else if (live) apply(s, key, live);
    const pending = s.pending.get(key);
    if (pending) apply(s, key, pending);
    s.pending.delete(key);
  }
  return job;
}

type RenderedTool = ToolSnapshot & { ui?: { requestRender?(): void } };

/**
 * The jobs a finished call owns itself: the ones its result declares, and
 * another extension's jobs that a report names this call for without a
 * declaration (seeded from the report, so they appear already ended).
 */
function ownJobs(s: Store, tool: RenderedTool): JobState[] {
  const seeds = new Map<string, { seed: JobState; provider?: JobProvider }>();
  for (const provider of s.providers) {
    for (const seed of asList(provider.fromToolResult(tool))) if (!seeds.has(jobKey(seed))) seeds.set(jobKey(seed), { seed, provider });
  }
  const callId = tool.toolCallId;
  // Until the final result, the call may still declare the job, with its name
  // and start time.
  if (callId && tool.result && !tool.isPartial) {
    const prefix = `${callId}\u0000`;
    const reported = (s.callJobs.get(callId) ?? []).filter((key) => key.startsWith(prefix));
    for (const key of reported) {
      const id = key.slice(prefix.length);
      if (!seeds.has(key)) seeds.set(key, { seed: s.jobs.get(key) ?? { id, toolCallId: callId, toolName: tool.toolName, name: id, status: "running" } });
    }
  }
  if (!seeds.size) return [];
  if (tool.ui) s.ui = tool.ui;
  const jobs = [...seeds.values()].map(({ seed, provider }) => {
    const key = jobKey(seed);
    s.rows.add(key);
    linkCall(s, callId, key);
    return rememberJob(s, seed, provider);
  });
  ensureTicker(s, jobs);
  return jobs;
}

/** A direct start still replaces its call's row, just as before (the first, if it started several). */
export function jobForTool(tool: RenderedTool): JobState | undefined {
  const s = jobsStore();
  if (!s.options.enabled) return undefined;
  return ownJobs(s, tool)[0];
}

const STATUSES: readonly JobStatus[] = ["running", "done", "failed", "killed", "gone"];

/** All jobs this row owns, including starts made inside another tool. */
export function jobsForTool(tool: RenderedTool): JobState[] {
  const s = jobsStore();
  if (!s.options.enabled) return [];
  if (tool.ui) s.ui = tool.ui;
  const direct = ownJobs(s, tool);
  const details = tool.result?.details as { tidyBackgroundJobs?: unknown } | undefined;
  const saved = details?.tidyBackgroundJobs;
  const nested = tool.toolCallId ? s.nested.get(tool.toolCallId) : undefined;
  if (!direct.length && !nested?.length && !Array.isArray(saved)) return [];
  const jobs = new Map<string, JobState>(direct.map((job) => [jobKey(job), job]));
  const seeds = [...(nested ?? [])];
  if (Array.isArray(saved)) {
    for (const seed of saved) {
      if (seed && str(seed.id) && str(seed.name) && STATUSES.includes(seed.status) && (seed.toolCallId === undefined || str(seed.toolCallId))) {
        seeds.push(seed as JobState);
      }
    }
  }
  for (const seed of seeds) {
    const job = rememberJob(s, seed);
    const key = jobKey(job);
    jobs.set(key, job);
    s.rows.add(key);
    linkCall(s, tool.toolCallId, key);
  }
  ensureTicker(s, [...jobs.values()]);
  return [...jobs.values()];
}

/** Clear branch/session ownership, without changing options or event subscriptions. */
function clearJobSession(): void {
  const s = jobsStore();
  if (s.timer) clearTimeout(s.timer);
  s.timer = undefined;
  s.ui = undefined;
  s.jobs.clear();
  s.rows.clear();
  s.callJobs.clear();
  s.parents.clear();
  s.nested.clear();
  s.pending.clear();
  s.details.clear();
  s.reports.clear();
  s.applied = new WeakSet();
}

/**
 * What a resumed session restores a nested job from. Another extension's job
 * is saved as it started: its report replays from the transcript.
 */
function savedJob(job: JobState): JobState {
  if (job.toolCallId === undefined) return { ...job };
  const { id, toolCallId, toolName, name, startTime, command, cwd } = job;
  return { id, toolCallId, toolName, name, status: "running", startTime, command, cwd };
}

/** Use pi's structured nested-call events, never script source or printed output. */
export function registerNestedJobs(pi: ExtensionAPI): void {
  pi.on("tool_execution_start", (event) => {
    const s = jobsStore();
    if (s.options.enabled && event.parentToolCallId) {
      s.parents.set(event.toolCallId, s.parents.get(event.parentToolCallId) ?? event.parentToolCallId);
    }
  });
  pi.on("tool_result", (event) => {
    const s = jobsStore();
    if (!s.options.enabled) return;
    if (event.parentToolCallId) {
      const root = s.parents.get(event.parentToolCallId) ?? event.parentToolCallId;
      const tool = { toolCallId: event.toolCallId, toolName: event.toolName, args: event.input, isPartial: false, result: event };
      const seeds = s.providers.flatMap((provider) => asList(provider.fromToolResult(tool)).map((seed) => ({ seed, provider })));
      if (!seeds.length) return;
      const jobs = s.nested.get(root) ?? [];
      for (const { seed, provider } of seeds) if (!jobs.some((job) => jobKey(job) === jobKey(seed))) jobs.push(rememberJob(s, seed, provider));
      s.nested.set(root, jobs);
      repaint(s);
      return;
    }
    for (const [id, root] of s.parents) if (root === event.toolCallId) s.parents.delete(id);
    const jobs = s.nested.get(event.toolCallId);
    if (!jobs?.length) return;
    // Preserve the tool's own details contract. Unknown non-object details keep
    // live tracking, but cannot carry our metadata safely on a resumed session.
    const details = event.details;
    if (details !== undefined && (details === null || typeof details !== "object" || Array.isArray(details))) return;
    return { details: { ...details, tidyBackgroundJobs: jobs.map(savedJob) } };
  });
  pi.on("session_start", clearJobSession);
  pi.on("session_tree", clearJobSession);
  pi.on("session_shutdown", () => {
    clearJobSession();
    connectJobs(undefined);
  });
}

/**
 * The rows a job's notifications deserve. None while `hideJobNotifications` is
 * off: the messages are still drawn as their own blocks, and the same report
 * twice in one group is worse than the block it replaced.
 */
export function jobNotes(job: JobState): readonly JobNotification[] {
  return jobsStore().options.hideNotifications ? job.notifications ?? [] : [];
}

/**
 * The text of another extension's reports that are no longer drawn as their
 * own blocks, oldest first: read under the opened call or in the job's details.
 */
export function jobReports(job: JobState): string[] {
  const s = jobsStore();
  if (!s.options.hideNotifications) return [];
  return [...(s.reports.get(jobKey(job))?.values() ?? [])].filter(Boolean).flatMap((text) => text.split("\n"));
}

/**
 * How many notifications the jobs of one call have collected. A folded turn's
 * summary says so, because the rows that carry them are not drawn there.
 */
export function jobNoteCount(toolCallId: string | undefined): number {
  const s = jobsStore();
  if (!toolCallId || !s.options.hideNotifications) return 0;
  let total = 0;
  for (const id of s.callJobs.get(toolCallId) ?? []) total += s.jobs.get(id)?.notifications?.length ?? 0;
  return total;
}

/**
 * A message rendered: fold what it reports into its job. Returns true when it
 * should be hidden — its job has a row showing the same thing.
 */
export function noteJobMessage(message: MessageSnapshot | undefined): boolean {
  const s = jobsStore();
  if (!s.options.enabled || !message) return false;
  for (const provider of s.providers) {
    const hit = provider.fromMessage(message);
    if (!hit) continue;
    const key = jobKey(hit);
    // Two reports on one job that disagree would undo each other on every
    // frame, each asking for the next: another extension's report counts once.
    const seen = hit.toolCallId !== undefined && s.applied.has(message);
    if (hit.toolCallId !== undefined) s.applied.add(message);
    // On a reload the row rendered first, with the start snapshot: one more
    // frame lets it show what this message says. A report on a job its call
    // never declared asks for that frame itself, so the call's row takes it in.
    if (!seen && !s.jobs.has(key)) {
      const fresh = hit.toolCallId !== undefined && !s.pending.has(key);
      mergePending(s, key, hit.patch);
      linkCall(s, hit.toolCallId, key);
      if (fresh) repaint(s);
    } else if (!seen && apply(s, key, hit.patch)) repaint(s);
    const hidden = s.options.hideNotifications && s.rows.has(key) && (hit.toolCallId === undefined || textOnly(message.content));
    // Hidden, another extension's report keeps its text on the job's row.
    if (hidden && hit.toolCallId !== undefined) {
      const reports = s.reports.get(key) ?? new Map<object, string>();
      if (!reports.has(message)) {
        reports.set(message, messageText(message.content));
        s.reports.set(key, reports);
        repaint(s);
      }
    }
    return hidden;
  }
  return false;
}

// ─────────────────────────────────────────────────────────────────────────────
// Clock
// ─────────────────────────────────────────────────────────────────────────────

/** A spinner frame per second for the first minutes, then a still dot. */
const SPINNER = ["◐", "◓", "◑", "◒"];
export const ANIMATE_MS = 5 * 60_000;

export function spinnerFrame(job: JobState, now = Date.now()): string {
  const age = job.startTime !== undefined ? now - job.startTime : 0;
  return age < ANIMATE_MS ? SPINNER[Math.floor(now / 1000) % SPINNER.length] : "●";
}

/**
 * One repaint per second while a young job runs, one per minute once every
 * running job is past the animation window (a dev server can run for hours —
 * the whole transcript re-renders on each tick). Stops when nothing runs.
 */
function ensureTicker(s: Store, seen: readonly JobState[]): void {
  const now = Date.now();
  const young = (job: JobState) => job.status === "running" && (job.startTime === undefined || now - job.startTime < ANIMATE_MS);
  if (s.timer) {
    // Only the jobs this row just showed can need a sooner tick: a job that
    // just started does not wait out the minute an older one set.
    if ((s.timerDue ?? 0) <= performance.now() + 1000 || !seen.some(young)) return;
    clearTimeout(s.timer);
    s.timer = undefined;
  }
  const running = [...s.jobs.values()].filter((job) => job.status === "running" && s.rows.has(jobKey(job)));
  if (running.length === 0) return;
  const delay = running.some(young) ? 1000 : 60_000;
  s.timerDue = performance.now() + delay;
  s.timer = setTimeout(
    () => {
      s.timer = undefined;
      repaint(s);
      ensureTicker(s, []);
    },
    delay,
  );
  s.timer.unref?.();
}

/** Test seam. */
export function resetJobs(providers: JobProvider[] = [piProcessesProvider, extensionJobsProvider]): void {
  const s = jobsStore();
  if (s.timer) clearTimeout(s.timer);
  s.unsubscribe?.();
  store.set({
    providers,
    jobs: new Map(),
    rows: new Set(),
    callJobs: new Map(),
    parents: new Map(),
    nested: new Map(),
    pending: new Map(),
    details: new Map(),
    reports: new Map(),
    applied: new WeakSet(),
    options: { enabled: true, hideNotifications: true },
  });
}

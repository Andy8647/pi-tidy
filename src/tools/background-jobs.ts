/**
 * Background jobs: work a tool call started that outlives the call — a dev
 * server, a test watcher. The call itself finishes in milliseconds, so to pi
 * (and to the grouping) it is done; the job's real state lives in whichever
 * extension runs it.
 *
 * pi has no notion of these, so each such extension gets a small provider
 * here. A provider says which tool results start a job, which messages report
 * on one, and where live updates come from. pi-processes is the first. If a
 * provider's protocol stops matching (renamed fields, different events) it
 * simply finds no jobs, and rows render the way they did before.
 *
 * Any other extension can hand its jobs over without code here: a start
 * result lists them in `details.backgroundJobs`, a custom message reports on
 * them in `details.backgroundJob` (see `extensionJobsProvider`). Those jobs are
 * keyed by `source` + `id`, so two extensions' ids never meet.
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
  /** The extension that runs it; absent for pi-processes. Part of the job's key. */
  source?: string;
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
  /** Known from the start result when no extension answers lookups. */
  command?: string;
  cwd?: string;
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
  /** What the job's own messages said, for a job without logs to read. */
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

/** What one message says about one job. */
export interface JobHit {
  id: string;
  source?: string;
  patch: Partial<JobState>;
  /** The report's `line` before `plainLine` cut it, to match it against the message's own text. */
  line?: string;
}

export interface JobProvider {
  /** The job(s) a finished call started, as of its result. */
  fromToolResult(tool: ToolSnapshot): JobState | JobState[] | undefined;
  /** Ask the extension for the job's live state; `null` = it doesn't know it. */
  lookup(events: EventBusLike, id: string): Partial<JobState> | null | undefined;
  /** A message reporting on jobs: which ones, and what it says about each. */
  fromMessage(message: MessageSnapshot): JobHit | JobHit[] | undefined;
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
 * A job's source or id: a non-empty string without the separator `jobKey`
 * puts between them, so no two jobs can share a key.
 */
const part = (value: unknown) => (str(value)?.includes("\u0000") ? undefined : str(value));

/**
 * A raw log line on its way into a row. Matched text is whatever the process
 * printed, so it can carry colours and control sequences a terminal obeys.
 */
function plainLine(value: string): string {
  return fullLine(value).slice(0, 120);
}

/** `plainLine` before its length cap. */
function fullLine(value: string): string {
  return value
    .replace(/\x1b(?:\[[0-9;:?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?)/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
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
  const id = part(d?.processId);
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

/** One job per start: its methods return a job, never a list. */
export const piProcessesProvider = {
  fromToolResult(tool) {
    if (tool.toolName !== "process" || tool.isPartial || tool.result?.isError) return undefined;
    if ((tool.args as { action?: unknown } | undefined)?.action !== "start") return undefined;
    const process = (tool.result?.details as { process?: ProcessInfoLike } | undefined)?.process;
    const id = part(process?.id);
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
        const id = part((info as ProcessInfoLike)?.id);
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
// Any extension: jobs described by the transcript itself
// ─────────────────────────────────────────────────────────────────────────────

/** A job's key: pi-processes ids as they are, anyone else's under its source. */
export function jobKey(job: { id: string; source?: string }): string {
  return job.source === undefined ? job.id : `${job.source}\u0000${job.id}`;
}

const STATUSES: readonly JobStatus[] = ["running", "done", "failed", "killed", "gone"];

/**
 * `details.backgroundJobs` on a start result:
 * `[{ source, id, name?, startTime?, command?, cwd? }]`. `source` is the
 * extension's name, so its ids cannot collide with another's.
 */
function fromStartEntry(entry: unknown): JobState | undefined {
  const e = entry as { source?: unknown; id?: unknown; name?: unknown; startTime?: unknown; command?: unknown; cwd?: unknown } | null;
  const source = part(e?.source);
  const id = part(e?.id);
  if (!e || !source || !id) return undefined;
  return {
    source,
    id,
    name: plainLine(str(e.name) ?? id) || id,
    status: "running",
    startTime: num(e.startTime),
    command: str(e.command),
    cwd: str(e.cwd),
  };
}

/**
 * `details.backgroundJob` on a custom message, one report or a list of them:
 * `{ source, id, status?, exitCode?, signal?, endTime?, note?, line?, at? }`.
 * `note` goes on the job's row, `line` on a row of its own under it.
 */
function fromReportEntry(entry: unknown): JobHit | undefined {
  const e = entry as {
    source?: unknown; id?: unknown; status?: unknown; exitCode?: unknown; signal?: unknown;
    endTime?: unknown; note?: unknown; line?: unknown; at?: unknown;
  } | null;
  const source = part(e?.source);
  const id = part(e?.id);
  if (!e || !source || !id) return undefined;
  const patch: Partial<JobState> = {};
  if (STATUSES.includes(e.status as JobStatus)) patch.status = e.status as JobStatus;
  if (e.exitCode === null || num(e.exitCode) !== undefined) patch.exitCode = e.exitCode as number | null;
  const signal = plainLine(str(e.signal) ?? "");
  if (signal) patch.signal = signal;
  patch.endTime = num(e.endTime);
  const note = plainLine(str(e.note) ?? "");
  if (note) patch.note = note;
  const line = fullLine(str(e.line) ?? "");
  if (line) patch.notifications = [{ text: plainLine(line), at: num(e.at) }];
  return { source, id, patch, line: line || undefined };
}

export const extensionJobsProvider: JobProvider = {
  fromToolResult(tool) {
    if (tool.isPartial) return undefined;
    const raw = (tool.result?.details as { backgroundJobs?: unknown } | undefined)?.backgroundJobs;
    if (!Array.isArray(raw)) return undefined;
    const jobs = raw.map(fromStartEntry).filter((job): job is JobState => job !== undefined);
    return jobs.length ? jobs : undefined;
  },
  // The transcript is the whole state: no lookups and no live events.
  lookup: () => undefined,
  fromMessage(message) {
    // pi-processes' own notifications are its provider's: one message, one
    // provider, so a block never waits on two kinds of row.
    if (message.customType === PROCESS_NOTIFICATION) return undefined;
    const raw = (message.details as { backgroundJob?: unknown } | undefined)?.backgroundJob;
    const hits = (Array.isArray(raw) ? raw : [raw]).map(fromReportEntry).filter((hit): hit is JobHit => hit !== undefined);
    return hits.length ? hits : undefined;
  },
  subscribe: () => () => {},
};

const asList = <T>(value: T | T[] | undefined): T[] => (value === undefined ? [] : Array.isArray(value) ? value : [value]);

function providerFor(job: { source?: string }): JobProvider {
  return job.source === undefined ? piProcessesProvider : extensionJobsProvider;
}

/** A message's text, kept for the details of a job whose message is not drawn. */
/** Whether a message's content is text a job's row can show again in full. */
function textOnly(content: unknown): boolean {
  if (content === undefined || typeof content === "string") return true;
  return Array.isArray(content) && content.every((part) => part?.type === "text");
}

function messageText(content: unknown): string | undefined {
  if (typeof content === "string") return content || undefined;
  if (!Array.isArray(content)) return undefined;
  const text = content
    .map((part) => (part && part.type === "text" && typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
  return text || undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Store
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Global so a `/reload` shares it: the patches installed by the first load
 * read it, the reloaded module's event subscription writes it.
 *
 * Every map is keyed by `jobKey`, so a pi-processes id and another
 * extension's id never share an entry.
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
  /** Job → each message that reported on it, in transcript order. */
  reports: Map<string, Map<object, Report>>;
  /** Jobs a drawn message named before they had a row. */
  unrowed: Set<string>;
  events?: EventBusLike;
  ui?: { requestRender?(): void };
  unsubscribe?: () => void;
  timer?: ReturnType<typeof setTimeout>;
  /** The delay `timer` was set with: a job that needs a sooner tick replaces it. */
  timerDelay?: number;
  options: { enabled: boolean; hideNotifications: boolean };
}

/** A report message: its text, and whether its block has been hidden in favour of the job's row. */
interface Report {
  text: string;
  folded: boolean;
}

const store = liveSlot<Store | undefined>("background-jobs", undefined);

const PROVIDERS = (): JobProvider[] => [piProcessesProvider, extensionJobsProvider];

function jobsStore(): Store {
  let s = store.get();
  if (!s) {
    s = {
      providers: PROVIDERS(),
      jobs: new Map(),
      rows: new Set(),
      callJobs: new Map(),
      parents: new Map(),
      nested: new Map(),
      pending: new Map(),
      details: new Map(),
      reports: new Map(),
      unrowed: new Set(),
      options: { enabled: true, hideNotifications: true },
    };
    store.set(s);
  }
  // A /reload can inherit the store created by an earlier package version.
  s.parents ??= new Map();
  s.nested ??= new Map();
  s.pending ??= new Map();
  s.details ??= new Map();
  s.callJobs ??= new Map();
  s.reports ??= new Map();
  s.unrowed ??= new Set();
  // A store an earlier version made keeps its providers: the render patches
  // that version installed read them, and expect one job per result and message.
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

/**
 * Whether a report's status is refused: ended states never go back to running,
 * and "gone" yields to done, failed or killed. A refused status takes its exit
 * details with it, so a row never shows one ending with another's exit code.
 */
function refuses(was: JobStatus | undefined, next: JobStatus | undefined): boolean {
  if (was === undefined || next === undefined || next === was) return false;
  return next === "running" ? was !== "running" : was !== "running" && was !== "gone";
}

function withoutEnding(patch: Partial<JobState>): Partial<JobState> {
  const { status: _status, exitCode: _exitCode, signal: _signal, endTime: _endTime, ...rest } = patch;
  return rest;
}

function apply(s: Store, key: string, patch: Partial<JobState>): boolean {
  const job = s.jobs.get(key);
  if (!job) return false;
  if (refuses(job.status, patch.status)) patch = withoutEnding(patch);
  let changed = false;
  for (const [field, value] of Object.entries(patch) as Array<[keyof JobState, unknown]>) {
    if (value === undefined || field === "notifications" || job[field] === value) continue;
    (job as unknown as Record<string, unknown>)[field] = value;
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
function mergePending(s: Store, key: string, patch: Partial<JobState>, source: string | undefined): void {
  const previous = s.pending.get(key) ?? {};
  const notifications = [...(previous.notifications ?? [])];
  addNotes(notifications, patch.notifications ?? []);
  const notes = notifications.length ? { notifications } : {};
  // A pi-processes job is corrected by its live lookup first, then by this
  // patch as main merges it: the latest notification wins, unset fields too.
  if (source === undefined) {
    s.pending.set(key, { ...previous, ...patch, ...notes });
    return;
  }
  // Another extension's job has no lookup, so its early reports follow the
  // same transitions as `apply` and end where late ones would.
  const next: Partial<JobState> = { ...previous };
  if (refuses(previous.status, patch.status)) patch = withoutEnding(patch);
  for (const [field, value] of Object.entries(patch) as Array<[keyof JobState, unknown]>) {
    if (value === undefined || field === "notifications") continue;
    (next as Record<string, unknown>)[field] = value;
  }
  s.pending.set(key, { ...next, ...notes });
}

/** Which call started a job: a turn's summary counts what its calls' jobs said. */
function linkCall(s: Store, toolCallId: string | undefined, key: string): void {
  if (!toolCallId) return;
  const keys = s.callJobs.get(toolCallId) ?? [];
  if (!keys.includes(key)) s.callJobs.set(toolCallId, [...keys, key]);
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
  // Live updates name pi-processes ids, whose key is the id itself.
  const disposers = s.providers.map((provider) =>
    provider.subscribe(events, (raw, patch) => {
      // A provider kept from an older load may not check ids itself.
      const id = part(raw);
      if (!id) return;
      const inspecting = invalidateJobDetails(s, id);
      if (!s.jobs.has(id)) mergePending(s, id, patch, undefined);
      const changed = apply(s, id, patch);
      if (changed || inspecting) repaint(s);
    }),
  );
  disposers.push(
    events.on("processes:output_changed", (payload) => {
      const id = part((payload as { id?: unknown })?.id);
      if (id && invalidateJobDetails(s, id)) repaint(s);
    }),
    events.on("processes:changed", (payload) => {
      if ((payload as { reason?: unknown })?.reason !== "cleared") return;
      for (const key of s.details.keys()) invalidateJobDetails(s, key);
      if (s.details.size) repaint(s);
    }),
  );
  s.unsubscribe = () => {
    for (const dispose of disposers) dispose();
  };
}

function invalidateJobDetails(s: Store, key: string): boolean {
  if (!s.details.has(key)) return false;
  s.details.set(key, undefined);
  return true;
}

/** `key` is the job's `jobKey`. */
export function toggleJobDetails(key: string): void {
  const s = jobsStore();
  if (s.details.has(key)) s.details.delete(key);
  else s.details.set(key, undefined);
}

export function closeJobDetails(keys: Iterable<string>): void {
  const s = jobsStore();
  for (const key of keys) s.details.delete(key);
}

/**
 * What a job's own messages said, in full: all there is to read about an
 * extension's job, and those messages are no longer drawn.
 */
function reportLines(s: Store, key: string): string[] {
  if (!s.options.hideNotifications) return [];
  // A message still drawn as its own block is not repeated here.
  return [...(s.reports.get(key)?.values() ?? [])]
    .filter((report) => report.folded && report.text)
    .flatMap((report) => report.text.split("\n"));
}

/**
 * The reports an opened call shows under its body. None while
 * `hideJobNotifications` is off: the messages are drawn as their own blocks.
 */
export function jobReports(job: JobState): string[] {
  return reportLines(jobsStore(), jobKey(job));
}

/** Only expanded rows read logs, once per output/end event, never once per frame. */
export function jobDetails(key: string): JobDetails | undefined {
  const s = jobsStore();
  if (!s.details.has(key)) return undefined;
  const cached = s.details.get(key);
  if (cached) return cached;
  const job = s.jobs.get(key);
  if (job?.source !== undefined) {
    // Nobody to ask: what the start said, and what the job's hidden messages
    // said. Not cached: a message is hidden once its last job gets a row.
    return { command: job.command, cwd: job.cwd, reports: s.options.hideNotifications ? reportLines(s, key) : undefined };
  }
  let info: ProcessInfoLike | null | undefined;
  let output: unknown;
  try {
    s.events?.emit("processes:request:get", { id: key, reply: (value: ProcessInfoLike | null) => { info = value; } });
    s.events?.emit("processes:request:combined_output", { id: key, tailLines: 20, reply: (value: unknown) => { output = value; } });
  } catch {
    // Missing/stale process providers must not break the transcript.
  }
  const details: JobDetails = { command: str(info?.command), cwd: str(info?.cwd) };
  if (Array.isArray(output)) {
    details.logs = output.slice(-20).filter((line): line is { type: "stdout" | "stderr"; text: string } =>
      line && (line.type === "stdout" || line.type === "stderr") && typeof line.text === "string",
    );
  }
  s.details.set(key, details);
  return details;
}

/** Seed once, then correct the snapshot from live state and early notifications. */
function rememberJob(s: Store, seed: JobState): JobState {
  const key = jobKey(seed);
  let job = s.jobs.get(key);
  if (!job) {
    job = { ...seed };
    s.jobs.set(key, job);
    const live = s.events ? (origin.get(seed) ?? providerFor(seed)).lookup(s.events, seed.id) : undefined;
    if (live === null) job.status = "gone";
    else if (live) apply(s, key, live);
    const pending = s.pending.get(key);
    if (pending) apply(s, key, pending);
    s.pending.delete(key);
  }
  return job;
}

type RenderedTool = ToolSnapshot & { ui?: { requestRender?(): void } };

/** The provider that read a seed from its start; a restored seed goes by its `source`. */
const origin = new WeakMap<JobState, JobProvider>();

/** Every job a finished call started itself, from every provider that knows the call. */
function startedBy(s: Store, tool: RenderedTool): JobState[] {
  const seeds = new Map<string, JobState>();
  for (const provider of s.providers) {
    for (const seed of asList(provider.fromToolResult(tool))) {
      if (seeds.has(jobKey(seed))) continue;
      origin.set(seed, provider);
      seeds.set(jobKey(seed), seed);
    }
  }
  return [...seeds.values()];
}

/**
 * Give a job its row. A message that named the job before then was drawn as
 * its own block; with nothing running, no tick would redraw it hidden.
 */
function addRow(s: Store, key: string): void {
  s.rows.add(key);
  if (s.unrowed.delete(key)) repaint(s);
}

/** Take ownership of a call's own starts: rows, call links, the ticker. */
function ownStarts(s: Store, tool: RenderedTool): JobState[] {
  const seeds = startedBy(s, tool);
  if (!seeds.length) return [];
  if (tool.ui) s.ui = tool.ui;
  const jobs = seeds.map((seed) => {
    const key = jobKey(seed);
    addRow(s, key);
    linkCall(s, tool.toolCallId, key);
    return rememberJob(s, seed);
  });
  ensureTicker(s, jobs);
  return jobs;
}

/** A direct start still replaces its call's row, just as before (the first, if it started several). */
export function jobForTool(tool: RenderedTool): JobState | undefined {
  const s = jobsStore();
  if (!s.options.enabled) return undefined;
  return ownStarts(s, tool)[0];
}

const isSavedJob = (seed: any): seed is JobState =>
  !!seed && !!part(seed.id) && !!str(seed.name) && STATUSES.includes(seed.status) &&
  (seed.source === undefined || !!part(seed.source));

/** All jobs this row owns, including starts made inside another tool. */
export function jobsForTool(tool: RenderedTool): JobState[] {
  const s = jobsStore();
  if (!s.options.enabled) return [];
  if (tool.ui) s.ui = tool.ui;
  const direct = ownStarts(s, tool);
  const details = tool.result?.details as { tidyBackgroundJobs?: unknown } | undefined;
  const saved = details?.tidyBackgroundJobs;
  const nested = tool.toolCallId ? s.nested.get(tool.toolCallId) : undefined;
  if (!direct.length && !nested?.length && !Array.isArray(saved)) return [];
  const jobs = new Map<string, JobState>(direct.map((job) => [jobKey(job), job]));
  const seeds = [...(nested ?? [])];
  if (Array.isArray(saved)) seeds.push(...saved.filter(isSavedJob));
  for (const seed of seeds) {
    const job = rememberJob(s, seed);
    const key = jobKey(job);
    jobs.set(key, job);
    addRow(s, key);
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
  s.unrowed.clear();
}

/**
 * What a resumed session restores a nested job from. Another extension's job
 * is saved as it started: its reports replay from the transcript, and replayed
 * onto its last state they would not end where they did live.
 */
function savedJob(job: JobState): JobState {
  if (job.source === undefined) return { ...job };
  const { source, id, name, startTime, command, cwd } = job;
  return { source, id, name, status: "running", startTime, command, cwd };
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
      const seeds = startedBy(s, {
        toolName: event.toolName,
        args: event.input,
        isPartial: false,
        result: event,
      });
      if (!seeds.length) return;
      const jobs = s.nested.get(root) ?? [];
      for (const seed of seeds) {
        if (!jobs.some((job) => jobKey(job) === jobKey(seed))) jobs.push(rememberJob(s, seed));
      }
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
 * How many notifications the jobs of one call have collected. A folded turn's
 * summary says so, because the rows that carry them are not drawn there.
 */
export function jobNoteCount(toolCallId: string | undefined): number {
  const s = jobsStore();
  if (!toolCallId || !s.options.hideNotifications) return 0;
  let total = 0;
  for (const key of s.callJobs.get(toolCallId) ?? []) total += s.jobs.get(key)?.notifications?.length ?? 0;
  return total;
}

/**
 * Record a report message for a job, once: true the first time this message
 * is seen. Its text stays readable from the job's row once the block is hidden.
 */
function firstReport(s: Store, key: string, message: MessageSnapshot): boolean {
  const reports = s.reports.get(key) ?? new Map<object, Report>();
  if (reports.has(message)) return false;
  reports.set(message, { text: messageText(message.content) ?? "", folded: false });
  s.reports.set(key, reports);
  return true;
}

/**
 * A message rendered: fold what it reports into its jobs. Returns true when it
 * should be hidden — every job it names has a row showing the same thing.
 */
export function noteJobMessage(message: MessageSnapshot | undefined): boolean {
  const s = jobsStore();
  if (!s.options.enabled || !message) return false;
  const hits = s.providers.flatMap((provider) => asList(provider.fromMessage(message)));
  const keys = hits.map(jobKey);
  for (const key of keys) if (!s.rows.has(key)) s.unrowed.add(key);
  const theirs = hits.some((hit) => hit.source !== undefined);
  // Another extension's report is hidden only when its rows can give all of
  // it back: text, not an image.
  const hidden = hits.length > 0 && s.options.hideNotifications && keys.every((key) => s.rows.has(key)) &&
    (!theirs || textOnly(message.content));
  // Another extension's report applies once per session, all of its hits for a
  // job together. Applied on every frame, two reports with different notes
  // would swap them back and forth and ask for a frame each time.
  const fresh = new Set<string>();
  for (const hit of hits) {
    const key = jobKey(hit);
    if (hit.source !== undefined && !fresh.has(key) && firstReport(s, key, message)) fresh.add(key);
  }
  // Its text and its `line` go under the row once, when its block is hidden:
  // while the block is drawn, the row would repeat them.
  const folding = new Set<Report>();
  if (hidden) {
    for (const key of keys) {
      const report = s.reports.get(key)?.get(message);
      if (report && !report.folded) folding.add(report);
    }
  }
  // Folded text is new under the row; an empty report changes nothing there.
  let changed = [...folding].some((report) => report.text !== "");
  for (const hit of hits) {
    const key = jobKey(hit);
    let patch = hit.patch;
    if (hit.source !== undefined) {
      const report = s.reports.get(key)?.get(message);
      const fold = report !== undefined && folding.has(report);
      if (!fresh.has(key) && !fold) continue;
      // Drawn, the block already shows a line its text holds: that line waits
      // for the fold. Any other line goes under the row at once, and only once.
      // A whole line of the block's text, compared uncapped with the report's
      // own `line`: a cut note is never taken for a longer line, nor missed.
      const shown = new Set((report?.text ?? "").split("\n").map(fullLine));
      const held = (note: JobNotification) => shown.has(hit.line ?? note.text);
      if (!fresh.has(key)) patch = { notifications: patch.notifications?.filter(held) };
      else if (!fold) patch = { ...patch, notifications: patch.notifications?.filter((note) => !held(note)) };
    }
    // On a reload the row rendered first, with the start snapshot: one more
    // frame lets it show what this message says.
    if (!s.jobs.has(key)) mergePending(s, key, patch, hit.source);
    else if (apply(s, key, patch)) changed = true;
  }
  for (const report of folding) report.folded = true;
  if (changed) repaint(s);
  return hidden;
}

// ─────────────────────────────────────────────────────────────────────────────
// Clock
// ─────────────────────────────────────────────────────────────────────────────

/** A spinner frame per second for the first minutes, then a still dot. */
const SPINNER = ["◐", "◓", "◑", "◒"];
export const ANIMATE_MS = 5 * 60_000;

export function spinnerFrame(job: JobState, now = Date.now()): string {
  // A job without a start time has no age to count: it stands still rather
  // than turn forever.
  const age = job.startTime !== undefined ? now - job.startTime : Infinity;
  return age < ANIMATE_MS ? SPINNER[Math.floor(now / 1000) % SPINNER.length] : "●";
}

/**
 * One repaint per second while a young job runs, one per minute once every
 * running job is past the animation window (a dev server can run for hours —
 * the whole transcript re-renders on each tick). Stops when nothing runs.
 */
function ensureTicker(s: Store, seen: readonly JobState[]): void {
  const now = Date.now();
  const young = (job: JobState) => job.status === "running" && job.startTime !== undefined && now - job.startTime < ANIMATE_MS;
  if (s.timer) {
    // Only the jobs this row just showed can need a sooner tick: a job that
    // just started does not wait out the minute an older one set.
    if ((s.timerDelay ?? 0) <= 1000 || !seen.some(young)) return;
    clearTimeout(s.timer);
    s.timer = undefined;
  }
  const running = [...s.jobs.values()].filter((job) => job.status === "running" && s.rows.has(jobKey(job)));
  if (running.length === 0) return;
  const delay = running.some(young) ? 1000 : 60_000;
  s.timerDelay = delay;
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
export function resetJobs(providers: JobProvider[] = PROVIDERS()): void {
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
    unrowed: new Set(),
    options: { enabled: true, hideNotifications: true },
  });
}

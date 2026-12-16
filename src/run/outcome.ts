// Reading what a harness session left behind into what happened.
//
// **The result object is the outcome and the exit code is a hint**, which is the
// whole of this module's opinion. A failure inside a run — a missing credential
// above all — is reported by the harness in its own JSON rather than by the
// process dying, so a reader that trusted the code would call an authentication
// failure a success on any version that exits 0 for it.
//
// The shape below is what was observed on Claude Code 2.1.259 rather than what
// the documentation describes, and the difference matters in one place:
// `subtype` reads `"success"` on an authentication failure, so it says nothing
// and is not read. `is_error` and `terminal_reason` are the two fields that do.
//
// Pure: text in, an outcome out. No process, no clock, no disk.

import { MCP_SERVER_NAME } from "../auth/project.ts";

/**
 * Every outcome a session can have, as a value.
 *
 * The list rather than the union alone, because a presenter has to size a column
 * to the longest of them and a number written down beside the two most common
 * ones is wrong about the rest the day it is written. A kind added here widens
 * that column by being declared.
 *
 * **The three early endings are three kinds, because they mean three things**:
 * `stopped` is the runner going away, `timed-out` is a time limit passing, and
 * `killed` is a person judging this one session's work wrong. The run log is
 * read later by people grepping `outcome`, and folding a kill into `stopped`
 * would hide the one row a person most wants to find.
 */
export const OUTCOME_KINDS = ["done", "failed", "timed-out", "stopped", "killed", "spawn-failed", "unreadable"] as const;

/** What became of one session. */
export type OutcomeKind = (typeof OUTCOME_KINDS)[number];

/** What happened, and everything worth recording about it. */
export interface Outcome {
  kind: OutcomeKind;
  /** What to print: the harness's own words on a failure, its result on success. */
  message: string;
  /** The harness's own session id, which is not the claim id it was given. */
  sessionId: string | null;
  /** The harness's estimate, recorded as the estimate it is and never summed. */
  costUsd: number | null;
  turns: number | null;
  /** What the harness said it took, which is not what the runner timed. */
  durationMs: number | null;
  exitCode: number | null;
  /**
   * For an early ending, which signal ended it: `term` when SIGTERM sufficed,
   * `kill` when SIGKILL was needed or the platform has nothing gentler. Recorded
   * in the run log, where it separates a session that went quietly — whose files
   * are probably consistent — from one that did not.
   */
  signal: "term" | "kill" | null;
  /**
   * The session was refused a tool the runner itself supplied.
   *
   * Carried as a field rather than left in the message because a reader acts on
   * it: the workspace server is the one thing a session reaches with the
   * connection key, so a session refused it is the one outcome that points at
   * the key rather than at the work. Matching the prose to find that out would
   * tie a decision to a sentence written to be read by a person.
   *
   * **True as well when the workspace server never connected**, which is how a
   * key the server no longer accepts can also look from here.
   *
   * **False when only a connector's tools were refused, or only a connector
   * failed to connect.** A connector is reached through the machine's own login
   * and never with the connection key, so that says nothing about the key.
   */
  workspaceToolsRefused: boolean;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const numberOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const textOrNull = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/**
 * The sentence added when the harness refused a credential.
 *
 * The harness names the failure; this names the variable, because the harness
 * has no idea the value reached it from a configuration file naming one. Nothing
 * else is added to a harness's own words.
 */
export function credentialHint(variable: string | null): string {
  return variable === null
    ? "The harness is configured to use this machine's own signed-in account; check that it is still signed in."
    : `The credential came from ${variable}; check that it is set and current.`;
}

/**
 * The tools a session was refused, off the harness's own record of them.
 *
 * **Read defensively, because the shape of an entry is not pinned down.** What
 * matters is that there was at least one denial and, where the entry says so,
 * which tool it was about; an entry this build cannot read still counts as a
 * denial, since the alternative is to report a blocked session as a success on
 * the strength of not recognising a field.
 *
 * **Counted rather than merely named**, because the two readings a person makes
 * of a refusal are *it took one detour* and *it fought the whole way*, and a
 * list of names cannot tell them apart. One declined call in sixty-three is the
 * ordinary case and reads as noise; twenty is the run's story.
 */
export function deniedTools(value: unknown): { tool: string; count: number }[] {
  if (!Array.isArray(value)) return [];
  const counted: { tool: string; count: number }[] = [];
  for (const entry of value) {
    const name = isRecord(entry) ? (textOrNull(entry.tool_name) ?? textOrNull(entry.tool)) : textOrNull(entry);
    const said = name ?? UNNAMED_TOOL;
    const seen = counted.find((c) => c.tool === said);
    if (seen) seen.count += 1;
    else counted.push({ tool: said, count: 1 });
  }
  return counted;
}

/** What a denial entry is called when the entry itself does not say. */
export const UNNAMED_TOOL = "a tool it did not name";

const nameList = (names: readonly string[]): string =>
  names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

/**
 * Whether a refused tool belongs to a server the runner supplied.
 *
 * The prefix is enough because of `--strict-mcp-config`: the only MCP servers a
 * session can see are the ones written for it — the brain's, and any connector
 * the configuration names for the agent — so every `mcp__` tool in a denial
 * came from this program's own file and its own grant.
 *
 * **A denial this build could not read counts as one of ours**, for the reason
 * {@link deniedTools} reads defensively in the first place: the two answers are
 * loud and quiet, and choosing quiet on the strength of not recognising a field
 * is how a session that did nothing comes to be reported as having worked.
 */
export function isSuppliedTool(name: string): boolean {
  return name.startsWith("mcp__") || name === UNNAMED_TOOL;
}

/**
 * The server a refused MCP tool belongs to, read off the tool's own name
 * (`mcp__<server>__<tool>`), or null when the name does not say.
 */
export function serverOfTool(name: string): string | null {
  const match = /^mcp__(.+?)(?:__|$)/.exec(name);
  return match ? match[1] : null;
}

/**
 * Whether a refused tool is the brain's own, or one this build could not read.
 *
 * A connector's tool is supplied by the runner too, but it is not *the
 * workspace*: it is reached through the machine's login, so a refusal of it
 * neither points at the connection key nor leaves the session unable to report.
 */
export function isWorkspaceTool(name: string): boolean {
  if (name === UNNAMED_TOOL) return true;
  const server = serverOfTool(name);
  return server === null || server === MCP_SERVER_NAME;
}

/**
 * What to say when the session was refused a tool the runner itself supplied.
 *
 * **This one is terminal and it is the runner's own fault**: the workspace
 * server is how a session reads its instruction's subject, does the work and
 * says what it did, so a session refused it has nothing left to be doing. The
 * message says where the fix lives, and that is this program rather than the
 * person's machine — nothing they can change makes it right.
 *
 * **It names the server each refused tool belongs to.** A connector's tools
 * are supplied and granted by the runner as the brain's are, so a refusal of
 * one is the same kind of fault, but it is not a fault in the connection to
 * the brain and must not be reported as one: a person sent to check the
 * connection key over a refused document-store call is sent to the wrong place.
 */
export function permissionRefusedMessage(denied: readonly string[]): string {
  const plural = denied.length === 1 ? "it was refused" : "they were refused";
  const connectors = [...new Set(denied.filter((tool) => !isWorkspaceTool(tool)).map((tool) => serverOfTool(tool)!))];
  const workspace = denied.some(isWorkspaceTool);
  if (connectors.length === 0) {
    return (
      `The session was refused the workspace tools the runner handed it. It needed ${nameList(denied)}, and ${plural} — ` +
      `these come from the MCP file this program writes and the grant it passes with it, so a session refused them ` +
      `cannot read its instruction's subject or report what it did. This is the runner's own configuration, not the machine's.`
    );
  }
  const whose = `${connectors.length === 1 ? "its connector" : "its connectors"} ${nameList(connectors)}`;
  return (
    `The session was refused tools of ${workspace ? `the workspace and of ${whose}` : whose}, which the runner handed it. ` +
    `It needed ${nameList(denied)}, and ${plural} — ` +
    `every tool of a connector named for an agent is granted with the MCP file this program writes, so a refusal is the runner's own configuration, not the machine's` +
    (workspace ? "." : ", and it is not a fault in the connection to the brain.")
  );
}

/**
 * What to say about the harness's own tools a session was refused.
 *
 * **Not a verdict, and it must not read like one.** The session is told nobody
 * can approve anything and carries on, so this is a detour rather than an
 * ending — and it goes *after* the session's own report, because on a run that
 * finished, what the agent says it did is the thing worth reading and a notice
 * above it displaces the answer.
 *
 * **It offers no advice, deliberately.** Two different things arrive in
 * `permission_denials` and the object does not say which: a tool nobody
 * allowed, which a permissions rule would fix, and a single call the classifier
 * declined, which no rule reliably would — auto mode drops blanket `Bash(*)`
 * and wildcarded interpreter rules on entry, so the rule a person would reach
 * for first is the one it ignores. Telling somebody to write a rule when the
 * runner cannot tell which case it is sends them to do work that may do
 * nothing.
 *
 * The counts carry the meaning instead: one declined call is a detour, twenty
 * is a session that spent its budget arguing.
 */
export function toolsRefusedNote(denied: readonly { tool: string; count: number }[]): string {
  const named = denied.map(({ tool, count }) => `${count} ${tool} call${count === 1 ? "" : "s"}`);
  const total = denied.reduce((sum, { count }) => sum + count, 0);
  return `(${nameList(named)} ${total === 1 ? "was" : "were"} declined along the way; the session was told and carried on.)`;
}

/** The sentence for stdout that was not a result object. */
export const UNREADABLE_OUTCOME_MESSAGE =
  "The harness exited cleanly and printed something that was not a result object; nothing can be said about what it did.";

/** Whether a parsed value is the harness's result object, by the type it names itself with. */
function isResult(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && value.type === "result";
}

/**
 * The result object off a harness's stdout, or null.
 *
 * **Only an object that says `type: "result"`**, the last such line in the
 * output. A session's stdout is a stream of JSON lines — every message and tool
 * call, then the result — and a session killed or crashed part-way through its
 * last line leaves dozens of complete earlier ones. Accepting the last line that
 * parses would read one of those as the result, find no `is_error` on it, and
 * record a crashed session as `done` with no cost and no words. The single
 * object `--output-format json` prints carries the same type, so the rule holds
 * under either format.
 */
export function resultObject(stdout: string): Record<string, unknown> | null {
  const text = stdout.trim();
  if (text === "") return null;
  try {
    const whole: unknown = JSON.parse(text);
    if (isResult(whole)) return whole;
  } catch {
    // Not one object; read it line by line from the end, which is where the
    // result lands.
  }
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const value: unknown = JSON.parse(lines[i]);
      if (isResult(value)) return value;
    } catch {
      // Not this line either.
    }
  }
  return null;
}

/**
 * The servers a session was handed that never connected, read off the
 * `system/init` line its stream opens with, in the order that line lists them.
 *
 * **`failed` and `needs-auth` count, and `pending` does not.** A server can be
 * listed `pending` at init while it is still starting, and one that then
 * connects is a session that worked, so the absence of `connected` is not a
 * failure. `needs-auth` is how the harness lists an HTTP server that refused
 * its credential, which is what a key renewed or revoked under a running
 * runner looks like, and it never connects in a session nobody can sign in to.
 *
 * This is the fact the result object cannot carry: a session whose server never
 * connected has no tools from it, so nothing was refused, and every field on the
 * result says it succeeded.
 *
 * @returns the names, or an empty list when the stream holds no init line
 */
const NOT_CONNECTED = ["failed", "needs-auth"];

export function serversFailed(stdout: string): string[] {
  for (const line of stdout.split(/\r?\n/)) {
    // The init line is the first thing the session writes after any hooks, and
    // a cheap test spares parsing every tool result in a long session.
    if (!line.includes('"init"')) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(value) || value.type !== "system" || value.subtype !== "init") continue;
    if (!Array.isArray(value.mcp_servers)) return [];
    return value.mcp_servers.flatMap((server: unknown) =>
      isRecord(server) && NOT_CONNECTED.includes(server.status as string) && typeof server.name === "string" ? [server.name] : [],
    );
  }
  return [];
}

/**
 * The sentence for a session one of whose servers never connected. It names the
 * workspace server apart from the connectors, because only the workspace server
 * leaves the session with nothing to be doing.
 */
export function serversFailedMessage(failed: readonly string[]): string {
  const workspace = failed.includes(MCP_SERVER_NAME);
  const others = failed.filter((name) => name !== MCP_SERVER_NAME);
  const what = workspace
    ? others.length === 0
      ? "The session never connected to the workspace server, so it could not read its instruction's subject or report what it did."
      : `The session never connected to the workspace server or to ${others.length === 1 ? "its connector" : "its connectors"} ${nameList(others)}, so it could not read its instruction's subject or report what it did.`
    : `The session never connected to ${others.length === 1 ? "its connector" : "its connectors"} ${nameList(others)}, and ran without ${others.length === 1 ? "it" : "them"}.`;
  return what;
}

/** What the runner knows about a session that the harness's own output does not say. */
export interface SessionEnd {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  /** Who ended this session early: the runner stopping, or a person killing it. */
  stoppedBy: "runner" | "person" | null;
  /** Which signal ended the session, when one did. */
  signal: "term" | "kill" | null;
  /** Whether it ran on Windows, where nothing is asked before a session is ended. */
  windows: boolean;
  /** The variable the harness's credential came from, for the 401 sentence. */
  credentialVariable: string | null;
}

/**
 * The last sentence of every killed or stopped session's message.
 *
 * **A session cut short must not read as though nothing happened**, whether a
 * person killed it or the runner stopped under it. The session ran until it was
 * ended, and the runner does not know what it wrote in that time — it does not
 * look at the working tree, which is somebody's own checkout and holds their
 * edits as well as the session's.
 */
export const MAY_HAVE_CHANGED_FILES = "It may have changed files before it stopped.";

/**
 * What to say about a session a person killed, by how it ended.
 *
 * The thirty seconds is the grace `execute.ts` gives every early ending on
 * POSIX before SIGKILL; there is no grace on Windows, which is why that
 * platform has a sentence of its own rather than a figure.
 */
function killedMessage(end: SessionEnd): string {
  if (end.windows) return `You killed this session; on Windows it is ended at once. ${MAY_HAVE_CHANGED_FILES}`;
  if (end.signal === "kill") {
    return `You killed this session; it did not stop when asked and was ended after 30 s. ${MAY_HAVE_CHANGED_FILES}`;
  }
  return `You killed this session before it finished. ${MAY_HAVE_CHANGED_FILES}`;
}

/**
 * What became of one session.
 *
 * The order is the design and each branch closes a case the others do not:
 * a wall clock that fired is a timeout whatever the output says; a result object
 * is the answer whether the exit code agrees or not; a clean exit with no result
 * object is loud rather than successful; and a dirty exit with no result object
 * is a failure whose only words are the harness's stderr. A server that never
 * connected is read last, over whichever of those the session reached.
 */
export function readOutcome(end: SessionEnd): Outcome {
  const outcome = readEnding(end);
  // **A server that never connected fails a session that reports success, and
  // leads the account of one that failed anyway.** An ending the runner caused
  // (a stop, a kill, the wall clock) is a fact about the ending rather than the
  // work, so it stands as it is. A session that failed on its own keeps its own
  // diagnosis — a credential hint, a refusal, the harness's stderr — after the
  // sentence, since the missing server is the likelier cause but not the only
  // one. A failed workspace server is read as the key, as a refused workspace
  // tool is, so the caller reads the key again before the next unit.
  if (outcome.kind === "stopped" || outcome.kind === "killed" || outcome.kind === "timed-out") return outcome;
  const failed = serversFailed(end.stdout);
  if (failed.length === 0) return outcome;
  const sentence = serversFailedMessage(failed);
  const workspaceToolsRefused = outcome.workspaceToolsRefused || failed.includes(MCP_SERVER_NAME);
  if (outcome.kind === "done") {
    return { ...outcome, kind: "failed", workspaceToolsRefused, message: outcome.message === "" ? sentence : `${sentence} It said: ${outcome.message}` };
  }
  return { ...outcome, kind: "failed", workspaceToolsRefused, message: `${sentence} ${outcome.message}` };
}

/** What became of one session, read off its ending and its result object alone. */
function readEnding(end: SessionEnd): Outcome {
  const object = resultObject(end.stdout);
  const base = {
    sessionId: object ? textOrNull(object.session_id) : null,
    costUsd: object ? numberOrNull(object.total_cost_usd) : null,
    turns: object ? numberOrNull(object.num_turns) : null,
    durationMs: object ? numberOrNull(object.duration_ms) : null,
    exitCode: end.exitCode,
    signal: end.signal,
    // False for every branch but the one that sets it, below, and a server
    // that never connected, which `readOutcome` adds.
    workspaceToolsRefused: false,
  };

  // A session the runner stopped is neither a failure nor a timeout: the work
  // was not refused and its wall clock had not run out. Its own kind, so a run
  // log read later does not report a Ctrl-C as something the harness did. A
  // session a person killed is its own kind again, for the reason
  // `OUTCOME_KINDS` gives.
  //
  // **On Windows nothing is asked before a session is ended**, so no sentence
  // there may say the session *did not stop when asked*: `signal` reads `kill`
  // because `taskkill /F` is the only way to end a tree, not because a harness
  // ignored anything.
  if (end.stoppedBy !== null && !end.timedOut) {
    if (end.stoppedBy === "person") return { ...base, kind: "killed", message: killedMessage(end) };
    return {
      ...base,
      kind: "stopped",
      message: end.windows
        ? `The runner was stopping, so this session was ended before it finished; on Windows that happens at once. ${MAY_HAVE_CHANGED_FILES}`
        : end.signal === "kill"
          ? `The runner was stopping and this session did not stop when asked, so it was killed. ${MAY_HAVE_CHANGED_FILES}`
          : `The runner was stopping, so this session was stopped before it finished. ${MAY_HAVE_CHANGED_FILES}`,
    };
  }

  if (end.timedOut) {
    return {
      ...base,
      kind: "timed-out",
      message: end.windows
        ? "The session passed its wall clock and was ended; on Windows that happens at once."
        : end.signal === "kill"
          ? "The session passed its wall clock and did not stop when asked, so it was killed."
          : "The session passed its wall clock and was stopped.",
    };
  }

  if (object) {
    // `is_error` and `terminal_reason` are the two fields that say what
    // happened. `subtype` is not read: it says "success" on an authentication
    // failure, which is exactly the case this whole module exists to catch.
    const failed = object.is_error === true;
    const denied = deniedTools(object.permission_denials);

    // **A refusal is split by who is answerable for it, and the two answers are
    // genuinely different.** A tool the runner supplied and granted is this
    // program's own doing and leaves the session with nothing to be doing, so it
    // is a failure however cleanly the harness reported — every field on the
    // object says `success` in that case, which is what makes it worth catching
    // at all. A refusal of one of the harness's own tools is not: the session is
    // told nobody can approve anything and carries on, so it is a fact about the
    // run rather than a verdict on it, and reporting it as a failure would mean
    // reporting most sessions as failures for a command the classifier declined
    // and the agent worked around. A signal that fires on every run says
    // nothing.
    const supplied = denied.filter(({ tool }) => isSuppliedTool(tool));
    const harnessOwn = denied.filter(({ tool }) => !isSuppliedTool(tool));

    if (supplied.length > 0) {
      const alsoFailed = failed
        ? ` The harness also reported a failure: ${textOrNull(object.result) ?? textOrNull(object.terminal_reason) ?? "no reason given"}`
        : "";
      // The verdict is the runner's own grant, but the harness's refusals are
      // still carried: they are the same fact the other two branches report, and
      // a reader asking whether the session got anywhere before it was stopped
      // has nowhere else to learn it.
      const alsoDeclined = harnessOwn.length === 0 ? "" : ` ${toolsRefusedNote(harnessOwn)}`;
      return {
        ...base,
        kind: "failed",
        workspaceToolsRefused: supplied.some(({ tool }) => isWorkspaceTool(tool)),
        message: `${permissionRefusedMessage(supplied.map(({ tool }) => tool))}${alsoFailed}${alsoDeclined}`,
      };
    }

    if (!failed) {
      const said = textOrNull(object.result) ?? "";
      if (harnessOwn.length === 0) return { ...base, kind: "done", message: said };
      // The note trails. On a run that finished, the agent's own report is the
      // answer somebody came for, and a notice about a declined call put above
      // it is a notice standing in front of the answer.
      return { ...base, kind: "done", message: said === "" ? toolsRefusedNote(harnessOwn) : `${said}\n\n${toolsRefusedNote(harnessOwn)}` };
    }
    const said = textOrNull(object.result) ?? textOrNull(object.terminal_reason) ?? "the harness reported a failure";
    const unauthorized = object.api_error_status === 401;
    const words = unauthorized ? `${said} ${credentialHint(end.credentialVariable)}` : said;
    return {
      ...base,
      kind: "failed",
      // A refusal beside a failure is worth naming even though it is not the
      // verdict: it is the likeliest explanation of the failure a reader has.
      message: harnessOwn.length === 0 ? words : `${words} ${toolsRefusedNote(harnessOwn)}`,
    };
  }

  if (end.exitCode === 0) {
    return { ...base, kind: "unreadable", message: UNREADABLE_OUTCOME_MESSAGE };
  }

  const said = end.stderr.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0] ?? "";
  return {
    ...base,
    kind: "failed",
    message: said === "" ? `The harness exited with code ${end.exitCode ?? "unknown"} and said nothing.` : said,
  };
}

// `mdbrain run` — poll for the configured agents' work, and start one harness
// session for each unit of it.
//
// The command a person leaves running. That one fact decides three things here:
// **it never opens a browser** (a login on a machine nobody is watching is not a
// login, so a missing session is a refusal naming `mdbrain login`); **it holds
// rather than exits** when one agent cannot run, since the others still can; and
// **it says what it is doing continuously**, because a silent long-running
// process is indistinguishable from a stopped one.
//
// This file is the order and the impure edges: the timer, the session set, the
// queues, and the two presenters. Every decision it makes is somewhere else —
// `run/loop.ts` for who to ask and where work goes, `run/harness.ts` for what to
// spawn, `run/outcome.ts` for what a result means, `work/instruction.ts` for what
// the claim answered. That is what lets the whole of `run` be tested without a
// process, a socket or a terminal.
//
// **Nothing here writes to a stream directly once the presenter exists.** Every
// line after startup is an event, so the plain lines and the live view are two
// renderings of one set of facts rather than two accounts of them. The startup
// refusals below are the exception and are deliberately before any presenter: a
// `run` that cannot start has nothing to present.
//
// **A presenter can also ask, and this is the only place that answers.** A key
// pressed in the live view arrives here as a `ViewRequest` — *poll now*, *stop*
// — and what happens about it is decided in this file, beside the timer and the
// signals, exactly where the decision about a poll already lived. The presenter
// forwards a request and starts nothing itself, which is the same rule as
// before said in the one direction it had never had to be said in.

import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { CommandContext, CommandSpec } from "../cli.ts";
import { askForCount, askToStart, AuthError, claimWork, listAgents, listWorkspaceNames, signalBrains } from "../auth/api.ts";
import { signInAgainMessage } from "../auth/session.ts";
import { connectorNames, durationMs, POLL_MS, type AgentEntry, type Config, type HarnessId } from "../config/schema.ts";
import { loadConfig, readMcpText, suppliedConnectors, writeMcpConfig } from "../config/store.ts";
import { configPath, currentEnv } from "../config/paths.ts";
import { keyStorageLine, openConnectionKeyStore, type ConnectionKeyStore } from "../config/secrets.ts";
import { holdConnectionKeys, type HeldKey, type HeldKeys } from "../run/connection-keys.ts";
import { readWork, type WorkUnit } from "../work/instruction.ts";
import {
  answerPollNow,
  CLAIM_LIMIT,
  connectorHoldReason,
  connectorUncheckedReason,
  NO_LIMIT_NOTE_MS,
  noLimitNote,
  placeWork,
  planStartup,
  renamedAgents,
  rosterView,
  summaryLines,
  tickPlan,
  type RosterView,
  type Startup,
} from "../run/loop.ts";
import { credentialsCollide, harnessFor, unconnected, type SessionActivity } from "../run/harness.ts";
import { checkServers, runSession, type Stopper, type StopRegistry } from "../run/execute.ts";
import { diskInFlight, processAlive, type InFlightRecord, type InFlightStore } from "../run/inflight.ts";
import { leftBehindNote } from "../resume/rows.ts";
import { prepareResume, resumeSessionDefaults, type PreparedResume, type ResumeTarget } from "./resume.ts";
import { readOutcome, type Outcome } from "../run/outcome.ts";
import { renderPrompt } from "../run/prompt.ts";
import { appendRun, logRow, parseRunLog, readRunLog, runLogPath, type RecoveredUsage } from "../run/log.ts";
import {
  appendDiagnosis,
  redactSecrets,
  refusedMessage,
  refusedRow,
  runtimeFacts,
  startRow,
  stopRow,
  tooOldRow,
  type RefusedCall,
  type RefusedRow,
} from "../run/diagnosis.ts";
import { dayLine, plainPresenter, shortClaim, type Presenter, type RunEvent } from "../run/present.ts";
import { livePresenter } from "../run/screen.ts";
import type { KillRequest, ResumeRequest, ViewRequest } from "../run/keys.ts";
import { restoredRecent, resumableOutcome, type RecentRun } from "../run/view.ts";
import { desiredPresence, unitWork } from "../run/presence.ts";
import type { BotPresenceWork } from "@markdown-den/collab-core";
import { presenceLink, silentLink, type AgentIdentity, type PresenceLink, type PresenceLinkOptions } from "../run/realtime.ts";
import { socketUrl } from "../run/channel.ts";
import { signalLink, silentSignals, type SignalLink, type SignalLinkOptions } from "../run/signals.ts";
import { clearSignal, noSignal, SIGNAL_DEBOUNCE_MS, takeSignal, type SignalWindow } from "../run/signal.ts";
import { ANON_KEY, PROJECT_URL } from "../auth/project.ts";
import { readySession } from "./session.ts";
import { latestVersion } from "../upgrade/latest.ts";
import { isCompiledExecPath, type Channel } from "../upgrade/plan.ts";
import { VERSION_CHECK_TIMEOUT_MS, versionCheckDue, versionNoticeFor } from "../upgrade/notice.ts";
import { startupVerdict, type StartupAnswer } from "../upgrade/floor.ts";
import { CHANNEL, VERSION } from "../version.ts";

/**
 * The command to tell somebody to run again when a refusal reaches this one.
 *
 * Every refusal this file reports arrives underneath `mdbrain run` — the startup
 * roster read and the two polled calls alike — so the command to try again is
 * always this one, and naming any other would send them somewhere that cannot
 * reproduce what failed.
 */
const RUN_COMMAND = "mdbrain run";

/**
 * How long the runner waits to be told which brains to listen to before starting
 * without signalling.
 *
 * Short, because nothing depends on the answer: without it the runner polls, which
 * is what it did before signalling existed. The cost of waiting longer is paid by
 * the first poll, which is the one a person is actually watching for.
 */
const LISTEN_LOOKUP_TIMEOUT_MS = 5_000;

/**
 * How long a roster read asked again on the tick may take before it is dropped.
 *
 * Bounded and aborted for the reason the brain lookup is: a read that never
 * settles would hold the one-at-a-time guard for the life of the process, so the
 * retry that exists because startup could not read the roster would itself stop
 * ever asking.
 */
const ROSTER_AGAIN_TIMEOUT_MS = 10_000;

/** Who each agent in a roster is, by name: what a presence payload carries. */
function identitiesOf(agents: readonly { display_name: string; bot_user_id: string }[]): Map<string, AgentIdentity> {
  return new Map(agents.map((agent) => [agent.display_name, { userId: agent.bot_user_id, name: agent.display_name }]));
}

/**
 * The longest either socket may be left holding one access token.
 *
 * **The sockets are refreshed on the tick, and that is only safe while the poll
 * is far shorter than a token's life.** An access token lasts about an hour and
 * the interval is three quarters of one, so a token a socket is holding can
 * expire well before the tick that would have replaced it comes round. What that
 * costs is the whole feature and nothing visible: a work topic lost to a stale
 * token is a room the runner is no longer in, on a connection that stays up and
 * goes on answering heartbeats.
 *
 * So the wait between polls is taken in steps no longer than this, and a step
 * boundary hands both sockets a fresher token without counting or claiming
 * anything. It is not a clock of its own: it is the loop's own wait, cut into
 * lengths that cannot outlive a credential — three of them to an interval.
 */
export const TOKEN_UPKEEP_MS = 15 * 60_000;

/**
 * How much life a token must have left for the runner to keep holding it.
 *
 * **One upkeep step and a margin, because the sockets are only handed a token at
 * a step boundary.** Realtime closes a room at the exact second its token
 * expires, and the ordinary sixty-second margin is shorter than a step: a token
 * minted at one boundary is still usable at the next three and has already
 * expired by the fourth, so every refresh would land just after the close it was
 * meant to prevent, and every session running across the hour would lose its
 * roster entry. Refreshing once less than this remains puts the next boundary,
 * and the next tick, inside the token's life whatever the clock did between them.
 */
export const TOKEN_AHEAD_SECONDS = (TOKEN_UPKEEP_MS + 5 * 60_000) / 1_000;

/**
 * How many finished runs the runner remembers well enough to resume from the
 * view. More than the view draws, so a run still on screen is always one of them.
 */
const RESUMABLE_REMEMBERED = 20;

/**
 * What the command needs from outside itself, so a test can stand each one in.
 *
 * Every edge is here — the disk, the session, the three network calls, the
 * process, the clock and the terminal — because the value of this command is
 * entirely in its *order*, and an order that can only be exercised against a
 * real stack is one nobody exercises.
 */
export interface RunDeps {
  /** Whether a person is watching, which is the whole of the presenter choice. */
  isTTY: boolean;
  /**
   * Whether this is Windows, which decides how a session is spawned and
   * stopped and that the console window closing is a stop. One edge, handed
   * on to the session runner rather than read twice, so the signal wiring and
   * the spawn can never disagree about the platform — and a test on either
   * platform can ask for both answers.
   */
  isWindows: boolean;
  env: Record<string, string | undefined>;
  directoryExists: (path: string) => boolean;
  openKeyStore: () => Promise<ConnectionKeyStore>;
  loadConfiguration: typeof loadConfig;
  session: typeof readySession;
  roster: typeof listAgents;
  count: typeof askForCount;
  claim: typeof claimWork;
  /**
   * The startup question: may a runner of this version take work at all.
   *
   * An edge of its own rather than a third polled call, because it is asked
   * once and the two beside it are asked every tick — which is the difference
   * the floor rests on.
   */
  askToStart: typeof askToStart;
  /**
   * Writes one agent's MCP file from this binary's own constants, and answers
   * where it went.
   *
   * An edge because it is the one write to the config root `run` makes, and a
   * test that asserts the harness was pointed at the right file should not need
   * that file to be written under the person's real configuration.
   */
  writeMcpFile: typeof writeMcpConfig;
  /**
   * Starts a session only to learn which of its servers connected, and stops it.
   *
   * An edge because it spawns the harness: a test of which agents a failed
   * connector holds should not need a harness, an account or a connector.
   */
  checkServers: typeof checkServers;
  /**
   * An agent's MCP file as text, or null when it cannot be read — read when a
   * session starts, for the connectors the file holds at that moment. An edge
   * because it is a read of the config root, like the write beside it.
   */
  readMcpFile: (path: string) => Promise<string | null>;
  /** A fresh id for a session that is not a unit of work, which a connector check is. */
  newSessionId: () => string;
  /** Starts one harness session and answers what it left behind. */
  startSession: typeof runSession;
  /** Appends one row to the run log. */
  recordRun: typeof appendRun;
  /**
   * What an ended session spent, read back from its harness's own record, for
   * a session whose outcome carries no cost. An edge because it reads files
   * the harness wrote under the person's home, which a test must not.
   */
  recoverUsage: (harness: HarnessId, claim: string, from: Date, to: Date) => Promise<RecoveredUsage | null>;
  /**
   * The in-flight records: one written when a session's harness has started,
   * removed once its row is in the run log, so a session whose ending was never
   * recorded is exactly a session with a record.
   */
  inFlight: InFlightStore;
  /**
   * The run log's whole text, or nothing when there is none — read once at
   * start-up, for the recent runs the view opens with. An edge for the reason
   * `recordRun` is one: a test must not read the person's own log.
   */
  readRunLog: () => Promise<string>;
  /** Whether a pid is a live process, which is what tells a running session from a lost one. */
  isAlive: (pid: number) => boolean;
  /** This process, named in every record it writes as the session's owner. */
  pid: number;
  /**
   * Every check a resume asked for from the view makes, and the spawn it will
   * make — `mdbrain resume`'s own path, so the two doors cannot disagree about
   * what a resume is. An edge so a test can see the request without a harness.
   */
  prepareResume: (target: ResumeTarget, err: (line: string) => void) => Promise<PreparedResume | null>;
  /**
   * Appends one row to the diagnosis log — the start, a refusal, the stop.
   *
   * A separate edge from `recordRun` rather than a second use of it, because the
   * two files answer different questions and a test that wanted to assert one
   * would otherwise have to filter the other out of it.
   */
  recordDiagnosis: typeof appendDiagnosis;
  /** Waits, or resolves at once when something asks the loop to stop. */
  sleep: (ms: number, signal: { stopped: boolean; wake: (() => void) | null }) => Promise<void>;
  now: () => Date;
  /**
   * The presence connection, opened once the roster is known.
   *
   * An edge like the others, and for the same reason: what is worth exercising
   * here is *when* the runner asks to be present and what it does when the
   * socket is not there, neither of which should need a Realtime server to see.
   */
  openPresence: (options: PresenceLinkOptions) => PresenceLink;
  /**
   * This process's own nonce, so two runners of one agent are two roster
   * sessions rather than one they overwrite. An edge because it is randomness.
   */
  presenceNonce: () => string;
  /**
   * The brains to listen to for work signals, asked once at startup.
   *
   * An edge like the roster read beside it, and it fails the same way: a runner
   * that cannot be told which brains to watch listens to none and polls, which
   * is what it did before signalling existed.
   */
  listenTo: typeof signalBrains;
  /**
   * What those brains are called, so the working line can name one.
   *
   * Its own edge rather than a field on the lookup above, because it is allowed
   * to fail on its own: this answers a cosmetic question and the one above
   * decides whether the runner hears anything at all. A test stands this in to
   * assert the line without a database, and a failure here is a line with no
   * name on it rather than a session that did not start.
   */
  nameBrains: typeof listWorkspaceNames;
  /**
   * The listening connection, stood in by tests for the reason presence is: what
   * matters here is *what a signal does to the loop*, which should not need a
   * Realtime server to see.
   */
  openSignals: (options: SignalLinkOptions) => SignalLink;
  /**
   * What the latest published version is, or null when it could not be
   * established. The same lookup `upgrade` uses, on a period rather than on
   * demand — one implementation of the question, because two would eventually
   * disagree about what *latest* means.
   */
  lookupLatest: (signal: AbortSignal) => Promise<string | null>;
  /**
   * What this build is, which is what the notice is compared against and what
   * decides the remedy it names.
   *
   * Injected rather than read from `version.ts` at the point of use, because the
   * three facts together are an edge like any other: a test that could not vary
   * them could only ever assert the sentence this very binary would print.
   */
  build: { version: string; channel: Channel; isCompiled: boolean };
}

/** The sentences that end `run` before it has started. */
export function noConfigMessage(path: string): string {
  return `Nothing is configured; run \`mdbrain configure\`. The file would be at ${path}.`;
}
export const UNREADABLE_CONFIG_MESSAGE =
  "The configuration is there but could not be read. Check that it is readable, or run `mdbrain configure` again.";
export const ALL_HELD_MESSAGE =
  "Every configured agent is held, so there is nobody to ask for work. The lines above say why for each.";
/**
 * The other way there is nobody to ask for, and it is not a fault.
 *
 * Kept as its own sentence rather than a clause on the one above, because a
 * person who reads *held* goes looking for what is broken on this machine: an
 * unset variable, a directory that moved, a name the roster lost. Nothing is
 * broken here, the configuration is exactly what somebody asked for, and the
 * sentence has to say so and then name the command that does work.
 */
export const NOBODY_POLLS_MESSAGE =
  "Every agent configured here is identity-only, so there is nobody to ask for work. Run `mdbrain as <agent>` to drive one, or `mdbrain configure` to have one poll.";

/** The default sleeper: a timer that can be cut short by a stop. */
export function waitFor(ms: number, signal: { stopped: boolean; wake: (() => void) | null }): Promise<void> {
  if (signal.stopped) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(finish, ms);
    signal.wake = finish;
    function finish() {
      clearTimeout(timer);
      signal.wake = null;
      resolve();
    }
  });
}

const defaultDeps: RunDeps = {
  isTTY: process.stdout.isTTY === true,
  isWindows: process.platform === "win32",
  env: process.env,
  directoryExists: (path) => {
    try {
      return existsSync(path);
    } catch {
      return false;
    }
  },
  openKeyStore: () => openConnectionKeyStore(),
  loadConfiguration: loadConfig,
  session: readySession,
  roster: listAgents,
  count: askForCount,
  claim: claimWork,
  askToStart,
  writeMcpFile: writeMcpConfig,
  checkServers,
  readMcpFile: readMcpText,
  newSessionId: randomUUID,
  startSession: runSession,
  recordRun: appendRun,
  recoverUsage: (harness, claim, from, to) => harnessFor(harness).recoverUsage?.(claim, from, to, currentEnv()) ?? Promise.resolve(null),
  inFlight: diskInFlight,
  readRunLog: () => readRunLog(),
  isAlive: processAlive,
  pid: process.pid,
  // Built per call, because `resume.ts` reaches this module again through
  // `as.ts`, and a default read at load time would be read half-evaluated.
  prepareResume: (target, err) => prepareResume(resumeSessionDefaults(), target, err),
  recordDiagnosis: appendDiagnosis,
  sleep: waitFor,
  now: () => new Date(),
  lookupLatest: (signal) => latestVersion(fetch, undefined, signal),
  openPresence: presenceLink,
  presenceNonce: () => Math.random().toString(36).slice(2, 10),
  listenTo: signalBrains,
  nameBrains: listWorkspaceNames,
  openSignals: signalLink,
  build: { version: VERSION, channel: CHANNEL, isCompiled: isCompiledExecPath(process.execPath) },
};

/** One agent's live state: what is running for it, and what is waiting. */
interface AgentWork {
  running: boolean;
  /**
   * The brain of the unit being run, or null when nothing is.
   *
   * Kept beside the flag rather than derived from the queue, because presence
   * belongs to a particular roster and the flag alone does not say which one.
   */
  workspace: string | null;
  /**
   * The claim of the unit being run, or null when nothing is — what a kill
   * request's agent is checked against, so a request naming a session this
   * agent is not running is refused rather than acted on.
   */
  claim: string | null;
  /**
   * The unit being run, as the brain's roster names it, or null when nothing is.
   * Stamped with the `start` event's own moment, so the app and this screen
   * count one session's time from the same instant.
   */
  work: BotPresenceWork | null;
  queue: WorkUnit[];
}

/**
 * The command, with its dependencies handed in.
 *
 * The order is §5a's and each step's failure is one sentence and exit 1:
 * configuration, session, environment, roster, summary — and only then the loop.
 */
export async function runRun(deps: RunDeps, context: CommandContext): Promise<number> {
  const { out, err } = context;
  const once = context.flags.once === true;

  const loaded = await deps.loadConfiguration();
  if (loaded.kind === "none") {
    err(noConfigMessage(configPath()));
    return 1;
  }
  if (loaded.kind === "unreadable") {
    err(UNREADABLE_CONFIG_MESSAGE);
    return 1;
  }
  if (loaded.kind === "problem") {
    err(loaded.message);
    return 1;
  }
  const config = loaded.config;

  // Read once here so a signed-out runner refuses before it draws anything;
  // the tick reads it again each poll for the token, which is where a session
  // that ends mid-run is caught.
  const session = await deps.session(TOKEN_AHEAD_SECONDS);
  if (session.kind === "stop") {
    // Deliberately no inline login, unlike `configure`: this is the command a
    // service manager starts, and a browser opening on a machine nobody is
    // watching is not a login.
    err(session.message);
    return 1;
  }

  // The roster is read once. A change while running is picked up by a restart,
  // which is what a `configure` ends in anyway — and polling it would be a
  // second network call per tick to answer a question that almost never changes.
  let roster: RosterView | null = null;
  let rosterById = new Map<string, string>();
  // Who each agent *is*, which is what a presence payload carries. Empty when
  // the roster could not be read — and an empty one is why a runner that started
  // anyway publishes nothing rather than publishing a guess.
  let identities = new Map<string, AgentIdentity>();
  try {
    const agents = await deps.roster(session.accessToken);
    roster = rosterView(agents);
    rosterById = new Map(agents.map((a) => [a.display_name, a.id]));
    identities = identitiesOf(agents);
  } catch (cause) {
    const refused = cause instanceof AuthError ? signInAgainMessage(cause.status, RUN_COMMAND) : null;
    if (refused) {
      // Redacted for the same reason the polled calls' words are: this is a body
      // written by whatever answered, and a proxy or gateway that echoes the
      // request echoes the bearer token with it. The roster is the third call
      // authorised the same way, so it carries the same risk.
      err(`${refused} (the server said: ${redactSecrets((cause as Error).message)})`);
      return 1;
    }
    // Unreachable is not a reason to refuse to start: the poll will fail and say
    // so, and a runner that would not start because the roster read timed out is
    // a runner that needs a person present to survive a network blip.
    // Redacted like the refusal above it, and this is the branch that needed it
    // more: a refusal is the auth server's own words, while *unreachable* is
    // whatever answered instead — a proxy or a gateway, which is exactly the kind
    // of thing that echoes the request it could not forward, bearer and all.
    err(`Could not read the roster: ${redactSecrets((cause as Error).message)}. Starting anyway; a configured name that no longer exists will simply receive no work.`);
  }

  const written = await writeMcpFiles(deps, config, planStartup(config, deps.env, deps.directoryExists, roster));
  const { mcpFiles } = written;

  let keyStore: ConnectionKeyStore;
  try {
    keyStore = await deps.openKeyStore();
  } catch (cause) {
    err(`Could not open the connection key store: ${(cause as Error).message}`);
    return 1;
  }

  // Read now, once, rather than when each session starts. macOS is the only
  // backend that puts a permission dialog in front of a read, and a dialog per
  // unit is a runner that cannot be left alone — which is the one thing this
  // program is for. Raised here it meets the person who has just typed the
  // command; raised from a session it meets an empty chair.
  //
  // **Only the agents this process will ask for work**, which is also every
  // agent that can reach a session: a held or identity-only agent gets no queue,
  // so a key read for it would be a dialog raised for work that cannot happen.
  //
  // A failure is kept rather than raised. It is reported as the unit's own
  // outcome when one arrives, exactly as a failed read from inside the session
  // was, so nothing about how a missing or unreadable key reads on screen moves
  // with the read itself.
  const keys = await holdConnectionKeys(
    keyStore,
    written.startup.asking.map((agent) => config.agents[agent].id),
  );

  // After the keys, because a check starts the harness with the agent's whole
  // identity and the key is part of that; before anything is drawn or claimed,
  // because an agent it holds must never be asked for.
  const startup = await checkConnectors(deps, config, written.startup, mcpFiles, keys);

  // **Read before anything is drawn, and read once.** The records serve both the
  // start-up note and which restored runs offer `r`, and the log is what those
  // runs are drawn from. Either one unreadable is silent: both are a courtesy,
  // and the run does not depend on them.
  let records: InFlightRecord[] | null = null;
  try {
    records = await deps.inFlight.list();
  } catch {
    records = null;
  }
  // **Only a record whose config entry is still under its own name can make a
  // restored run resumable.** `r` resolves the row's agent by name, and a name
  // deleted and made again belongs to a different agent, which must never be
  // handed another agent's transcript. The picker, which resolves by entry id,
  // still offers such a session.
  const ownRecords = (records ?? []).filter((record) => config.agents[record.agent]?.id === record.agentEntryId);
  // Only for the live view: the plain presenter, which is a log of this
  // process, says nothing of earlier runs, so reading the log for it would be
  // work thrown away on every start under a service manager or a cron.
  let restored: RecentRun[] = [];
  if (deps.isTTY) {
    try {
      restored = restoredRecent(parseRunLog(await deps.readRunLog()), ownRecords);
    } catch {
      restored = [];
    }
  }
  /**
   * The claims `r` resumes from a record on disk, which another window may
   * dismiss or finish meanwhile: a restored run's, and one this process kept
   * after an ending that cut it short.
   */
  const recordedClaims = new Set(restored.filter((run) => run.resumable).map((run) => run.claim));

  // The restored runs are the live view's starting state rather than events.
  const presenter: Presenter = deps.isTTY ? livePresenter(out, deps.now, restored) : plainPresenter(out, deps.now);
  // Every event is stamped once, here, and the same stamp is what the log prints
  // and what the screen remembers — so a row and a line cannot disagree about
  // when something happened.
  //
  // **The date is announced by the runner rather than invented by a presenter**,
  // which is why it goes through `say` at all: a presenter that decided when to
  // print a date would be originating a fact, and the one thing a presenter may
  // originate is what the person asked for. `dayLine` holds the decision and is
  // pure; this holds only the stamp it last announced against.
  let announced: Date | null = null;
  /**
   * Hand one event to the presenter.
   *
   * @param at the event's moment, when the caller has already read the clock
   *   for it, so a value it derived from that reading agrees with the screen
   */
  const say = (event: RunEvent, at: Date = deps.now()) => {
    const date = dayLine(announced, at);
    if (date !== null) {
      announced = at;
      presenter.present({ kind: "day", date }, at);
    }
    presenter.present(event, at);
  };

  for (const agent of startup.asking) say({ kind: "configured", agent });
  for (const held of startup.held) say({ kind: "held", agent: held.agent, reason: held.reason });
  for (const renamed of renamedAgents(config, rosterById)) {
    say({
      kind: "note",
      message: `${renamed.configuredAs} is now called ${renamed.nowCalled} in the roster. Run \`mdbrain configure\` so the two agree; until then it will receive no work.`,
    });
  }
  // **Said only on the fallback, and that is a change of venue rather than a
  // deletion of the notice.** `keyStorageLine` is the one surface that tells a
  // person their connection keys are in a plaintext file rather than the
  // keychain they assumed, so the fallback branch has to be said somewhere a
  // person will meet it — and `run` is the command they leave running. The
  // keychain branch is news to nobody and cost a line on every start; it is
  // still said by `configure`, where somebody is asking rather than being told.
  const keyStorage = keyStore.backend.kind === "keychain" ? null : keyStorageLine(keyStore.backend);
  say({ kind: "summary", lines: summaryLines(startup, runLogPath(), keyStorage, loaded.oldLimits === true) });

  // **What can be picked up is said, and nothing is done about it.** A session
  // with a record and no live process is one a crash left behind or one kept
  // after an ending that cut it short, and the person is told where to pick it
  // up. Resuming it here would be the unattended resume that is ruled out, and
  // re-running its claim would be delivering a unit twice.
  if (records !== null) {
    const left = leftBehindNote(records, (pid) => pid !== deps.pid && deps.isAlive(pid));
    if (left !== null) say({ kind: "note", message: left });
  }

  // Declared before the connection rather than beside the loop's other flags,
  // because the connection can report a state during its own construction — a
  // runtime with no WebSocket at all says so immediately — and a guard that was
  // not yet initialised would turn a missing socket into a crash at startup.
  /** Whether the presenter is still drawing, which is what may still be said to. */
  let presenting = true;

  // Dialled here, before the first poll and before any work exists, because the
  // point of the connection is that it has been up and has reconnected by the
  // time anything depends on it. Only the agents that will actually be asked for
  // work get one: a held agent can never run, so a socket for it would be a
  // connection held open for a roster entry that cannot happen.
  //
  // **Nothing about this can end the run.** A socket that will not connect costs
  // the roster dot and nothing else, because work still arrives entirely by poll.
  //
  // The nonce is drawn once, here, because a link opened again later for a roster
  // that could not be read at startup is still this process's session: two keys
  // for one runner would be two roster entries for one agent.
  const nonce = deps.presenceNonce();
  const dialPresence = (token: string, who: ReadonlyMap<string, AgentIdentity>): PresenceLink => {
    try {
      return deps.openPresence({
        url: socketUrl(PROJECT_URL, ANON_KEY),
        accessToken: token,
        identities: new Map([...who].filter(([agent]) => startup.asking.includes(agent))),
        nonce,
        onState: (state) => {
          if (presenting) say({ kind: "connection", state });
        },
        now: () => deps.now().getTime(),
        random: Math.random,
      });
    } catch (cause) {
      // A connection that could not even be built is the same fact as one that
      // will not dial, and is answered the same way: one line, and the run goes
      // on. This is the only place the rule has to be enforced rather than
      // followed, because everything past construction reports rather than throws.
      say({
        kind: "note",
        message:
          `Presence could not be started: ${(cause as Error).message}. Agents will not appear in a roster; work still arrives by poll.`,
      });
      return silentLink;
    }
  };
  let presence: PresenceLink = dialPresence(session.accessToken, identities);
  /**
   * Whether the run has closed presence for good. Checked by the roster read the
   * tick may still have in flight, which must not dial a link after the run has
   * recorded its ending — whichever way it ended.
   */
  let presenceOver = false;
  const closePresence = () => {
    presenceOver = true;
    presence.close();
  };
  /** The freshest token the run has handed the sockets, for a link dialled later. */
  let heldToken = session.accessToken;
  /**
   * Whether the startup roster read failed, which is the one case in which an
   * empty set of identities is a gap rather than an answer. A roster that was
   * read and names none of these agents is asked about by nobody.
   */
  let rosterUnread = roster === null;

  /**
   * Write one diagnosis row, never letting it become the reason anything failed.
   *
   * The whole point of the file is to explain a failure, so a run that refused to
   * proceed because it could not open its own notebook would have turned a
   * diagnostic into an outage. A failed write is one note and the run carries on.
   */
  const record = async (row: Parameters<typeof appendDiagnosis>[0]) => {
    try {
      await deps.recordDiagnosis(row);
    } catch (cause) {
      say({ kind: "note", message: `The diagnosis log could not be written: ${(cause as Error).message}` });
    }
  };

  // Written before the all-held refusal below rather than after it: a run that
  // starts and immediately finds nobody to ask is exactly a run somebody will
  // later want a record of, and it is one of the two shapes this whole file
  // exists for — the other being a key store that turned out to be the wrong one.
  await record(
    startRow(deps.now(), {
      // The same three facts the notice is compared against, read from the one
      // seam that holds them rather than from `version.ts` a second time: two
      // readings of one build are two things that can disagree, and the run
      // writing this row is the run the notice is about.
      version: deps.build.version,
      channel: deps.build.channel,
      compiled: deps.build.isCompiled,
      runtime: runtimeFacts(),
      keyStore: keyStore.backend.kind,
      keyStoreWhere: keyStore.backend.where,
      configPath: configPath(),
      asking: [...startup.asking],
      held: startup.held.map((h) => ({ agent: h.agent, reason: h.reason })),
      attended: [...startup.attended],
      pollMs: POLL_MS,
    }),
  );

  // **Asked once, here, and never again.** A run already in flight is never
  // refused for being old — not mid-tick, not at all — so the question belongs
  // to starting rather than to polling, and the two polled calls carry no floor
  // at all. The lag that buys is accepted in exchange for never stopping work
  // that is already going.
  //
  // **Silence is not a verdict.** A route that is unreachable, a server that
  // errors, a network that is down: the run starts, exactly as the version
  // notice says nothing when its own lookup fails. A runner that refused to
  // start because a request timed out would turn one outage into a fleet-wide
  // stop.
  let answer: StartupAnswer;
  try {
    answer = { kind: "answered", ...(await deps.askToStart(session.accessToken)) };
  } catch (cause) {
    answer = { kind: "unasked", detail: (cause as Error).message };
  }
  const verdict = startupVerdict(answer, deps.build.channel, deps.build.isCompiled);
  if (verdict.kind === "too-old") {
    // Its own row rather than a `refused` one, and no stop row after it: this
    // *is* the ending, and a stop row would record a run that never started.
    await record(
      tooOldRow(deps.now(), {
        version: deps.build.version,
        received: verdict.sent,
        minimum: verdict.minimum,
        said: verdict.said,
      }),
    );
    closePresence();
    await presenter.stop();
    err(verdict.message);
    return 1;
  }

  if (startup.asking.length === 0) {
    // Told apart by whether anything is actually held: a machine with one held
    // agent and three identity-only ones has something to fix, and the held
    // lines are what says what, so that case keeps the held sentence.
    const nothingWrong = startup.held.length === 0 && startup.attended.length > 0;
    await record(stopRow(deps.now(), nothingWrong ? "none-polling" : "all-held", 1, 0));
    await presenter.stop();
    err(nothingWrong ? NOBODY_POLLS_MESSAGE : ALL_HELD_MESSAGE);
    return 1;
  }

  const work = new Map<string, AgentWork>();
  for (const agent of startup.asking) work.set(agent, { running: false, workspace: null, claim: null, work: null, queue: [] });
  /**
   * Tell the connection who should be present, read off the running flags.
   *
   * **Called after a flag changes rather than instead of changing one**, which is
   * the whole of the rule that presence follows the stretch and not the unit: the
   * flag goes false and true again between two queued units with no gap, so an
   * answer computed from the flags on both sides of that is unbroken, while one
   * built from the done and start events would not be.
   */
  const settlePresence = () => presence.want(desiredPresence(work));
  const busy = () => new Set([...work].filter(([, w]) => w.running).map(([agent]) => agent));
  const depths = () => new Map([...work].map(([agent, w]) => [agent, w.queue.length]));

  const stop = { stopped: false, wake: null as (() => void) | null };
  /**
   * The check in flight, so a stop can cut it short rather than be held by it.
   *
   * **This program sets an exit code and lets the event loop drain rather than
   * calling `process.exit`**, which is what makes an outstanding request a thing
   * that delays the prompt instead of a thing that is discarded.
   */
  let versionCheckAbort: AbortController | null = null;
  /**
   * The brain-name read's, held for exactly the same reason.
   *
   * It is bounded by a timer, which abandons the *wait* — but a `fetch` nothing
   * cancels is still outstanding, and this program lets the event loop drain
   * rather than calling `process.exit`. So a Ctrl-C in the seconds after startup
   * would leave the prompt waiting on a request for a field that decorates a
   * line.
   */
  let brainNameAbort: AbortController | null = null;
  /** Abandon both, if there are any. A stop and the last line each reach for this. */
  const abortVersionCheck = () => {
    versionCheckAbort?.abort();
    brainNameAbort?.abort();
  };
  /** Whether a tick is in flight, which is what a second poll would collide with. */
  let polling = false;
  /** When a poll a person asked for was last taken, for the minimum spacing. */
  let lastAskedAt: number | null = null;
  /**
   * Whether the loop will poll again, said once and never taken back.
   *
   * **`run` spends real time in a state where no poll is coming**, and it is not
   * a moment: `--once` waits out the sessions its single tick started, a session
   * the server has ended leaves the loop the same way, and a stop waits each
   * running session out to its grace period. All three can run for minutes with
   * the view still on screen. Without this the countdown would count down to a
   * poll that never comes, and a key pressed then would be reported as taken and
   * do nothing at all.
   */
  let finishing = false;

  /**
   * A poll a person asked for that the loop has not acted on yet.
   *
   * **The wake is the fast path and this is the guarantee.** Waking the sleeper
   * is what cuts a wait short, and it is enough today: nothing awaits between a
   * tick ending and the next wait beginning, so a keypress — which arrives on an
   * I/O callback — cannot land in that gap with no wait to cut short. But that
   * is a property of where the awaits currently are rather than of the design,
   * and the failure it protects against is a bad one: a request reported as
   * taken that silently does nothing for a whole interval. So the loop is told
   * to skip the wait it was about to start, and the promise *a taken request
   * causes a poll* stops resting on an argument about scheduling.
   */
  let pollAsked = false;
  /**
   * Where the work signal's debounce stands, and the timer carrying it out.
   *
   * **A signal asks for a read and never for a claim.** All it does is end the
   * wait the loop is sitting in, exactly as a keypress does, after which the tick
   * counts and claims under its own credentials against its own cursor. So a
   * signal that is forged, duplicated, or simply wrong costs one read.
   */
  let signalWindow: SignalWindow = noSignal;
  let signalTimer: ReturnType<typeof setTimeout> | null = null;
  /** When a signal last caused a read, which is what the floor is measured from. */
  let lastSignalReadAt: number | null = null;
  const sessions = new Set<Promise<void>>();
  // Every running session registers here. **Ctrl-C does not reach them on its
  // own**: each child is spawned into its own process group so that killing it
  // reaches the tools it started, and the price of that is that the terminal's
  // signal never arrives — on Windows because each has a console of its own
  // instead. Without this the runner would exit while its harness
  // sessions carried on with no terminal and nobody watching.
  //
  // **Kept under the claim of the session each one ends**, which is what lets a
  // person end one session while every other keeps running: shutdown fires
  // them all, and a kill looks one up by the name its request carries.
  const stoppers = new Map<string, Stopper>();
  /**
   * The claims a kill has fired for, until their sessions end — so a second kill
   * of one session is refused with a sentence rather than met by the silent
   * no-op a stopper that already fired would give.
   */
  const killed = new Set<string>();
  /** The registry one session is handed: its stopper is kept under its own claim. */
  const sessionStopFor = (claim: string): StopRegistry => (stopper) => {
    stoppers.set(claim, stopper);
    return () => {
      if (stoppers.get(claim) === stopper) stoppers.delete(claim);
    };
  };
  let anyFailed = false;
  /** How many sessions this process started, so a stop row reads as a history rather than a list. */
  let sessionsStarted = 0;
  /**
   * The workspace and brain of each finished run the view could ask to resume,
   * by claim — what the record a resume writes needs and the view's row does
   * not carry. Bounded, because the view itself remembers only a handful.
   */
  const resumable = new Map<string, { workspace: string; brain: string | null; cwd: string }>();
  // **A restored run that offers `r` is resumed through the same branch as a
  // live one**, so its claim goes into the same map, from the record that made
  // it resumable — which holds exactly what a run ending in this process puts
  // there. Only the restored runs, which are at most the view's own handful.
  for (const run of restored) {
    const record = run.resumable ? ownRecords.find((candidate) => candidate.claim === run.claim) : undefined;
    if (record !== undefined) resumable.set(run.claim, { workspace: record.workspace, brain: record.brain, cwd: record.cwd });
  }
  /** Whether a resume is being prepared or is running, so a second `r` is refused. */
  let resuming = false;
  /**
   * Whether a resumed session has the terminal, which is when an interrupt is
   * the person's and not the runner's.
   */
  let holdingTerminal = false;

  /**
   * Run one unit to its end, then start whatever was waiting behind it.
   *
   * Recursive on purpose rather than a loop: *the next unit starts when this one
   * ends* is the whole of the queue's behaviour, and expressing it here keeps the
   * agent's `running` flag and the queue in step without a second place that
   * clears it.
   */
  const startUnit = async (agent: string, entry: AgentEntry, unit: WorkUnit): Promise<void> => {
    const state = work.get(agent)!;
    state.running = true;
    state.workspace = unit.instruction.workspace;
    state.claim = unit.instruction.claim;
    // Read once, for both the roster and the screen: the row's *running* figure
    // counts from the `start` event's moment, and the roster's from this.
    const startAt = deps.now();
    state.work = unitWork(unit.kind, unit.instruction.file, startAt);
    settlePresence();
    sessionsStarted += 1;
    say({
      kind: "start",
      agent,
      claim: unit.instruction.claim,
      unitKind: unit.kind,
      seq: unit.seq,
      workspace: unit.instruction.workspace,
      // Already in hand: the same `file.path` is substituted into the prompt two
      // lines from here, so this is a value this path already reads rather than
      // one being plumbed to it.
      file: unit.instruction.file?.path ?? null,
      brain: brainNames.get(unit.instruction.workspace) ?? null,
      // The unit's own envelope moment, which is when the event was written
      // rather than when it was claimed. Already in hand for the same reason the
      // path is: the claim answered with it and nothing read it.
      recordedAt: unit.at,
    }, startAt);

    const startedAt = deps.now();
    // Every failure `oneSession` anticipates comes back as an outcome, so a throw
    // here is something underneath it that nobody expected — a spawner that
    // rejects rather than reporting, an argument builder meeting a shape it
    // cannot render. Turned into an outcome rather than allowed out, because
    // everything that ends this unit sits below this line: the running flag, the
    // queue behind it, and the announcement that frees the agent. Allowed out,
    // none of those run and the queue behind the unit is stranded — and what is
    // left of the failure then depends on timing rather than on the failure. The
    // caller discards the rejection it derives, so a session already dropped from
    // the set the run waits out is never observed at all; one still in that set
    // ends the run instead, with a stop row reading `threw` that names no unit.
    // Under `--once` it is the second. An outcome is the only shape that says
    // which unit failed and why.
    // Read before the session rather than inside the reporting below, because
    // it is also what decides whether the failure that follows was about the key.
    const heldKey = keys.held(entry.id);
    const claim = unit.instruction.claim;
    const brain = brainNames.get(unit.instruction.workspace) ?? null;
    // **Written once the harness has started and not before**, so a session that
    // never spawned leaves no record offering a transcript that does not exist.
    // Held as a promise, because the removal below has to come after it however
    // quickly the session ends.
    const inFlight: { written: Promise<boolean> | null; record: InFlightRecord | null } = { written: null, record: null };
    // Whether the harness started at all, which is whether a transcript of this
    // session can exist for its cost to be read from.
    let spawned = false;
    // **Armed only for an agent with no wall clock, and fired at most once.** A
    // session with a limit ends at it, so there is nothing to warn about; one
    // without has nothing but this to say it is still going.
    let noLimitTimer: ReturnType<typeof setTimeout> | null = null;
    const onSpawned = (harnessPid: number | undefined) => {
      spawned = true;
      if (entry.limits.wallClock === undefined) {
        noLimitTimer = setTimeout(() => say({ kind: "note", message: noLimitNote(agent, claim) }), NO_LIMIT_NOTE_MS);
        noLimitTimer.unref?.();
      }
      inFlight.record = {
        claim,
        agentEntryId: entry.id,
        agent,
        workspace: unit.instruction.workspace,
        brain,
        cwd: entry.cwd,
        startedAt: deps.now().toISOString(),
        ownerPid: deps.pid,
        harnessPid: harnessPid ?? null,
        resumes: 0,
        ended: null,
        endedAt: null,
      };
      inFlight.written = deps.inFlight
        .write(inFlight.record)
        .then(
          () => true,
          (cause: unknown) => {
            // A note and never a failure, the rule the run log has: the session
            // is running either way, and only its recoverability is lost.
            say({ kind: "note", message: `The in-flight record could not be written: ${(cause as Error).message}` });
            return false;
          },
        );
    };
    // The count is this session's, kept here rather than in the view, so the
    // event carries a fact the runner holds and the screen only draws it.
    let toolCalls = 0;
    const onActivity = (activity: SessionActivity) => {
      toolCalls += activity.calls;
      say({ kind: "activity", agent, claim, label: activity.label, toolCalls });
    };
    let outcome: Outcome;
    try {
      outcome = await oneSession(deps, heldKey, mcpFiles, entry, unit, sessionStopFor(claim), onSpawned, onActivity);
    } catch (cause) {
      outcome = spawnFailed(`the session could not be run: ${(cause as Error).message}`);
    }
    if (noLimitTimer !== null) clearTimeout(noLimitTimer);
    const endedAt = deps.now();
    const elapsed = endedAt.getTime() - startedAt.getTime();

    // **A session cut short still spent money.** A stop, a time-out or a kill
    // ends the harness before it prints the result its cost is read from, so
    // the cost is read back from its transcript instead, now, while the
    // transcript exists and is final. Keyed on the missing number rather than
    // on the outcome, so any ending without a reported cost is covered. A
    // failure to read leaves the row with no cost.
    let recovered: RecoveredUsage | null = null;
    if (spawned && outcome.costUsd === null) {
      try {
        recovered = await deps.recoverUsage(entry.harness, claim, startedAt, endedAt);
      } catch {
        recovered = null;
      }
    }

    try {
      await deps.recordRun(logRow(unit, outcome, startedAt, endedAt, recovered));
    } catch (cause) {
      // The work happened. Losing the record of it is smaller than reporting an
      // outcome that did not occur, so this is a note rather than a failure.
      say({ kind: "note", message: `The run log could not be written: ${(cause as Error).message}` });
    }
    // **After the row, whatever the outcome, and whether or not the row was
    // written.** A session that finished, or never ran, has nothing to pick up,
    // so its record goes. Any other ending cut a session short, so its record is
    // kept, **disowned** — nothing runs it now — with its ending on it: that is
    // what keeps it resumable once this runner has gone, by `mdbrain resume` and
    // by the next run's view. A disowned record is the shape a resume that ended
    // badly already leaves, so no reader of the records meets a new state.
    //
    // On a stop this is inside the wait for every session, so a stop leaves its
    // sessions' records kept. A second interrupt exits at once, and a session
    // whose ending was not yet written keeps the record it had, owned by a dead
    // process, which every reader already takes to mean *never ended*.
    if (inFlight.written !== null && inFlight.record !== null && (await inFlight.written)) {
      if (resumableOutcome(outcome.kind)) {
        try {
          await deps.inFlight.write({ ...inFlight.record, ownerPid: null, harnessPid: null, ended: outcome.kind, endedAt: endedAt.toISOString() });
          recordedClaims.add(claim);
        } catch (cause) {
          say({ kind: "note", message: `The in-flight record could not be kept: ${(cause as Error).message}` });
        }
      } else {
        try {
          await deps.inFlight.remove(claim);
        } catch (cause) {
          say({ kind: "note", message: `The in-flight record could not be removed: ${(cause as Error).message}` });
        }
      }
    }
    if (resumableOutcome(outcome.kind)) {
      resumable.set(claim, { workspace: unit.instruction.workspace, brain, cwd: entry.cwd });
      // Oldest first in a Map's order, so the first key is the one to let go of.
      if (resumable.size > RESUMABLE_REMEMBERED) resumable.delete(resumable.keys().next().value!);
    }

    // **Only `done` is `done`.** Every other ending goes out as `failed`, which
    // already names its kind, so a stopped or killed session reads as what it
    // was on both presenters rather than as a session that finished.
    if (outcome.kind === "done") {
      say({
        kind: "done",
        agent,
        claim: unit.instruction.claim,
        ms: elapsed,
        costUsd: outcome.costUsd,
        turns: outcome.turns,
        message: outcome.message,
      });
    } else {
      // A stop and a kill are somebody's decision rather than the work going
      // wrong, so neither turns a `--once` exit code red.
      if (outcome.kind !== "stopped" && outcome.kind !== "killed") anyFailed = true;
      say({ kind: "failed", agent, claim: unit.instruction.claim, outcome: outcome.kind, ms: elapsed, message: outcome.message });
    }

    // **The two failures the connection key could explain, and no others.**
    // There is one re-read for each agent in a run, so spending it is a decision
    // rather than a reflex: a session that would not spawn, a prompt that would
    // not render or a harness credential that went away all end as
    // `spawn-failed` and none of them says anything about the key, while the two
    // below say nothing else.
    //
    // *No key to hand it* is this run's own held value, which may simply be
    // older than a `mdbrain configure` that has since minted one. *Refused the
    // workspace tools* is the session reaching the one server the key opens and
    // not getting in, which is what a key renewed under a running runner looks
    // like from here.
    //
    // *Refused* includes a workspace server that never connected at all,
    // which the session's init line reports: a renewed key is the likeliest
    // reason, and that session would otherwise read as a success with nothing
    // done.
    //
    // **After the outcome has been said and before the queue advances**: the
    // screen shows what failed before a dialog can appear over it, and the unit
    // waiting behind this one is started with whatever the re-read returned.
    if (heldKey.kind !== "key" || outcome.workspaceToolsRefused) {
      await keys.rereadAfterFailure(entry.id);
    }

    state.running = false;
    state.workspace = null;
    state.work = null;
    state.claim = null;
    killed.delete(claim);
    settlePresence();
    // No retry, on any outcome. The claim is already spent, and a second attempt
    // would be a promise the layer above cannot honour.
    const next = state.queue.shift();
    // **A kill does not hold the queue: the next unit starts in this same turn,
    // as after any ending.** What stops that reading as the kill failing is
    // this sentence, said before the next unit's `start` so both presenters
    // read the kill and then the queue moving on.
    if (outcome.kind === "killed") {
      const moving = next !== undefined && !stop.stopped;
      say({
        kind: "note",
        message: `killed ${agent}'s session (claim ${shortClaim(claim)})${moving ? "; starting its next queued unit" : ""}`,
      });
    }
    if (next && !stop.stopped) {
      await startUnit(agent, entry, next);
      return;
    }
    // Nothing queued behind it, so this agent is free now rather than at the next
    // poll — and that is a fact only this line is in a position to announce. The
    // recursive call above returns before reaching here, so a queue draining unit
    // by unit says it once, at the end, rather than after each one.
    onAgentFreed();
  };

  /** Set when the session is over, which is the one thing that ends the loop early. */
  let sessionEnded: string | null = null;

  /**
   * Whether a failed call means the session is gone rather than the network is.
   *
   * The distinction is the difference between one line and the end of the run: a
   * request that never got a verdict is tried again next poll, while a server
   * that refused the token will refuse every later tick for the same reason. A
   * revocation reported as a network blip is the worst of the two mistakes —
   * the runner would poll for days printing *could not be read* and starting
   * nothing, and exit 0 when finally stopped.
   *
   * **What it says on the way out is not a description of what it does.** Ending
   * the run is still the answer to a refusal this program cannot interpret. But
   * the sentence it ends with recommends starting the runner again before
   * re-authenticating, because that is the recovery that works: the same stored
   * session is routinely accepted by the next invocation, and a login spent on a
   * session that was never over is one wasted per machine.
   *
   * @param call which of the two polled calls this was, which is the half of the
   *   sentence that used to be missing: both are authorised the same way and both
   *   answer the same refusal, so without it the only way to tell the count from
   *   the claim is that one of them happens not to name the server's words.
   * @returns the sentence to end the run with **and** the row to write it down as,
   *   together rather than separately so the two can never say different things
   *   about the same refusal.
   */
  const refusal = (cause: unknown, call: RefusedCall): { message: string; row: RefusedRow } | null => {
    if (!(cause instanceof AuthError)) return null;
    const said = signInAgainMessage(cause.status, RUN_COMMAND);
    if (said === null) return null;
    return {
      message: refusedMessage(said, call, cause.status, cause.message),
      row: refusedRow(deps.now(), call, cause.status, cause.message),
    };
  };

  const tick = async (): Promise<void> => {
    const plan = tickPlan(startup.asking, busy());
    for (const skipped of plan.skipped) say({ kind: "skipped", agent: skipped.agent, reason: skipped.reason });
    // **The token is produced per tick, not held from startup.** An access token
    // lasts about an hour and this is the command a person leaves running for
    // days, so a token captured once turns into a runner that polls forever and
    // starts nothing. This is not the background refresh timer spec 96 forbids:
    // it is the same read-refresh-write every command does, done before each
    // poll rather than on a clock of its own, and a session that is genuinely
    // over ends the run here rather than being retried.
    const ready = await deps.session(TOKEN_AHEAD_SECONDS);
    if (ready.kind === "stop") {
      sessionEnded = ready.message;
      return;
    }
    const token = ready.accessToken;
    // The socket outlives an access token by days, so it is handed the same
    // fresh one the poll is about to use rather than being left on the one it
    // was dialled with.
    //
    // **Above the early return below, and that is the whole point of where it
    // sits.** The tick that asks nobody is the tick on which every configured
    // agent is already running — which is exactly when the socket is joined and
    // its roster entry is the thing depending on a live token. Refreshing only
    // on a tick that asks would mean a single-agent runner never refreshed while
    // it mattered, and a session outliving its hour would lose the entry for
    // good: the presence link rejoins a room it lost, but a token that has
    // already expired is refused again on every attempt.
    heldToken = token;
    presence.refresh(token);
    // The listening socket holds a token too, and it is the one whose expiry is
    // silent: a work topic lost to a stale token is a room the runner is no
    // longer in, on a connection that stays up and goes on answering heartbeats,
    // so it looks exactly like a quiet brain. That link rejoins what it is not
    // in, and a fresher token is what makes the attempt worth anything — which is
    // why this hand-over and the upkeep between polls both exist.
    signals.refresh(token);
    // And a runner that has no link at all tries again here, for the same reason
    // the refresh above sits where it does: the tick is the one place that always
    // has a live token, and the startup attempt is the one most likely to have
    // failed.
    await startListening(token);
    rosterAgain(token);

    if (plan.ask.length === 0) return;

    let waiting: number;
    try {
      const counted = await deps.count(token, plan.ask);
      waiting = counted.waiting;
    } catch (cause) {
      const refused = refusal(cause, "count");
      if (refused) {
        await record(refused.row);
        sessionEnded = refused.message;
        return;
      }
      say({ kind: "note", message: `The count could not be read: ${(cause as Error).message}` });
      return;
    }
    say({ kind: "poll", agents: plan.ask, waiting });
    // The cheap gate: nothing waiting is the common answer, and it costs one
    // read rather than a write.
    if (waiting === 0) return;

    let body: unknown;
    try {
      body = await deps.claim(token, plan.ask, CLAIM_LIMIT, config.sessionsPerHour);
    } catch (cause) {
      const refused = refusal(cause, "claim");
      if (refused) {
        await record(refused.row);
        sessionEnded = refused.message;
        return;
      }
      say({ kind: "note", message: `The claim failed: ${(cause as Error).message}` });
      return;
    }

    const reading = readWork(body);
    if (reading.kind === "unreadable") {
      say({ kind: "note", message: reading.message });
      return;
    }
    for (const refusal of reading.refused) say({ kind: "refused", agent: refusal.agent, reason: refusal.reason });

    for (const placement of placeWork(reading.work, busy(), depths())) {
      const agent = placement.unit.instruction.agent;
      const entry = config.agents[agent];
      const state = work.get(agent);
      if (!entry || !state) {
        // Work for an agent this runner is not running. The server matched a
        // name this process holds, so this is a rename mid-flight rather than a
        // mistake — said out loud, because the unit is spent either way.
        say({ kind: "note", message: `Work arrived for ${agent}, which this runner is not running; it is spent and was not started.` });
        continue;
      }
      if (placement.action === "queue") {
        state.queue.push(placement.unit);
        say({ kind: "queued", agent, depth: placement.depth });
        continue;
      }
      const running = startUnit(agent, entry, placement.unit);
      sessions.add(running);
      // The derived promise needs its own handler. `startUnit` reaches the
      // presenter, and the live one draws into Ink — one bad frame throwing
      // would otherwise become an unhandled rejection, which on this Node ends
      // the process and takes every running session with it.
      running.finally(() => sessions.delete(running)).catch(() => {});
    }
  };

  /**
   * Say, once, that no more polls are coming.
   *
   * Idempotent because three paths reach it and two of them can happen together:
   * a signal, a key, and the loop simply running out of reasons to continue.
   */
  const enterFinishing = () => {
    if (finishing) return;
    finishing = true;
    say({ kind: "phase", phase: { kind: "finishing" } });
  };

  const onStop = () => {
    // **A second interrupt gets out, and that is not a nicety.** This handler
    // replaces Node's default, and the first one starts a wait that is bounded
    // by each session's grace rather than by anything immediate. Without this,
    // pressing Ctrl-C again would do nothing at all and the terminal would be
    // held for as long as the slowest harness took to die.
    if (stop.stopped) {
      process.off("SIGINT", onInterrupt);
      process.off("SIGTERM", onStop);
      process.off("SIGHUP", onHangup);
      process.kill(process.pid, "SIGINT");
      return;
    }
    stop.stopped = true;
    // Every running session is asked to stop before anything is drawn or
    // aborted, and the order is the point: when the console is being destroyed
    // a frame can fail, and the one thing this handler has to do cannot sit
    // behind it. Each session insists after its own grace; the wait below is
    // what gives them it.
    for (const stopper of [...stoppers.values()]) stopper("stop");
    // The version check is the one outstanding request nothing is waiting on,
    // and a person who pressed Ctrl-C is owed a prompt rather than a lookup.
    abortVersionCheck();
    // Said before the wait rather than after it: every running session is now
    // given its grace period, which can be minutes, and a screen still showing a
    // countdown through that is counting down to a poll that will never happen.
    enterFinishing();
    stop.wake?.();
  };
  /**
   * The console window closing, which is a stop as well — on Windows.
   *
   * Node raises SIGHUP there when the window closes, and Windows ends the
   * process a few seconds later whatever the handler does, so this is not a way
   * to survive the window: it is the one chance to walk the tree before going.
   * It exists because each session sits on a hidden console of its own. The
   * session itself dies with the runner regardless, held by libuv's job object,
   * but a command the session's *shell* is running does not, since a shell is
   * not libuv and its children break away from that job; without this it
   * carries on, on a console nobody can see, and the rule that a session's
   * tools die with it holds on Ctrl-C and fails on its sibling.
   *
   * **A window closing after a stop has begun is not a second press.** The
   * escape in `onStop` is for a person who wants their terminal back, and a
   * closed window has none to give back; taking it would end the runner while
   * the `taskkill` it just started is still walking the tree. The stop already
   * under way is left to finish in the time Windows allows.
   *
   * Elsewhere a hangup keeps Node's default and the runner exits, deliberately:
   * sessions there are process groups of their own that a terminal's hangup
   * never reached, and a handler here would also turn `nohup mdbrain run &`
   * from a runner that outlives the terminal into one that stops with it — a
   * ruling nobody has made.
   */
  const onHangup = () => {
    if (!stop.stopped) onStop();
  };
  /**
   * Ctrl-C, which is a stop unless a resumed session has the terminal.
   *
   * **Then it is the person's, and it belongs to their session.** The harness
   * shares this console, so the interrupt reaches this process as well — and
   * reaching `onStop` would end the runner, and every unattended session it
   * holds, because somebody stopped a turn in a conversation. A `SIGTERM` and a
   * closing window are not keys, and still stop the runner.
   */
  const onInterrupt = () => {
    if (holdingTerminal) return;
    onStop();
  };
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onStop);
  if (deps.isWindows) process.on("SIGHUP", onHangup);

  /**
   * A resume asked for from the view: checked with the view still drawn, then
   * the view unmounted while the person drives the session, then drawn again.
   *
   * **The runner does not pause.** The loop goes on polling and starting
   * unattended sessions, which need no terminal, and its events go on reaching the
   * reducer — so the view that comes back is current at once.
   *
   * **The resumed session is waited for like every other session**, so a runner
   * told to stop while one is running ends after it rather than from under it.
   * It joins that set in the same turn as the last check that the runner is not
   * finishing, because the wait at the end takes its list once: joined a turn
   * later, it could be left out, and the runner would print its last line over
   * the person's session and give up the interrupt guard under them.
   *
   * **It is the one session the loop does not start.** A person asked for it,
   * and the loop's unattended rule is untouched: nothing here is triggered work.
   */
  const onResume = async (request: ResumeRequest): Promise<void> => {
    const note = (message: string) => say({ kind: "note", message });
    if (finishing) {
      note("The runner is stopping, so nothing is resumed from it now.");
      return;
    }
    if (resuming) {
      note("A resume is already under way.");
      return;
    }
    const entry = config.agents[request.agent];
    const known = resumable.get(request.claim);
    if (entry === undefined || known === undefined) {
      note(`${request.agent}'s run ${request.claim.slice(0, 4)}… cannot be resumed from here.`);
      return;
    }
    resuming = true;
    try {
      // **A run whose record was kept is resumed from that record, so the record
      // has to still be there.** A kept record is listed by `mdbrain resume` in
      // every other window, so another window may since have finished or
      // dismissed it, whether it was restored at start-up or kept by this
      // process; resuming then would pick up a session nobody is missing, and a
      // failure would write the dismissed record back. A run whose record could
      // not be kept is resumed from what this process holds.
      if (recordedClaims.has(request.claim)) {
        let still = false;
        try {
          // Existence only: one another window is resuming right now is still
          // recorded, and `prepareResume` refuses it in its own words.
          still = (await deps.inFlight.list()).some((record) => record.claim === request.claim);
        } catch {
          still = false;
        }
        if (!still) {
          note(`${request.agent}'s run ${request.claim.slice(0, 4)}… is no longer recorded on this machine, so there is nothing to resume.`);
          return;
        }
      }
      const prepared = await deps.prepareResume({ agent: request.agent, entry, claim: request.claim, ...known }, note);
      // Asked again on the far side of the checks, which can take seconds: a
      // runner that began stopping meanwhile has no terminal to give back.
      if (prepared === null) return;
      if (stop.stopped || finishing) {
        await prepared.cancel();
        return;
      }
      holdingTerminal = true;
      const running = (async () => {
        await presenter.suspend();
        return prepared.start();
      })().then(
        (code) => (code === 0 ? note(`${request.agent}'s resumed session ended.`) : undefined),
        (cause: unknown) => note(`The resumed session could not be run: ${(cause as Error).message}`),
      );
      sessions.add(running);
      await running;
      sessions.delete(running);
    } finally {
      if (holdingTerminal) {
        holdingTerminal = false;
        presenter.resume();
      }
      resuming = false;
    }
  };

  /**
   * A kill the person confirmed in the view: one session ended, every other left
   * running.
   *
   * **The request is a name, and this is where it is resolved.** The claim is
   * looked up in this runner's own registry and the agent checked against what
   * it is running, so the view says what the person asked for and the loop
   * decides — exactly the rule a poll and a resume keep. **Every refusal is a
   * sentence**, because a key that seems to do nothing is a key a person
   * concludes is broken; the first is the race between the `y` and the session
   * ending on its own, which a late stopper would otherwise meet in silence.
   *
   * Nothing is said when it is accepted: the session's own ending is the answer,
   * and the sentence that goes with it is said when that ending lands.
   */
  const onKill = (request: KillRequest) => {
    const note = (message: string) => say({ kind: "note", message });
    const stopper = stoppers.get(request.claim);
    if (stopper === undefined || work.get(request.agent)?.claim !== request.claim) {
      note("That session had already finished.");
      return;
    }
    if (stop.stopped) {
      note("The runner is stopping and is already ending every session.");
      return;
    }
    if (killed.has(request.claim)) {
      note("That session is already ending.");
      return;
    }
    killed.add(request.claim);
    stopper("kill");
  };

  /**
   * What a keypress asks for, answered here rather than in the view.
   *
   * **Stopping is the same path a signal takes**, which is not a tidiness: the
   * live view reads keys, reading keys puts the terminal in raw mode, and a
   * terminal in raw mode never turns Ctrl-C into the signal `onStop` is
   * registered for. Routing the key to the same handler is what keeps a second
   * press an escape and a first press a graceful stop.
   *
   * **A poll is asked for, not performed.** The answer is a pure decision, the
   * refusal is said out loud so a key never looks dropped, and all a taken one
   * does is end the wait the loop is sitting in — the loop is still the only
   * thing that polls, claims and starts unattended work.
   *
   * **A resume is handed on, not decided here either**: it goes to `onResume`,
   * whose checks are `mdbrain resume`'s own. **So is a kill**, to `onKill`.
   */
  const onRequest = (request: ViewRequest) => {
    if (request === "quit") {
      onStop();
      return;
    }
    if (typeof request === "object" && request.kind === "kill") {
      onKill(request);
      return;
    }
    if (typeof request === "object") {
      // Its own promise, caught here: a presenter callback has nobody to hand a
      // rejection to, and an unhandled one ends the process with every session.
      onResume(request).catch((cause: unknown) => say({ kind: "note", message: `The resume failed: ${(cause as Error).message}` }));
      return;
    }
    const answer = answerPollNow(deps.now().getTime(), { polling, finishing, lastTakenAt: lastAskedAt });
    say({ kind: "asked", taken: answer.kind === "taken", reason: answer.reason });
    if (answer.kind !== "taken") return;
    lastAskedAt = deps.now().getTime();
    pollAsked = true;
    stop.wake?.();
  };
  presenter.listen(onRequest);

  /**
   * What a work signal does, which is deliberately less than what a key does.
   *
   * **The debounce is the whole of the difference in timing**, and the reason it
   * does not reset is that a brain somebody is working in signals continuously:
   * a timer pushed back by every signal is a read that never happens, so the
   * busiest brain would be the one the runner served last. The floor beside it is
   * the other half of the same concern — a burst folds into one read, and a
   * *stream* of signals outside each other's windows is held to the rate a poll
   * could have been configured to anyway.
   *
   * **It says nothing on screen.** A keypress is a person asking and has to be
   * answered, refusal included, or it looks dropped. A signal has nobody waiting
   * on it, arrives in bursts, and is already visible as the poll it causes — a
   * line per signal would be a runner narrating its own network traffic.
   *
   * **It does not go through the keypress's own decision.** That one exists to
   * stop a person asking the same question twice in a second and to tell them
   * why; a burst of signals has already been folded by the debounce, and a poll
   * in flight when one lands is a poll that may have read before the work landed.
   */
  // Asked twice, and named once so that it reads as one condition rather than
  // two. A signal is the only input here that arrives from outside the loop's own
  // turn, so it can land while the run is winding up and again while a read it
  // armed is still pending — and a guard written out twice invites a tidy-up that
  // removes one copy on the grounds that the other covers it.
  const stopping = () => finishing || stop.stopped;

  /**
   * Schedule the read the window is currently asking for.
   *
   * Separate from the signal that armed it because a read can now arm the next
   * one: a signal whose moment was later than the read that was already pending
   * is remembered rather than folded away, and is owed a read of its own once
   * that earlier one has happened.
   */
  const armSignalRead = () => {
    const dueAt = signalWindow.dueAt;
    if (dueAt === null) return;
    const from = deps.now().getTime();
    signalTimer = setTimeout(() => {
      signalTimer = null;
      const at = deps.now().getTime();
      // Floored against this read rather than the one before it, so two
      // signal-driven reads stay a minimum gap apart however the predictions fell.
      const cleared = clearSignal(signalWindow, at, at);
      signalWindow = cleared.window;
      if (stopping()) return;
      lastSignalReadAt = at;
      pollAsked = true;
      stop.wake?.();
      if (cleared.arm) armSignalRead();
    }, Math.max(0, dueAt - from));
    // Unref'd for the same reason every other timer here is: a pending read must
    // never be why a runner that has been told to stop is still running.
    signalTimer.unref?.();
  };

  const onWorkSignal = (dueInMs = 0) => {
    if (stopping()) return;
    const at = deps.now().getTime();
    const taken = takeSignal(signalWindow, at, dueInMs, lastSignalReadAt);
    signalWindow = taken.window;
    if (!taken.arm) return;
    armSignalRead();
  };

  /**
   * An agent's last session ended and nothing is queued behind it: read again.
   *
   * **This is the one moment nothing else can announce, and that is the whole
   * reason it exists.** A tick does not ask for an agent that is already in a
   * session, so a unit that comes due during one is skipped and left unclaimed.
   * The moment it becomes askable is the moment that session ends — and a session
   * ending is not a database write, so no trigger fires for it and no signal can
   * carry it. Until this, the only thing that ever collected such a unit was the
   * next poll, or somebody else's event happening to cause a read first. That is
   * measurable rather than theoretical: on one runner over ten days, 94 of the
   * 127 late `file-changed` deliveries had their agent mid-session at the moment
   * the unit came due.
   *
   * **It goes through the signal window rather than beside it**, which is what
   * makes it cheap to reason about: it inherits the debounce, so a brain whose
   * agents all finish at once folds into one read; it inherits
   * `SIGNAL_MIN_GAP_MS`, so an agent working steadily cannot turn every session
   * into a request; and it inherits the stopping guard. A fourth read path with
   * floors of its own is the thing this avoids.
   *
   * **What sharing the window costs is worth stating, because it is not free.**
   * The read this takes counts as the last signal-driven read, so a genuine work
   * signal landing within the next `SIGNAL_MIN_GAP_MS` is floored to that gap
   * rather than to the debounce — up to about half a minute of latency, on a busy
   * runner, which is the one this feature is for. It is accepted rather than
   * overlooked: the read that just happened swept everything then due, so what a
   * signal in that window announces is work that landed inside it, and the
   * alternative — a read path that does not count against the floor — is how two
   * mechanisms come to make twice the requests the floor was written to bound.
   *
   * **A read rather than a claim for this agent in particular.** The tick already
   * asks for every agent that is free, so there is nothing to plumb: what is being
   * announced is *the runner has capacity it did not have*, and the tick is what
   * knows who that means.
   *
   * Silent under `--once`, which runs exactly one tick by definition and is
   * waiting out the sessions that tick started rather than looking for more.
   */
  const onAgentFreed = () => {
    if (once || stopping()) return;
    onWorkSignal(0);
  };

  /**
   * The brains to listen to, and the socket that listens.
   *
   * **Both failures are silent and neither is fatal**, which is the safety net
   * stated as code: a brain list that cannot be read leaves nothing to listen to,
   * a socket that will not dial delivers no signals, and in either case work
   * still arrives on the poll interval exactly as it did before this existed.
   * The first read is waited for, because the loop has not started and there is
   * nothing else to be doing — but only up to a bound.
   *
   * **Silent is not the same as permanent, and that distinction is the whole of
   * why the tick asks again.** A failure here costs a poll interval of latency;
   * a failure here that is never revisited costs every signal for as long as the
   * process runs, which is days. The first is the safety net working, the second
   * is the feature quietly absent with nothing on any surface to say so.
   */
  let signals: SignalLink = silentSignals;

  /**
   * What each brain the runner knows about is called.
   *
   * **Filled from the listen lookup and never on the path that starts work.** The
   * names are asked for beside the brain list, so by the time a claim comes back
   * the answer is normally already here — a session never waits on this, and a
   * name that is missing costs the name and nothing else.
   *
   * **A name is read once per process and can go stale for the life of it.** The
   * lookup that fills this runs only while there is no listening link, so once one
   * is open it is not asked again: a brain renamed mid-run keeps its old name here
   * until the runner is restarted, or until the link drops and is re-established.
   * That is the same posture the roster already takes — read once at start, and a
   * rename picked up by a restart — and it is recorded rather than fixed, because
   * re-reading it on a schedule would be a request nothing needs.
   */
  const brainNames = new Map<string, string>();

  /**
   * Learn what these brains are called, and never fail, stall or delay anything.
   *
   * **Started rather than waited for, which is the whole of what makes it safe
   * to ask for at all.** What it buys is a field on a line; what waiting for it
   * would cost is the first poll, on the one path a runner has to get right. So
   * nothing awaits this: the map fills when the answer arrives, and a claim that
   * beats it names no brain, which is an accepted state rather than a gap. A name
   * that is late is a line without a name; a read that is waited on is a runner
   * that did not start.
   *
   * **Bounded by a timer and abandoned on a stop, which are two different jobs.**
   * The timer gives up the *wait*; only the abort gives up the *request*, and this
   * program lets the event loop drain rather than exiting — so a `fetch` nothing
   * cancelled holds the prompt open after the last line is printed, for a field
   * that decorates a line. The bound is the listen lookup's, for want of a reason
   * to give it its own.
   *
   * Every failure is swallowed rather than reported. There is nothing for a
   * person to do about it and the consequence is already visible where it
   * matters — the working line names no brain — so a sentence here would be the
   * runner reporting on a feature nobody asked it for.
   */
  const learnBrainNames = (token: string, brains: readonly string[]): void => {
    const abort = new AbortController();
    brainNameAbort = abort;
    const timer = setTimeout(() => abort.abort(), LISTEN_LOOKUP_TIMEOUT_MS);
    timer.unref?.();
    void deps
      .nameBrains(token, brains, abort.signal)
      .then(
        (found) => {
          for (const [id, name] of found) brainNames.set(id, name);
        },
        () => {},
      )
      .finally(() => {
        clearTimeout(timer);
        // Cleared only if it is still ours, so a later read's controller is not
        // dropped by an earlier one finishing after it.
        if (brainNameAbort === abort) brainNameAbort = null;
      });
  };

  /**
   * Ask which brains to listen to, answering none for every failure.
   *
   * **Bounded, because the first call sits ahead of the first poll.** An unbounded
   * request there would make a hanging server the reason a runner never starts
   * looking for work at all — turning the feature that exists to reduce latency
   * into a way to stop the loop before it begins.
   *
   * **Raced rather than only aborted**, and the difference is what the bound is
   * worth: the signal cancels the request, which is how the process is left
   * holding nothing, but a caller that does not honour it would still be waited on
   * forever. The race is what makes the ceiling true whatever is on the other side
   * of this edge.
   */
  const askForBrains = async (token: string): Promise<string[]> => {
    const listenAbort = new AbortController();
    let listenTimer: ReturnType<typeof setTimeout> | null = null;
    const brains = await Promise.race([
      deps.listenTo(token, startup.asking, listenAbort.signal).catch(() => []),
      new Promise<string[]>((resolve) => {
        listenTimer = setTimeout(() => {
          listenAbort.abort();
          resolve([]);
        }, LISTEN_LOOKUP_TIMEOUT_MS);
        listenTimer.unref?.();
      }),
    ]);
    if (listenTimer !== null) clearTimeout(listenTimer);
    return brains;
  };

  /**
   * Open the listening link, if it is not open already.
   *
   * **Asked again on every tick rather than once at startup, and that is a
   * correction rather than a refinement.** Every failure on this path — a refusal,
   * a server slower than the bound, a network that was not up yet — answers with
   * no brains, and a runner that took that answer once would spend the rest of its
   * life deaf. The life of a runner is days; the window that decided it was five
   * seconds during boot, which is exactly when a machine is least able to answer.
   *
   * **An empty answer opens nothing**, which is also the ordinary shape of a
   * runner whose agents watch nothing: a link with no topics would dial, hold a
   * connection and be told nothing. Asking again each tick is what lets a watch
   * added later be heard without restarting the runner.
   */
  const startListening = async (token: string): Promise<void> => {
    if (signals !== silentSignals || stopping()) return;
    try {
      const brains = await askForBrains(token);
      if (brains.length === 0 || signals !== silentSignals || stopping()) return;
      // Asked for beside the list rather than when a claim arrives, and started
      // rather than waited for: by the time a unit is in hand the answer is
      // normally already here, and when it is not the line names no brain.
      learnBrainNames(token, brains);
      signals = deps.openSignals({
        url: socketUrl(PROJECT_URL, ANON_KEY),
        accessToken: token,
        brains,
        onSignal: onWorkSignal,
        random: Math.random,
        onState: (state, held, total) => say({ kind: "listening", state, held, total }),
      });
    } catch {
      // Deliberately nothing: the poll answers every failure on this path, and a
      // runner that said so on every start would be reporting on a feature nobody
      // asked it for. The next tick asks again.
    }
  };

  /**
   * Read the roster again, for presence alone, when the startup read failed.
   *
   * **Asked on the tick rather than once, for the reason `startListening` is.**
   * The startup read is the one most likely to fail — a machine still bringing its
   * network up — and a runner that took that failure as final published nothing
   * for the days it then ran. Only the presence identities are filled from it: the
   * startup checks already ran on the roster they had, and re-deciding which
   * agents are held mid-run is a restart's job.
   *
   * **Not awaited, and bounded.** The tick is what finds work, so a roster that
   * is slow costs presence and never a poll, and one that hangs is dropped after
   * `ROSTER_AGAIN_TIMEOUT_MS` so the next tick can ask again. One read at a time.
   */
  let rosterAsking = false;
  const rosterAgain = (token: string): void => {
    if (!rosterUnread || rosterAsking || stopping() || presenceOver) return;
    rosterAsking = true;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timedOut = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        abort.abort();
        resolve(null);
      }, ROSTER_AGAIN_TIMEOUT_MS);
      timer.unref?.();
    });
    void Promise.race([deps.roster(token, abort.signal), timedOut])
      .then((agents) => {
        if (agents === null || stopping() || presenceOver || !rosterUnread) return;
        rosterUnread = false;
        const found = identitiesOf(agents);
        if (![...found.keys()].some((agent) => startup.asking.includes(agent))) return;
        presence.close();
        // The token the run holds now rather than the one the read started
        // with, which may be older by the length of a slow read.
        presence = dialPresence(heldToken, found);
        // An agent already running when the roster arrived is published now
        // rather than at its next unit.
        settlePresence();
      })
      .catch(() => {
        // Deliberately nothing: the next tick asks again.
      })
      .finally(() => {
        if (timer !== null) clearTimeout(timer);
        rosterAsking = false;
      });
  };

  await startListening(session.accessToken);
  // **The silent state is the runner's to say, because there is no link to say
  // it.** Every other listening state comes from the socket reporting on itself;
  // this one is the absence of a socket, which is exactly the case that used to
  // look identical to a brain where nothing was happening. Said once, after the
  // first attempt, so a runner that opens a link normally never draws it.
  if (signals === silentSignals) say({ kind: "listening", state: "silent", held: 0, total: 0 });

  /** When a version check was last *started*, which is what the period is measured from. */
  let versionCheckedAt: number | null = null;
  /** Whether one is still going, so a slow lookup is not started again beneath itself. */
  let versionCheckRunning = false;
  /** The version already announced, so a second check finding the same tag says nothing. */
  let versionAnnounced: string | null = null;

  /**
   * Look up the published version if one is due, and say so if there is
   * something to say.
   *
   * **Started and not awaited, which is the decision worth reading.** This is a
   * poll loop whose entire value is that it asks the server on time, and an
   * awaited network call would put the timeliness of every poll behind a request
   * to a third party. The notice is the least urgent thing this process does and
   * must not be able to delay the most urgent.
   *
   * **Not awaiting it is not the same as being free of it**, and that is the part
   * that is easy to get wrong: this program sets an exit code and lets the loop
   * drain, so an outstanding request keeps the process alive whether anything is
   * waiting on it or not. `fetch` gives up after five minutes of its own accord,
   * which is five minutes a person who pressed Ctrl-C spends watching a prompt
   * that has not come back. So the request is bounded by
   * `VERSION_CHECK_TIMEOUT_MS` and is aborted outright when the run ends.
   *
   * **Nothing is said once the presenter has been told to stop.** An answer that
   * arrives after the screen is gone would be printed by the plain presenter
   * anyway — it has no such guard — landing a line beneath the one that says the
   * runner stopped.
   *
   * **The in-flight flag is what makes the period true rather than nominal.** The
   * stamp is taken when the check starts, so a lookup that is slow past the next
   * due time is not joined by a second one.
   */
  const checkVersion = () => {
    const at = deps.now().getTime();
    if (versionCheckRunning || !versionCheckDue(versionCheckedAt, at)) return;
    versionCheckRunning = true;
    versionCheckedAt = at;
    const abort = new AbortController();
    versionCheckAbort = abort;
    // Unref'd, so the timer that bounds the request is not itself a reason the
    // process stays up.
    const giveUp = setTimeout(() => abort.abort(), VERSION_CHECK_TIMEOUT_MS);
    giveUp.unref?.();
    void deps
      .lookupLatest(abort.signal)
      .then((latest) => {
        if (!presenting) return;
        const notice = versionNoticeFor(deps.build.version, latest, deps.build.channel, deps.build.isCompiled);
        // Null is a failed lookup — including one this runner abandoned — or a
        // version that is already current, and every one of those is silent:
        // nothing to the screen and nothing to the run log. A log line for the
        // failure was offered and declined; it is not an oversight.
        if (notice === null || notice.version === versionAnnounced) return;
        versionAnnounced = notice.version;
        say({ kind: "version", version: notice.version, how: notice.how });
      })
      // A frame that threw while drawing the notice must not become an unhandled
      // rejection, which on this Node ends the process and takes every running
      // session with it.
      .catch(() => {})
      .finally(() => {
        clearTimeout(giveUp);
        versionCheckRunning = false;
        if (versionCheckAbort === abort) versionCheckAbort = null;
      });
  };

  /**
   * One tick, with the runner saying where it is on either side of it.
   *
   * The phase is an event rather than something the view works out, because a
   * countdown the screen invented would be the second route to runner state that
   * the two-presenter rule exists to forbid. `null` means *polling now*; a
   * number is the moment the next poll is due.
   */
  const runTick = async (): Promise<void> => {
    // Here rather than on its own timer: the tick is already the thing that
    // happens regularly, and a second timer would be a second thing to stop.
    // The period is the gate, so a one-minute poll does not mean a one-minute
    // check.
    checkVersion();
    polling = true;
    say({ kind: "phase", phase: { kind: "polling" } });
    try {
      await tick();
    } finally {
      polling = false;
    }
  };

  /**
   * Hand both sockets a fresher token, without asking for work.
   *
   * **Nothing here can end the run, and that is the difference between this and
   * the tick.** A refused refresh means the session is over, but deciding that is
   * the tick's job: it records the refusal, names the command and stops the loop.
   * This one runs between polls purely so a credential does not lapse, so a
   * failure leaves the sockets on the token they had and lets the next tick
   * adjudicate — the alternative is a second path that can end a run, reached from
   * a timer, reporting none of what the first one reports.
   */
  const upkeepTokens = async (): Promise<void> => {
    try {
      const ready = await deps.session(TOKEN_AHEAD_SECONDS);
      if (ready.kind === "stop") return;
      heldToken = ready.accessToken;
      presence.refresh(ready.accessToken);
      signals.refresh(ready.accessToken);
    } catch {
      // Deliberately nothing: see above. The tick is where a session is judged.
    }
  };

  /**
   * Wait out a poll interval in steps no longer than a token may be held.
   *
   * The wait is still one wait as far as the loop is concerned — it ends early
   * for a stop or a signal exactly as the plain sleep did, which is why each step
   * checks both before taking the next one.
   */
  const waitWithUpkeep = async (ms: number): Promise<void> => {
    let left = ms;
    while (left > 0) {
      const step = Math.min(left, TOKEN_UPKEEP_MS);
      await deps.sleep(step, stop);
      left -= step;
      if (left <= 0 || stop.stopped || pollAsked || sessionEnded !== null) return;
      await upkeepTokens();
      // **Asked again on the far side of the upkeep, because there is no sleep to
      // wake in the middle of one.** A signal coming due while the session read is
      // in flight calls a `wake` that the finished step already spent and set to
      // null, so nothing is holding the request but this check — and without it
      // the read the signal asked for waits out another whole step, on the one
      // path whose entire purpose is not waiting.
      if (stop.stopped || pollAsked || sessionEnded !== null) return;
    }
  };

  try {
    const pollMs = POLL_MS;
    // Once immediately at start, then on the interval: a runner that waited a
    // full poll before its first look would spend three quarters of an hour
    // looking stopped.
    await runTick();
    while (!once && !stop.stopped && sessionEnded === null) {
      // The deadline is said before the wait rather than derived from it, and a
      // poll a person asks for cuts the wait short — so the next one is a full
      // interval after the poll that actually happened, not the remainder of an
      // interval nobody waited out.
      if (!pollAsked) {
        say({ kind: "phase", phase: { kind: "waiting", at: deps.now().getTime() + pollMs } });
        await waitWithUpkeep(pollMs);
      }
      pollAsked = false;
      if (stop.stopped) break;
      await runTick();
    }
    // Every session this process started is waited for, whether it is stopping
    // or simply finishing one tick: a claim that has been spent must not be
    // abandoned half-run without its row in the log. **The wait is the point of
    // saying this here**: `--once` reaches it after one tick and a run whose
    // session the server ended reaches it too, and either can sit here for as
    // long as a session takes with the view still drawn.
    enterFinishing();
    await Promise.all([...sessions]);
  } catch (cause) {
    // A throw that escapes the loop is still an ending, and the one thing this
    // file must never leave is a start with nothing after it — that is
    // indistinguishable from the process being killed outright, which is exactly
    // the ambiguity it exists to remove. The throw is re-raised unchanged; all
    // that happens here is that it stops being invisible.
    await record(stopRow(deps.now(), "threw", 1, sessionsStarted));
    closePresence();
    signals.close();
    throw cause;
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onStop);
    process.off("SIGHUP", onHangup);
  }

  // The exit is written down as well as printed, and that is the gap this closes:
  // a run log holds one row per finished session and nothing at all for a runner
  // that stopped without finishing one, which is precisely the case somebody is
  // trying to explain the next morning.
  //
  // **Written before the presenter is told to stop**, because a failed write says
  // so through `say` — and a note said after the screen is gone is a line the
  // plain presenter would put underneath the one announcing the runner stopped.
  const code = sessionEnded !== null ? 1 : once && anyFailed ? 1 : 0;
  const why = sessionEnded !== null ? "session-ended" : stop.stopped ? "signal" : once ? "once" : "finished";
  await record(stopRow(deps.now(), why, code, sessionsStarted));

  const lost = [...work.values()].reduce((total, w) => total + w.queue.length, 0);
  say({ kind: "stopped", lostQueued: lost });
  // Both halves, and they are not the same thing: the abort stops the request
  // holding the process open past its last line, and the flag stops an answer
  // that is already on its way from being printed under it.
  presenting = false;
  abortVersionCheck();
  // Closed rather than left to the process ending, and not waited on: every
  // timer behind it is unref'd, so this is about not leaving a socket open on a
  // program that has printed its last line rather than about anything that could
  // hold the exit.
  closePresence();
  signals.close();
  // A read that is still pending has nothing left to wake: the loop is over.
  if (signalTimer !== null) clearTimeout(signalTimer);
  await presenter.stop();
  // The session ending is the one thing that stops the loop by itself, and it is
  // said on stderr after the view is gone — it is what a person has to act on.
  if (sessionEnded !== null) {
    err(sessionEnded);
    return 1;
  }
  return code;
}

/**
 * Write the MCP file of every agent this run will ask for work, from this
 * binary's own constants, before anything is claimed.
 *
 * **Why `run` writes a file `configure` owns.** The file names the MCP server's
 * address and the key the allowed-tool prefix is built from, and neither is an
 * answer anybody gave: both are constants of the binary. A file an older build
 * wrote carries that build's values, so after `mdbrain upgrade` alone a session
 * would connect wherever the old build pointed, under a name the new build's
 * `--allowedTools` does not grant — a session handed tools no server offers,
 * which ends having done nothing and says nothing. Writing it here is what makes
 * an upgrade enough on its own.
 *
 * **Once, at startup, and not before each session.** The config this process
 * holds was read at startup too, and a `configure` run while it is going may
 * rename a key variable or deselect an agent; a write per session would put the
 * startup copy back over that answer, or recreate a file the sweep removed. And
 * the constants cannot change while the process runs, so a later write could
 * only ever restate the first.
 *
 * A file that cannot be written holds its agent rather than falling back to the
 * one on disk, because the file on disk is what cannot be trusted — and held
 * here, before a claim, it costs no unit of work.
 *
 * @returns the plan, with any agent whose file could not be written moved from
 *   asking to held, and the file each remaining agent's sessions are pointed at —
 *   the path the write answered, so the file written and the file handed over
 *   cannot be two computations that drift apart
 */
async function writeMcpFiles(
  deps: RunDeps,
  config: Config,
  planned: Startup,
): Promise<{ startup: Startup; mcpFiles: ReadonlyMap<string, string> }> {
  const asking: string[] = [];
  const held = [...planned.held];
  const mcpFiles = new Map<string, string>();
  for (const agent of planned.asking) {
    const entry = config.agents[agent];
    try {
      mcpFiles.set(agent, await deps.writeMcpFile(agent, entry, harnessFor(entry.harness)));
      asking.push(agent);
    } catch (cause) {
      held.push({ agent, reason: `its MCP file could not be written: ${(cause as Error).message}` });
    }
  }
  return { startup: { ...planned, asking, held }, mcpFiles };
}

/** How long to wait before each further try of a connector check that failed. */
export const CONNECTOR_RECHECK_MS = [3_000, 10_000] as const;

/**
 * Ask the harness, once for each agent that has connectors and will be asked
 * for, whether those connectors connect — and hold the agents whose do not.
 *
 * **Why it is asked at all.** A connector reaches a session through an entry
 * type Claude Code's public documentation does not describe, so an update of
 * the harness can stop it working with no warning; and a connector's sign-in
 * can lapse on the account. Either way the session would still start, be handed
 * an instruction that assumes the connector, spend real money and report that
 * it could not. Asked here, before a claim, the same fact costs a process.
 *
 * **Only agents with connectors, and only ones this run asks for.** A machine
 * with no connectors starts no harness before its first poll, so this costs
 * nothing where it has nothing to find; an identity-only agent is not this
 * command's, and a held one will never run.
 *
 * **At start-up and not again.** A connector that lapses while the run is going
 * is not seen until the next start: the unattended session prints one result
 * object, which carries no server list.
 *
 * The checks run side by side, since each is a second or two of somebody
 * else's connection time and they share nothing.
 *
 * **A check that fails is asked again before it holds anybody**, after each
 * pause in {@link CONNECTOR_RECHECK_MS}. A hold lasts the life of the process,
 * and a runner started by a service manager can come up a few seconds before
 * the network does; one miss in that window should not cost an agent its work
 * until somebody restarts the runner. A connector still failing after the last
 * pause holds its agent, and an outage longer than that needs the restart.
 *
 * @returns the plan, with every agent whose connectors did not connect, or
 *   could not be checked, moved from asking to held
 */
async function checkConnectors(
  deps: RunDeps,
  config: Config,
  planned: Startup,
  mcpFiles: ReadonlyMap<string, string>,
  keys: HeldKeys,
): Promise<Startup> {
  const verdicts = await Promise.all(
    planned.asking.map(async (agent): Promise<string | null> => {
      const entry = config.agents[agent];
      const connectors = connectorNames(entry);
      const mcpFile = mcpFiles.get(agent);
      if (connectors.length === 0 || mcpFile === undefined) return null;
      const spec = harnessFor(entry.harness);
      const heldKey = keys.held(entry.id);
      const once = async (): Promise<string | null> => {
        const check = await deps.checkServers({ spawnable: checkSpawn(), cwd: entry.cwd, read: spec.readServerStates }, { isWindows: deps.isWindows });
        if (check.kind === "unanswered") return connectorUncheckedReason(connectors, check.reason);
        const missing = unconnected(connectors, check.states);
        return missing.length === 0 ? null : connectorHoldReason(missing);
      };
      const checkSpawn = () => spec.buildConnectorCheck({
        session: { kind: "new", id: deps.newSessionId() },
        agent,
        mcpConfigPath: mcpFile,
        connectors,
        cwd: entry.cwd,
        // The schema refuses connectors on an agent that pays with a key, so
        // this is always the machine's own account.
        harnessCredential: null,
        connectionKeyVariable: entry.env.connectionKey,
        // A missing key is the unit's own outcome when one arrives, as it is
        // without connectors. The check reads only how the connectors stand,
        // which the brain's server failing to sign in does not change.
        connectionKey: heldKey.kind === "key" ? heldKey.key : "",
        parentEnv: deps.env,
      });
      let reason = await once();
      for (const pause of CONNECTOR_RECHECK_MS) {
        if (reason === null) break;
        await deps.sleep(pause, { stopped: false, wake: null });
        reason = await once();
      }
      return reason;
    }),
  );
  const asking: string[] = [];
  const held = [...planned.held];
  planned.asking.forEach((agent, index) => {
    const reason = verdicts[index];
    if (reason === null) asking.push(agent);
    else held.push({ agent, reason });
  });
  return { ...planned, asking, held };
}

/**
 * One session, from the invocation to the outcome.
 *
 * Split out so the whole of what a session *is* reads in one place: build the
 * argv, spawn it, read what came back. Every failure on the way is an outcome
 * rather than a throw, for the reason `execute.ts` gives — an agent left in the
 * running set is one that is never asked for work again.
 *
 * **It is handed the connection key rather than the store that holds it**, so
 * starting a session reads nothing: the key was read once when the run began,
 * and on macOS a read is a password dialog. The two ways there can be no key are
 * still the two outcomes they always were, said in the same words.
 *
 * @param heldKey what the run read for this agent when it started
 * @param mcpFiles the MCP file the run wrote for each agent when it started
 */
async function oneSession(
  deps: RunDeps,
  heldKey: HeldKey,
  mcpFiles: ReadonlyMap<string, string>,
  entry: AgentEntry,
  unit: WorkUnit,
  onStop: StopRegistry,
  onSpawned: (pid: number | undefined) => void,
  onActivity: (activity: SessionActivity) => void = () => {},
): Promise<Outcome> {
  const agent = unit.instruction.agent;
  const spec = harnessFor(entry.harness);

  if (credentialsCollide(spec, entry.env.connectionKey)) {
    // Refused rather than resolved: either resolution hands one credential to
    // the thing expecting the other, and both fail somewhere far from here.
    return spawnFailed(
      `${agent}'s connection key and its harness credential are both \`${spec.credentialVariable}\`. ` +
        "One variable cannot hold both; give the connection key its own name in config.json.",
    );
  }

  if (heldKey.kind === "unreadable") {
    return spawnFailed(`the connection key could not be read: ${heldKey.problem}`);
  }
  if (heldKey.kind === "absent") {
    return spawnFailed(
      `there is no connection key for ${agent} on this machine. Run \`mdbrain configure\` to ask the server for one.`,
    );
  }
  const connectionKey = heldKey.key;

  const harnessCredential = entry.env.harness === null ? null : (deps.env[entry.env.harness] ?? null);
  if (entry.env.harness !== null && harnessCredential === null) {
    // Held at startup, so reaching here means the variable went away while the
    // process was running. Said as an outcome rather than a crash.
    return spawnFailed(`${entry.env.harness} is no longer set, so the harness has no credential.`);
  }

  // Rendered before anything is spawned, so a prompt naming something that
  // cannot be resolved costs one unit of work and no money. This is the whole
  // reason the check is here and not inside the harness's own arguments: past
  // this line a session exists, and a session that ran on a broken prompt reads
  // exactly like one that worked.
  const rendered = renderPrompt(unit.instruction.prompt, {
    file: unit.instruction.file,
    due: unit.instruction.due,
    mentions: unit.instruction.mentions,
  });
  if (!rendered.ok) return spawnFailed(rendered.reason);

  // Only an agent this run asks for can be claimed for, and every one of those
  // had its file written; reaching here without one is a bug, said as an
  // outcome rather than met by handing over a file this binary never wrote.
  const mcpFile = mcpFiles.get(agent);
  if (mcpFile === undefined) return spawnFailed(`${agent}'s MCP file was not written when the run started.`);

  const spawnable = spec.build({
    prompt: rendered.prompt,
    // The claim id is what the session is named by, so a transcript on this
    // machine and a row on the server share one name without a lookup table.
    // The field is general because an attended session has no claim to name
    // itself after; this is the call site where it is a claim id.
    session: { kind: "new", id: unit.instruction.claim },
    agent,
    mcpConfigPath: mcpFile,
    // Off the file and not off the entry this process read at start-up: a
    // `configure` saved since may have rewritten the file, and the grant has to
    // name the servers the session will actually be handed.
    connectors: await suppliedConnectors(mcpFile, spec, entry, deps.readMcpFile),
    cwd: entry.cwd,
    limits: entry.limits,
    harnessCredential,
    connectionKeyVariable: entry.env.connectionKey,
    connectionKey,
    parentEnv: deps.env,
  });

  const ending = await deps.startSession(
    {
      spawnable,
      cwd: entry.cwd,
      // Null when none was set, and then no timer is armed: the reader refused
      // any wall clock that is not a duration, so a set one always converts.
      wallClockMs: entry.limits.wallClock === undefined ? null : durationMs(entry.limits.wallClock)!,
      onStop,
      onSpawned,
      // Each line read for what the session is doing, as it arrives. What a
      // line means is the harness's to say; this only passes on what it said.
      onLine: (line) => {
        const activity = spec.readActivity(line);
        if (activity !== null) onActivity(activity);
      },
    },
    // The same platform answer the hangup wiring uses, so a session is never
    // spawned for one platform while the runner's signals are wired for another.
    { isWindows: deps.isWindows },
  );
  if (ending.spawnProblem !== null) return spawnFailed(ending.spawnProblem);

  return readOutcome({
    stdout: ending.stdout,
    stderr: ending.stderr,
    exitCode: ending.exitCode,
    timedOut: ending.timedOut,
    stoppedBy: ending.stoppedBy,
    signal: ending.signal,
    windows: ending.windows,
    credentialVariable: entry.env.harness,
  });
}

/** An outcome for a session that never started. */
function spawnFailed(message: string): Outcome {
  return {
    kind: "spawn-failed",
    message,
    sessionId: null,
    costUsd: null,
    turns: null,
    durationMs: null,
    exitCode: null,
    signal: null,
    // Nothing was spawned, so no session reached the workspace server to be
    // refused by it. The two the key explains are told apart by what the run
    // held, not by this.
    workspaceToolsRefused: false,
  };
}

/** `mdbrain run`, as the registry declares it. */
export const run: CommandSpec = {
  name: "run",
  summary: "poll for the configured agents' work and start a session for each unit",
  flags: [{ name: "once", summary: "one poll, then exit" }],
  run(context) {
    return runRun(defaultDeps, context);
  },
};

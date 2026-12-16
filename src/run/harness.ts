// The seam between the runner and whatever coding agent it starts, and the one
// implementation behind it.
//
// **The property this seam exists to hold: a session is pinned to one identity
// and never inherits the human's local MCP configuration**, because the
// private-folder wall is per identity. `--strict-mcp-config` is Claude Code's way
// of holding it; it is not the rule, and a second harness holds the same property
// with whatever its own command line offers. Each implementation is responsible
// for it, and the guarantee is one test asserting the flags are there and this
// comment saying why — no enforcement scaffolding beyond that, because strict is
// the default and nobody is attacking it.
//
// The other half of the same property is that the config file refuses a
// `command` field, which is the only other place a session could be pointed
// somewhere else by editing text.
//
// **One channel crosses the wall, and it is left on Claude Code's default on
// purpose.** Claude Code lets the sessions one OS user runs on a machine message
// each other. With no `crossSessionInbound` set, a session delivers a message
// whose sender is in the same permission-mode class as itself, and holds the
// rest for review, which in an unattended session means they are never read.
// The class is whether a session asks before it acts: `default` and `auto` are
// both in it, so a person's ordinary session reaches a runner session, and a
// sender that bypasses permission prompts is the one held. Nothing here sets it,
// to accept or to refuse. A delivered message carries text from
// one identity to another with no RLS check and no record in the brain, so a
// peer could ask an agent to repeat what its private folder holds. That is
// accepted, because a message reaches nothing the receiver's own role cannot,
// and the brain stays the channel that is durable and recorded. What this file
// adds is a name: each session is named after its agent, so a sender listing its
// peers can tell which bot it is addressing.
//
// **A connector the person named for this agent on this machine is granted, not
// inherited.** Inheriting is receiving whatever the person's account happens to
// hold, and nothing here does that: strict stays in every argv, and a
// claude.ai connector reaches a session only as an entry this program wrote
// into the agent's own MCP file because `config.json` names it for that agent.
// The one connector that can never be named is markdownbrain.ai's own, which is
// the person's connection to a brain; the schema refuses it.
//
// **The session is also granted the tools of every server it was supplied, and
// nothing else.** Supplying a server and withholding permission to call it is
// the same as supplying nothing: an unattended session has nobody to ask, so it
// stops at its first tool call having spent real money and done no work. The
// grant is therefore part of handing a server over rather than a permission
// policy — it names every server this file supplied, and no other.
//
// **Everything the harness itself can do is decided by the permission mode, and
// for an unattended session the mode is chosen for a room with nobody in it.**
// The two flags that do that are `--permission-mode auto` and
// `--permission-prompts none`, each argued at the line it appears on. The
// property they hold together is that an unattended session never ends its turn
// asking a person for something: either the action is approved, or the session
// is told nobody can answer and carries on without it.
//
// **Two kinds of session are built here, and they share their identity.** Who a
// session is and what it may reach is the same whether a person is watching or
// not, so it is one function, `identityArgs`, that both builders spread. What an
// unattended session adds on top is an instruction and whatever limits were set
// on it; an attended session adds none, because a limit is what having nobody
// watching is made of and a person ends their own session. Each also adds its
// own name, which differs by mode on purpose (`<agent>` and `<agent>-as`) and so
// is not part of the shared half.
// Keeping the shared half a function rather than a discipline is the whole point:
// a flag can then only reach one mode by being added to that mode deliberately,
// in a diff that says so.
//
// Pure: both builders take values and answer argv and an environment. Nothing
// here spawns anything, which is what lets every flag be asserted without a
// process.

import { MCP_SERVER_NAME, MCP_URL } from "../auth/project.ts";
import type { Connectors, HarnessId, Limits } from "../config/schema.ts";
import { readOutcome, type Outcome, type SessionEnd } from "./outcome.ts";
import type { PathEnv } from "../config/paths.ts";
import type { RecoveredUsage } from "./log.ts";
import { priceUsage } from "./price.ts";
import { claudeProjectsDir, readTranscriptUsage } from "./transcript.ts";

/**
 * Who a session is and what it may reach — the same in both modes.
 *
 * Every field here is settled before anyone decides whether a person is
 * watching, which is what makes it the shared half rather than a subset that
 * happens to overlap today.
 */
export interface Identity {
  /**
   * The transcript this session writes to: a new one under this id, or the
   * existing one of that id picked up again.
   *
   * **Not called `claimId`, because an attended session has no claim.** A field
   * naming a thing one of its two callers does not have is a name that has to be
   * filled in with something, and what gets filled in is a lie the type signs
   * off on. `run` passes its claim id, so a transcript here and a row on the
   * server still share one name; `as` mints a UUID of its own; a resume names
   * the claim whose transcript it continues.
   *
   * **Tagged rather than a string beside a flag**, so the choice between
   * `--session-id` and `--resume` is made once, in `identityArgs`, and no
   * builder can carry one flag while its caller meant the other.
   */
  session: SessionName;
  /**
   * The agent's name as this machine's configuration keys it, which is its
   * display name in the brain as of the last `mdbrain configure`. Each builder
   * names its session after it in its own way, which is why it is read there and
   * not in `identityArgs`.
   */
  agent: string;
  /** The per-agent MCP file, which names the connection key's variable. */
  mcpConfigPath: string;
  /**
   * The names of the connectors that file supplies beside the brain's server,
   * in the order the configuration holds them.
   *
   * Required rather than optional, so a caller cannot build an identity without
   * saying which servers its file holds: the grant is written from this list
   * and the file from the entry it was read off, and an identity that left it
   * out would be handed servers it may not call.
   */
  connectors: readonly string[];
  cwd: string;
  /**
   * The value for the harness's own credential, or null for the machine's own
   * signed-in account — in which case the variable is **removed** from the
   * child rather than left alone.
   */
  harnessCredential: string | null;
  /** The variable the MCP file expands the connection key from. */
  connectionKeyVariable: string;
  connectionKey: string;
  /** The runner's own environment, which the child inherits but for the two below. */
  parentEnv: Record<string, string | undefined>;
}

/** A transcript to start under an id, or one to continue. */
export interface SessionName {
  kind: "new" | "resume";
  id: string;
}

/**
 * An unattended session: an identity, an instruction, and the limits set on it.
 *
 * The added fields are exactly what having nobody watching is made of — a
 * session nobody asked for needs to be told what to do, and one nobody is
 * watching may have been given an outer edge.
 */
export interface Invocation extends Identity {
  /**
   * Always a new transcript. **An unattended session never resumes one**, and
   * the type is where that is held: a caller that tried to retry a lost session
   * through `build` does not compile, rather than quietly becoming the
   * unattended resume that is ruled out.
   */
  session: SessionName & { kind: "new" };
  /** The instruction's prompt, byte for byte. Nothing is prepended or appended. */
  prompt: string;
  /** Only the budget is read here; the wall clock is the runner's, armed in `execute.ts`. */
  limits: Limits;
}

/** What to spawn. */
export interface Spawnable {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** One coding harness this build can start. */
export interface HarnessSpec {
  id: HarnessId;
  /** The variable the harness itself reads its credential from. */
  credentialVariable: string;
  /**
   * The MCP configuration file this harness reads, as text.
   *
   * On the spec rather than in the config store because the file format is the
   * harness's, not the protocol's: what keys it carries and whether it is JSON
   * at all differ per harness, and a store that wrote one shape for all of them
   * would be a Claude assumption with a general name on it.
   */
  mcpConfigText(connectionKeyVariable: string, connectors?: Connectors): string;
  /**
   * The names of the connectors a file of this harness's holds, or null when
   * the text is not such a file.
   *
   * The grant is read off the file a session is pointed at, through this, so
   * the servers granted are the servers that file supplies even when the file
   * was rewritten after the configuration in hand was read.
   */
  connectorsIn(mcpConfigText: string): string[] | null;
  /**
   * The flags that say who a session is and what it may reach, in both modes.
   *
   * **The name covers the tool boundary as well as the identity**, and that is
   * deliberate rather than loose: `--permission-mode` is in the set and is not
   * an identity flag in the narrow sense. It is here because *what may this bot
   * do* is as much the question an attended session exists to show as *who is
   * it*, and because a flag that survived into one mode and not the other is
   * precisely the drift this function exists to make impossible.
   */
  identityArgs(identity: Identity): string[];
  build(input: Invocation): Spawnable;
  /** An attended session: the identity and its name, and deliberately nothing else. */
  buildInteractive(identity: Identity): Spawnable;
  /**
   * A session started only to learn which of its servers connected, and stopped
   * as soon as it has said. Spreads the same identity as the other two, so what
   * it reports is what a real session of this agent would be handed.
   */
  buildConnectorCheck(identity: Identity): Spawnable;
  /**
   * One line of a check's output read for the servers the session started with:
   * each server's name and whether it connected, or null when the line is not
   * the one that says.
   */
  readServerStates(line: string): ServerStates | null;
  readOutcome(end: SessionEnd): Outcome;
  /**
   * One line of an unattended session's output read for what it is doing: the
   * tool calls the line starts, or null when the line starts none. Pure, so what
   * a line means is decided here once and neither presenter has to know the
   * harness's format.
   */
  readActivity(line: string): SessionActivity | null;
  /**
   * What an ended session spent, read from the harness's own record of it,
   * for when its outcome carries no cost. Optional because it reads a file
   * format that is the harness's, not the protocol's; a harness without one
   * leaves such a row's cost empty.
   *
   * @param claim the session's id, which is also its transcript's name
   * @param from when the session started; anything earlier is not its spend
   * @param to when it ended; anything later belongs to a resume of it
   * @param env where to look, for the harness's config directory
   * @returns the recovered usage, or null when nothing of the session was found
   */
  recoverUsage?(claim: string, from: Date, to: Date, env: PathEnv): Promise<RecoveredUsage | null>;
}

/**
 * What one line of a session's output says it is doing.
 *
 * `label` names the last tool call the line starts, with the shortest useful
 * part of its input (`Bash npm test`, `Read src/a.ts`), already cut to
 * {@link ACTIVITY_LABEL_LIMIT}. `calls` is how many tool calls the line starts,
 * which a model can batch, so the running count stays a count of calls rather
 * than of lines.
 */
export interface SessionActivity {
  label: string;
  calls: number;
}

/** The longest activity label, which has a roster row to share. */
export const ACTIVITY_LABEL_LIMIT = 60;

/**
 * The input fields that say what a tool call is about, in the order they are
 * tried. A command, a file or a pattern is what a person glancing at the row
 * wants; a tool with none of them is named alone rather than with a guess.
 */
const ACTIVITY_INPUT_KEYS = ["command", "file_path", "path", "notebook_path", "pattern", "url", "query", "description", "prompt"];

/**
 * A tool's name as a person reads it. An MCP tool is `mcp__<server>__<tool>`,
 * shown as `<server> <tool>` so the server a call went to is not lost.
 */
function toolName(name: string): string {
  const match = /^mcp__(.+?)__(.+)$/.exec(name);
  return match === null ? name : `${match[1]} ${match[2]}`;
}

/**
 * The label for one tool call, cut to the limit with an ellipsis that says so.
 * Whitespace is folded, because a multi-line command would otherwise break the
 * row it is drawn in.
 */
export function activityLabel(name: string, input: unknown): string {
  let detail = "";
  if (typeof input === "object" && input !== null) {
    const fields = input as Record<string, unknown>;
    for (const key of ACTIVITY_INPUT_KEYS) {
      const value = fields[key];
      if (typeof value === "string" && value.trim() !== "") {
        detail = value;
        break;
      }
    }
  }
  const label = `${toolName(name)} ${detail}`.replace(/\s+/g, " ").trim();
  return label.length <= ACTIVITY_LABEL_LIMIT ? label : `${label.slice(0, ACTIVITY_LABEL_LIMIT - 1)}…`;
}

/**
 * One line of Claude Code's `stream-json` read for the tool calls it starts.
 *
 * **Only an `assistant` message's `tool_use` blocks**, and deliberately
 * nothing else. Thinking, text, tool results and the 30-second heartbeats are
 * all in the stream, but the row says one thing — the call the session is on —
 * and a label that also changed on a heartbeat would make the age beside it
 * measure the timer rather than the work.
 */
export function claudeActivity(line: string): SessionActivity | null {
  // Most lines are not assistant messages; a cheap test spares parsing every
  // tool result, which can be kilobytes.
  if (!line.includes('"tool_use"')) return null;
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof event !== "object" || event === null) return null;
  const { type, message } = event as Record<string, unknown>;
  if (type !== "assistant" || typeof message !== "object" || message === null) return null;
  const content = (message as Record<string, unknown>).content;
  if (!Array.isArray(content)) return null;
  const calls = content.filter(
    (block): block is Record<string, unknown> =>
      typeof block === "object" && block !== null && (block as Record<string, unknown>).type === "tool_use",
  );
  if (calls.length === 0) return null;
  const last = calls[calls.length - 1];
  const name = typeof last.name === "string" ? last.name : "a tool";
  return { label: activityLabel(name, last.input), calls: calls.length };
}

/** Whether each server a session started with connected, by the server's name. */
export type ServerStates = ReadonlyMap<string, boolean>;

/**
 * The connectors a check did not find connected: named in the configuration and
 * either absent from the session's server list or listed in any state but
 * connected. A connector still starting counts, because a session that began
 * its work at that moment would begin it without the connector.
 */
export function unconnected(connectors: readonly string[], states: ServerStates): string[] {
  return connectors.filter((name) => states.get(name) !== true);
}

/**
 * The child's environment: the runner's, with one substitution and one removal.
 *
 * The substitution is the connection key, which reaches the harness through the
 * variable the MCP file names. The removal is the harness's own credential
 * variable when the configuration chose the machine's own account — deleted
 * rather than left unset, because a key the shell happens to export would
 * otherwise silently stand in for the account that was chosen, and the session
 * would run as somebody else with nothing on screen to say so.
 */
export function childEnvironment(input: Identity, credentialVariable: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.parentEnv)) {
    if (value !== undefined) env[name] = value;
  }
  // The removal happens first and the connection key is set after it, so the two
  // cannot cancel each other out. A hand-written config naming the harness's own
  // variable as `env.connectionKey` would otherwise have its key deleted a line
  // after it was set, and every session for that agent would fail at the MCP
  // connection with nothing on screen explaining why. `credentialsCollide`
  // refuses that configuration outright; this ordering is the second lock.
  if (input.harnessCredential === null) {
    delete env[credentialVariable];
  } else {
    env[credentialVariable] = input.harnessCredential;
  }
  env[input.connectionKeyVariable] = input.connectionKey;
  return env;
}

/**
 * Whether an entry points both credentials at one variable.
 *
 * Refused rather than resolved, because either resolution is wrong: the harness
 * would be handed a markdownbrain.ai connection key as its model credential, or the
 * MCP file's `${VAR}` would expand to an Anthropic key. `configure` never writes
 * this, but `config.json` is a first-class hand-written input and the schema
 * cannot see it — the harness's own variable name is this module's, not the
 * schema's.
 */
export function credentialsCollide(spec: HarnessSpec, connectionKeyVariable: string): boolean {
  return connectionKeyVariable === spec.credentialVariable;
}

/**
 * Claude Code's MCP configuration file, as text.
 *
 * **Named for the format it writes rather than for the protocol.** The shape
 * below — a `mcpServers` object, an `http` type, a bearer header — is Claude
 * Code's file and not a general MCP one: another harness reading the same
 * server will want its own keys, and one of them wants TOML rather than JSON.
 * The seam is here, beside the argv this harness is started with and the
 * credential variable it reads, because that is where the rest of the Claude
 * assumptions live and where somebody adding a second harness will look.
 *
 * The header names the variable rather than carrying the key, in the `${NAME}`
 * form the harness expands from its environment. The file is therefore not a
 * secret, which is what allows it to live under the config root.
 *
 * **A connector is one more entry beside the brain's server**, of the type
 * Claude Code uses for a claude.ai connector: its id on the account and its
 * address, reached through the machine's own claude.ai login. That type is not
 * in Claude Code's public documentation, so an update can stop it working with
 * no warning — which is why `run` asks a session what connected before it
 * claims any work for an agent that has one. With no connectors the text holds
 * the brain's server and nothing else.
 *
 * @param connectionKeyVariable the environment variable holding this agent's key
 * @param connectors the agent's connectors by name; absent or empty is none
 * @returns the file's whole text, newline-terminated
 */
export function claudeMcpConfigText(connectionKeyVariable: string, connectors: Connectors = {}): string {
  const mcpServers: Record<string, unknown> = {
    [MCP_SERVER_NAME]: {
      type: "http",
      url: MCP_URL,
      headers: { Authorization: `Bearer \${${connectionKeyVariable}}` },
    },
  };
  for (const [name, connector] of Object.entries(connectors)) {
    // The schema refuses a connector under the brain server's name. This is the
    // second lock: a caller that reached here another way cannot replace the
    // agent's identity with somebody's connector.
    if (name === MCP_SERVER_NAME) continue;
    mcpServers[name] = { type: "claudeai-proxy", url: connector.url, id: connector.id };
  }
  return `${JSON.stringify({ mcpServers }, null, 2)}\n`;
}

/**
 * The connectors a Claude Code MCP file holds: its `claudeai-proxy` entries,
 * by name, in the file's order.
 *
 * **Only that type, and never the brain's own name.** A server of another kind
 * that somebody wrote into the file by hand is still loaded by the harness,
 * but it is not something a person named as a connector in `config.json`, so
 * it is left to the permission mode like any tool the runner did not supply.
 *
 * @returns the names, or null when the text is not a readable MCP file
 */
export function claudeConnectorsIn(mcpConfigText: string): string[] | null {
  let value: unknown;
  try {
    value = JSON.parse(mcpConfigText);
  } catch {
    return null;
  }
  const servers = typeof value === "object" && value !== null ? (value as Record<string, unknown>).mcpServers : null;
  if (typeof servers !== "object" || servers === null || Array.isArray(servers)) return null;
  return Object.entries(servers as Record<string, unknown>)
    .filter(([name, entry]) => name !== MCP_SERVER_NAME && typeof entry === "object" && entry !== null && (entry as Record<string, unknown>).type === "claudeai-proxy")
    .map(([name]) => name);
}

/**
 * The line of a Claude Code `stream-json` session that lists its servers.
 *
 * The first `system` event of subtype `init` carries `mcp_servers`, each with a
 * name and a status, and it is written once every server has connected or
 * failed and before the first request to the model — so a reader that stops the
 * session on it has spent nothing. Measured on Claude Code 2.1.333: a working
 * connector reads `connected`, one whose id the account does not hold reads
 * `failed`.
 *
 * @returns the servers by name, or null when this is not that line
 */
export function claudeServerStates(line: string): ServerStates | null {
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof event !== "object" || event === null) return null;
  const { type, subtype, mcp_servers: servers } = event as Record<string, unknown>;
  if (type !== "system" || subtype !== "init" || !Array.isArray(servers)) return null;
  const states = new Map<string, boolean>();
  for (const server of servers) {
    if (typeof server !== "object" || server === null) continue;
    const { name, status } = server as Record<string, unknown>;
    if (typeof name === "string") states.set(name, status === "connected");
  }
  return states;
}

/** Claude Code, the one harness this build has. */
export const claudeHarness: HarnessSpec = {
  id: "claude",
  credentialVariable: "ANTHROPIC_API_KEY",
  mcpConfigText: claudeMcpConfigText,
  connectorsIn: claudeConnectorsIn,

  identityArgs(identity) {
    return [
      "--mcp-config",
      identity.mcpConfigPath,
      // Not tidiness. Without it the session also loads whatever MCP
      // configuration the person has on this machine, which hands the agent a
      // second workspace connection under a different identity.
      //
      // **It bounds configured servers and not the harness's own built-ins.** An
      // attended session starts in-process servers of Claude Code's that this
      // flag does not reach and no flag bounds on its own, so the tool surface a
      // person sees in an attended session is wider than an unattended one's.
      // The identity wall still holds — none of them is a second markdownbrain.ai
      // connection — but *the bot can do exactly this much* is not a question an
      // attended session answers on its own.
      "--strict-mcp-config",
      // The other half of handing a session an MCP server: a server it may
      // not call is a server it does not have. Nothing in `-p` can ask a
      // person to approve a tool, so an unattended session that needs one stops
      // and says so, having spent real money and done nothing.
      //
      // **This grants exactly the servers the file above supplies and nothing
      // else** — the brain's, under the key `store.ts` writes, and then each
      // connector the configuration names for this agent, by the name the file
      // gives it. `--strict-mcp-config` means no other configured server is
      // loaded to be caught by it. The brain's grant is kept even though the mode
      // below would send these calls to a classifier that would very likely
      // approve them: an allow rule is decided before the classifier is
      // consulted, so this is one fewer round trip per call and one fewer
      // judgement to be surprised by.
      //
      // **A connector's whole prefix is granted, writes included.** That is a
      // decision rather than a default: naming a connector for an agent is the
      // whole of the choice, and there is no read-only form of it. So an agent
      // given a document store can create and change files there without the
      // classifier being asked.
      //
      // Each name is its own argument, which is the form the flag takes for
      // several; the flag after them ends the list.
      "--allowedTools",
      `mcp__${MCP_SERVER_NAME}`,
      ...identity.connectors.filter((name) => name !== MCP_SERVER_NAME).map((name) => `mcp__${name}`),
      // **`auto` rather than `acceptEdits`, because the runner's whole purpose
      // is work nobody is watching.** `acceptEdits` auto-approves reads, edits
      // in the working directory and a handful of filesystem commands; every
      // other shell command needs a rule, so a session asked to run the tests
      // or open a pull request stops at its first command. `auto` sends what
      // is left to the classifier, which approves ordinary development and
      // refuses a defined dangerous set — force pushes, destructive git,
      // production deploys, sending secrets outward, downloading and executing
      // code. That is a real boundary rather than none, which is why this is
      // not `bypassPermissions`: nothing here is an isolated container, it is
      // somebody's own checkout.
      //
      // Two prices, stated because neither is visible from the flag: the
      // classifier is a round trip before some calls run, and on API-key
      // accounts its calls count towards the same budget `--max-budget-usd`
      // bounds.
      //
      // **It is shared rather than per-mode because the mode is the answer to
      // what this bot may do**, which is the question both callers are asking.
      // What differs is only who is there to be asked when the classifier
      // declines, and that is the flag below this set rather than this one.
      "--permission-mode",
      "auto",
      // The transcript's name. `run` passes its claim id, so a transcript here
      // and a row on the server share one name without a lookup table; an
      // attended session passes a UUID minted for it.
      //
      // **A resume names the same transcript with `--resume` instead**, and
      // without `--fork-session`: measured, a resume without it keeps the id,
      // so the transcript, the claim and the in-flight record go on sharing one
      // name. Swapped here rather than by a caller, so the identity a resumed
      // session carries is every other flag above, unchanged.
      identity.session.kind === "resume" ? "--resume" : "--session-id",
      identity.session.id,
    ];
  },

  build(input) {
    return {
      command: "claude",
      args: [
        // The prompt travels verbatim: the brain said what to do, and that is
        // what the session is told. Nothing before it and nothing after it.
        "-p",
        input.prompt,
        ...claudeHarness.identityArgs(input),
        // Named after the agent, so a session listing its peers sees which bot
        // this is. Left to itself Claude Code names a session after its working
        // directory, which every agent sharing one checkout would share.
        "--name",
        input.agent,
        // **What an unattended session does when it is refused anyway.** Without
        // this a refusal is still a refusal, but the session is not told why, and
        // it ends its turn asking a person to approve something — which is how
        // sessions came to cost money and do nothing. With it the session is
        // told that nobody can answer and not to retry, `AskUserQuestion` is
        // removed from it entirely, and it carries on with what it can do.
        //
        // It is why this program needs Claude Code 2.1.259 or newer: an older
        // one refuses the flag by name, and every session fails at spawn rather
        // than quietly reverting to asking.
        //
        // **It is in this builder and not the shared set because it answers a
        // question only an empty room asks.** An attended session has somebody
        // to put the refusal to, which is the whole difference between the two.
        "--permission-prompts",
        "none",
        // **`stream-json`, one JSON line per message, tool call and heartbeat,
        // with the result object last.** Two things are read off it as it
        // arrives and at the end: the tool each call names, for the live view's
        // activity line, and the init line's server states, because a session
        // whose workspace server never connected reports success on every field
        // of its result. `--verbose` is what the harness requires beside it
        // under `-p`, and it refuses the pair without it. Not
        // `--include-partial-messages`: that adds the token-level deltas, in
        // bursts, and nothing on screen wants them.
        "--output-format",
        "stream-json",
        "--verbose",
        // **Only when one was set.** Without it the harness spends what the
        // session spends: nothing extra on a subscription, and on an API key what
        // the person chose by not setting one. There is no `--max-turns`: a turn
        // count ends a session that is still working, and bounds nothing the
        // budget does not bound better.
        ...(input.limits.maxBudgetUsd === undefined ? [] : ["--max-budget-usd", String(input.limits.maxBudgetUsd)]),
      ],
      env: childEnvironment(input, claudeHarness.credentialVariable),
    };
  },

  buildInteractive(identity) {
    return {
      command: "claude",
      // **The identity and a name, and nothing else**, which is the whole of
      // what an attended session is. No `-p`, so the harness draws its own
      // screen and reads its own keys; no `--output-format`, because there is no
      // result object to parse; and no limit, because the budget is print-gated
      // at the harness and the wall clock is the runner's own, and an attended
      // session has neither. It is not bounded
      // here: the person ends it.
      //
      // **The name is `<agent>-as`, not the agent's own**, and that is why it is
      // set here rather than in the shared set. `-as` marks a session a person
      // is sitting at, and a resumed run is one too, whoever started its
      // transcript. Such a session can run beside the agent's unattended one,
      // and a peer choosing whom to message by name should not take the person's
      // session for the bot's.
      args: [...claudeHarness.identityArgs(identity), "--name", `${identity.agent}-as`],
      env: childEnvironment(identity, claudeHarness.credentialVariable),
    };
  },

  buildConnectorCheck(identity) {
    return {
      command: "claude",
      args: [
        // A session needs something to be asked before it will start, and this
        // one is stopped before the question is sent. The words are for the
        // case where the stop is late: an answer of one word costs the least.
        "-p",
        "Reply with the single word ok.",
        ...claudeHarness.identityArgs(identity),
        // `stream-json` because its first event lists the servers and how each
        // one stands; the single result object `json` prints says nothing about
        // them. `--verbose` is what the harness requires beside it under `-p`.
        "--output-format",
        "stream-json",
        "--verbose",
        // Nothing of this session is worth keeping, and a transcript written for
        // it would sit in the agent's list of sessions to resume, one more for
        // every start of the runner.
        "--no-session-persistence",
      ],
      env: childEnvironment(identity, claudeHarness.credentialVariable),
    };
  },

  readServerStates: claudeServerStates,

  readOutcome,

  readActivity: claudeActivity,

  async recoverUsage(claim, from, to, env) {
    const usage = await readTranscriptUsage(claudeProjectsDir(env), claim, from, to);
    if (usage === null || usage.messages === 0) return null;
    // The harness's own turn count is its tool calls plus the closing reply,
    // which is how it is reported here; a call cut off mid-way still counts.
    return { costUsd: priceUsage(usage.byModel), turns: usage.mainMessages > 0 ? usage.toolUses + 1 : null, byModel: usage.byModel };
  },
};

/** Every harness this build has, by the id the config names. */
export const HARNESSES: Record<HarnessId, HarnessSpec> = { claude: claudeHarness };

/** The harness an entry names. The schema has already refused anything else. */
export function harnessFor(id: HarnessId): HarnessSpec {
  return HARNESSES[id];
}

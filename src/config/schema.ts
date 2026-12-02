// What the runner's own configuration file is, and what it refuses.
//
// The file holds local execution only: which agents this machine runs and how
// each one is invoked. Nothing about what to watch — that is compiled server-side
// out of the brain's own configuration, which this program never opens — and
// **never a secret**: this is the file a person copies to a second machine, so a
// credential field holds the NAME of an environment variable, never a value.
// The one credential this program does hold — the agent's connection key, which
// `configure` asks the server for — lives in the machine's key store under the
// state root, never here; `secrets.ts` is where that boundary is kept.
//
// Pure, in the shape the session decision has: text in, a config or one sentence
// out, no disk anywhere. That is what lets every refusal be tested without a
// file, and what lets a hand-written or copied file be a first-class input rather
// than a fallback — `parseConfig` is the whole contract, and `configure` is one
// writer of it.
//
// **Versioned from the first write.** The file lives on other people's machines
// and cannot be migrated by deploying, so the version is the first thing read and
// the one field that decides whether the shape as a whole is understood. Below
// it, fields this build does not know are tolerated, so a file written by a later
// minor addition still reads.

import { isAbsolute } from "node:path";
import { MCP_SERVER_NAME, MCP_URL } from "../auth/project.ts";

/** The shape this build writes and reads. */
export const CONFIG_VERSION = 1;

/**
 * The server's hard cap on sessions an hour per agent. Duplicated here rather
 * than imported, because this program imports nothing from the rest of the
 * repository; the server clamps to its own copy, so a disagreement between the
 * two shows up as a refusal at write time rather than a silent clamp on the wire.
 */
export const SESSION_CAP_HARD_MAX = 10;

/** The harnesses this build can start. A name outside this list is refused by name. */
export const KNOWN_HARNESSES = ["claude"] as const;
export type HarnessId = (typeof KNOWN_HARNESSES)[number];

/**
 * The limits one unattended session runs under, **each absent unless somebody
 * set it**.
 *
 * Opt-in rather than defaulted, because a default limit is a limit nobody chose:
 * a wall clock nobody set ends a session that is still doing real work, and a
 * file that writes every default into every agent cannot tell a chosen value
 * from an accepted one. So an absent field is *none* — the harness spends what
 * the session spends, and the runner arms no timer — and a field present is a
 * decision somebody made. There is no turn limit: a turn count ends a session
 * that is still working, and bounds nothing the budget does not bound better.
 */
export interface Limits {
  /** Dollars; the harness enforces it. */
  maxBudgetUsd?: number;
  /** A duration with a unit, `2h`; the runner enforces it. */
  wallClock?: string;
}

/**
 * One claude.ai connector a person named for one agent on this machine.
 *
 * Neither field is a secret: the id names a connector on a claude.ai account,
 * and the call is authorised by the machine's own login to that account, so a
 * config copied to a machine signed in elsewhere names an id that account does
 * not have and the connector simply fails to connect there.
 */
export interface Connector {
  /** The connector's id on the claude.ai account, `mcpsrv_…`. Per account. */
  id: string;
  /** The connector's own address, `https` only. */
  url: string;
}

/**
 * An agent's connectors, keyed by the name each has in a session — the server
 * name its tools arrive under, `mcp__<name>__…`.
 */
export type Connectors = Record<string, Connector>;

/** An empty connector map with no prototype, for the reason {@link newAgentMap} gives. */
export function newConnectorMap(): Connectors {
  return Object.create(null) as Connectors;
}

/** An entry's connectors as a list, in the order the file holds them; empty when it has none. */
export function connectorsOf(entry: { connectors?: Connectors }): Array<[string, Connector]> {
  return Object.entries(entry.connectors ?? {});
}

/** The names of an entry's connectors, in the order the file holds them. */
export function connectorNames(entry: { connectors?: Connectors }): string[] {
  return Object.keys(entry.connectors ?? {});
}

/**
 * What is wrong with a connector's name, or null.
 *
 * The name is the server's key in the MCP file and the prefix its tools are
 * granted by, so it is held to what both can carry without quoting: lower-case
 * letters, digits and hyphens, starting with a letter. **The runner's own
 * server name is refused**, because a second entry under it would replace the
 * agent's connection to the brain, which is its identity.
 */
export function connectorNameProblem(name: string): string | null {
  if (name === MCP_SERVER_NAME) return `"${MCP_SERVER_NAME}" is the name of the agent's own connection to its brain, and a connector cannot take it.`;
  if (!/^[a-z][a-z0-9-]*$/.test(name)) return "A connector's name is lower-case letters, digits and hyphens, starting with a letter.";
  return null;
}

/** What is wrong with a connector's id, or null. */
export function connectorIdProblem(id: string): string | null {
  return /^mcpsrv_[A-Za-z0-9_-]+$/.test(id) ? null : "A connector's id starts with mcpsrv_.";
}

/**
 * What is wrong with a connector's address, or null.
 *
 * **The markdownbrain.ai MCP server is refused under any name.** That connector
 * is the person's own connection to a brain, and an agent's session is pinned
 * to the agent's identity precisely so that it never holds the person's.
 */
export function connectorUrlProblem(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "A connector's url is an https address.";
  }
  if (parsed.protocol !== "https:") return "A connector's url is an https address.";
  // A placeholder is refused because the harness expands `${NAME}` in this file
  // from the session's environment, so the address read here would not be the
  // address used.
  if (url.includes("${")) return "A connector's url is an https address, written out in full.";
  // By hostname, with the root's trailing dot taken off, so two spellings of
  // one host are one host.
  if (parsed.hostname.toLowerCase().replace(/\.$/, "") === new URL(MCP_URL).hostname) {
    return "That is markdownbrain.ai's own MCP server, which would give the agent your connection to the brain beside its own; it cannot be a connector.";
  }
  return null;
}

/** The sentence refusing connectors on an agent that pays with an API key. */
export const CONNECTORS_NEED_ACCOUNT =
  "connectors need this machine's own Claude Code account, and this agent pays with an API key";

/** One agent this machine runs. Keyed in the file by the agent's display name. */
export interface AgentEntry {
  /** The agent's row id at configure time — what tells *renamed* from *gone*. */
  id: string;
  harness: HarnessId;
  /**
   * Whether `run` asks for this agent's work.
   *
   * **False is an identity and not a lesser entry.** Everything that makes an
   * agent runnable here — its key, its per-agent MCP file, its checkout, its
   * harness credential — is written for it either way; what false withholds is
   * only the poll, so `mdbrain as <agent>` starts a session as it and `mdbrain
   * run` never names it in a claim. That is the difference between an agent this
   * machine *can be* and an agent this machine *works as*, and it is one a
   * person has to be able to say out loud: before it existed, holding a bot's
   * identity meant enrolling it in the queue.
   *
   * **Absent is true**, which is what every file written before this field
   * existed meant. The consequence worth knowing is the downgrade: a build older
   * than this field reads past `pollsWork: false` and asks for that agent's
   * work, so the field bounds a runner rather than an agent, and revoking the
   * key is what bounds an agent.
   */
  pollsWork: boolean;
  /** The directory the harness is started in. Absolute. */
  cwd: string;
  env: {
    /**
     * The variable holding the harness's own credential, or **null** for the
     * harness's own signed-in account.
     *
     * Null is a first-class answer rather than an omission. A person who runs
     * `claude` in their shell with no key at all has a credential the harness
     * already holds, and naming a variable they do not have would make a
     * mandatory step out of something they do not need. It also decides a
     * question the variable cannot: with null recorded, `run` **removes** the
     * harness's own variable from the child's environment, so a key left in the
     * shell cannot quietly stand in for the account that was chosen.
     */
    harness: string | null;
    /**
     * The variable the agent's markdownbrain.ai connection key reaches the harness
     * through. The name only: the value is minted by the server and kept in
     * this machine's key store, and `run` sets the variable in the child's
     * environment from there.
     */
    connectionKey: string;
  };
  limits: Limits;
  /**
   * The claude.ai connectors this agent's sessions are handed, by name.
   *
   * **Absent is none**, and the field is written only when it holds one. Every
   * tool of a named connector is pre-approved, writes included, so naming one
   * here is the whole decision. The list lives in this file and nowhere else:
   * it says what this machine's login may lend this agent, which is a fact
   * about the machine and not about the brain.
   *
   * A build older than this field reads past it, so its sessions run without
   * the connectors and a save from it drops them. That fails safe: the older
   * build grants less, never more.
   */
  connectors?: Connectors;
}

/** The whole file, as this build understands it. */
export interface Config {
  version: typeof CONFIG_VERSION;
  /** The runner's ceiling on sessions an hour per agent, or null to let the server's stand. */
  sessionsPerHour: number | null;
  agents: Record<string, AgentEntry>;
}

/**
 * What a read of the text produced: a config, or the sentence refusing it.
 *
 * `oldLimits` says the text still holds an agent's `bounds`, the key an earlier
 * build wrote every limit under. It is read past like any unknown key, and said
 * out loud by `run`, because what it held — a turn count, a budget, a wall clock
 * — stopped applying the moment this build read it, and a person who wrote one
 * on purpose is owed knowing that.
 */
export type ConfigReading = { kind: "config"; config: Config; oldLimits: boolean } | { kind: "problem"; message: string };
/**
 * How often `run` asks for work, as a fixed interval nobody sets.
 *
 * **A constant rather than a setting, because work no longer arrives by poll.**
 * The runner is told when work lands and folds a burst into one read; the poll
 * is what makes a signal that is never sent, never delivered, or lost to a
 * socket nobody noticed had died cost latency instead of work. A safety net has
 * no interesting values, so offering one was a question with no answer a person
 * could reason about — and every answer to it was a way to make the net weaker.
 *
 * Forty-five minutes is chosen as long enough to be cheap and short enough to
 * still be a net: it is nine times fewer requests an hour than the five minutes
 * it replaces, and it bounds how long a unit can sit unstarted when its signal
 * did not arrive. **That bound is the exposure to know about** — the runner does
 * not ask for an agent that is already in a session, and a session ending is not
 * a database write, so nothing announces the moment a unit held back that way
 * becomes askable. The next poll is what finds it, and the next poll is this.
 */
export const POLL_MS = 45 * 60_000;
/** Whether any limit is set. */
export function hasLimits(limits: Limits): boolean {
  return limits.maxBudgetUsd !== undefined || limits.wallClock !== undefined;
}

/** The limits as written: the set fields only, in a stable order. */
function writtenLimits(limits: Limits): Limits {
  const out: Limits = {};
  if (limits.maxBudgetUsd !== undefined) out.maxBudgetUsd = limits.maxBudgetUsd;
  if (limits.wallClock !== undefined) out.wallClock = limits.wallClock;
  return out;
}

/** The connectors as written: by name in the order held, each field in a stable order. */
function writtenConnectors(connectors: Connectors): Connectors {
  const out = newConnectorMap();
  for (const [name, connector] of Object.entries(connectors)) out[name] = { id: connector.id, url: connector.url };
  return out;
}

/** The longest duration a timer can hold: past this, `setTimeout` fires at once rather than never. */
export const MAX_DURATION_MS = 2_147_483_647;

/**
 * An empty agents map with no prototype, so an agent named `__proto__` is an
 * entry like any other rather than an assignment to the object's prototype —
 * which would pass every check on the map and leave it empty.
 */
export function newAgentMap(): Record<string, AgentEntry> {
  return Object.create(null) as Record<string, AgentEntry>;
}

const UNITS: Record<string, number> = { s: 1_000, m: 60_000, h: 3_600_000 };

/**
 * A duration written with a unit, as milliseconds — or null when it is not one.
 *
 * A bare number is refused on purpose: it is the one value two readers can
 * disagree about while both look right.
 */
export function durationMs(text: string): number | null {
  const match = /^(\d+)([smh])$/.exec(text.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  const ms = amount * UNITS[match[2]];
  return amount > 0 && ms <= MAX_DURATION_MS ? ms : null;
}

/** Whether text is a legal environment variable name. */
export function isVariableName(text: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(text);
}

/**
 * Whether a value is a secret rather than the name of one.
 *
 * The two prefixes are the two credentials a person is most likely to paste here
 * by mistake: an Anthropic key and a markdownbrain.ai connection key. Refusing them
 * by shape is what keeps the promise that nothing in this file is worth stealing.
 */
export function looksLikeSecret(text: string): boolean {
  return /^(sk-|smd_agent_)/.test(text.trim());
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** One sentence refusing a field, naming it. */
function problem(message: string): ConfigReading {
  return { kind: "problem", message };
}

/**
 * An agent's `limits`, where **absent is none** — for the key and for each field
 * in it. Nothing is filled in: a missing field is the honest record of a limit
 * nobody set, and a default put back here would be a limit nobody chose.
 */
function readLimits(v: unknown, at: string): Limits | string {
  if (v === undefined || v === null) return {};
  if (!isRecord(v)) return `${at}.limits must be an object.`;
  const limits: Limits = {};
  if (v.maxBudgetUsd !== undefined && v.maxBudgetUsd !== null) {
    if (typeof v.maxBudgetUsd !== "number" || !(v.maxBudgetUsd > 0)) return `${at}.limits.maxBudgetUsd must be a positive number of dollars.`;
    limits.maxBudgetUsd = v.maxBudgetUsd;
  }
  if (v.wallClock !== undefined && v.wallClock !== null) {
    if (typeof v.wallClock !== "string" || durationMs(v.wallClock) === null) {
      return `${at}.limits.wallClock must be a duration with a unit, such as 2h.`;
    }
    limits.wallClock = v.wallClock;
  }
  return limits;
}

/**
 * An agent's `connectors`, where **absent is none**.
 *
 * Each refusal is one sentence naming the agent and the connector, and the
 * rules are the three judges above, which `configure` asks through as well, so
 * a file written by hand and an answer typed on the screen are held to one
 * standard.
 *
 * @param paysWithKey whether the entry names an API key for its harness;
 *   connectors load only for a claude.ai login, so the pair cannot work
 * @returns the connectors, undefined for none, or the sentence refusing them
 */
function readConnectors(v: unknown, at: string, paysWithKey: boolean): Connectors | undefined | { message: string } {
  if (v === undefined || v === null) return undefined;
  if (!isRecord(v)) return { message: `${at}.connectors must be an object of connectors by name.` };
  const names = Object.keys(v);
  if (names.length === 0) return undefined;
  if (paysWithKey) return { message: `${at}.connectors cannot be used: ${CONNECTORS_NEED_ACCOUNT}.` };
  const connectors = newConnectorMap();
  for (const name of names) {
    const where = `${at}.connectors["${name}"]`;
    const named = connectorNameProblem(name);
    if (named !== null) return { message: `${where} is refused: ${named}` };
    const entry = v[name];
    if (!isRecord(entry)) return { message: `${where} must be an object with an id and a url.` };
    const id = typeof entry.id === "string" ? connectorIdProblem(entry.id) : "A connector's id starts with mcpsrv_.";
    if (id !== null) return { message: `${where}.id is refused: ${id}` };
    const url = typeof entry.url === "string" ? connectorUrlProblem(entry.url) : "A connector's url is an https address.";
    if (url !== null) return { message: `${where}.url is refused: ${url}` };
    connectors[name] = { id: entry.id as string, url: entry.url as string };
  }
  return connectors;
}

function readVariable(v: unknown, at: string): string | { message: string } {
  if (typeof v !== "string" || v === "") return { message: `${at} must name an environment variable.` };
  if (looksLikeSecret(v)) {
    return { message: `${at} holds what looks like a key. Put the key in an environment variable and write that variable's name here.` };
  }
  if (!isVariableName(v)) return { message: `${at} must be a legal environment variable name, not "${v}".` };
  return v;
}

function readAgent(name: string, v: unknown): AgentEntry | string {
  const at = `agents["${name}"]`;
  if (!isRecord(v)) return `${at} must be an object.`;
  if (typeof v.id !== "string" || v.id === "") return `${at}.id must be the agent's id.`;
  if (typeof v.harness !== "string" || !(KNOWN_HARNESSES as readonly string[]).includes(v.harness)) {
    return `${at}.harness names a harness this build does not have: ${JSON.stringify(v.harness)}. Known: ${KNOWN_HARNESSES.join(", ")}.`;
  }
  if (typeof v.cwd !== "string" || !isAbsolute(v.cwd)) return `${at}.cwd must be an absolute path.`;
  if (!isRecord(v.env)) return `${at}.env must say where the credentials come from.`;
  // Absent or null is the harness's own signed-in account, and is written as an
  // absent field: a file that never mentions a variable is the honest record of
  // an agent that needs none.
  let harness: string | null = null;
  if (v.env.harness !== undefined && v.env.harness !== null) {
    const read = readVariable(v.env.harness, `${at}.env.harness`);
    if (typeof read !== "string") return read.message;
    harness = read;
  }
  const connectionKey = readVariable(v.env.connectionKey, `${at}.env.connectionKey`);
  if (typeof connectionKey !== "string") return connectionKey.message;
  // An earlier build's `bounds` is not read: every limit it held is dropped
  // here, and `parseConfig` reports that it was there. `limits` is a new key
  // rather than the old one reinterpreted, because a `bounds` in a file on disk
  // is a set of defaults nobody can tell from a choice.
  const limits = readLimits(v.limits, at);
  if (typeof limits === "string") return limits;
  if ("command" in v) return `${at}.command is not a field: the harness's command line is this program's, not the file's.`;
  // Absent is true, so a file written before the field existed keeps meaning
  // what it meant. A value that is not a boolean is refused rather than read as
  // truthy: `"false"` is the answer a person is most likely to write by hand for
  // this field, and taking it as *yes* would enrol an agent in the queue by the
  // exact keystrokes meant to keep it out.
  if (v.pollsWork !== undefined && typeof v.pollsWork !== "boolean") {
    return `${at}.pollsWork must be true or false: true asks for this agent's work, false keeps its identity for \`mdbrain as\` and never polls it.`;
  }
  const pollsWork = v.pollsWork === undefined ? true : v.pollsWork;
  const connectors = readConnectors(v.connectors, at, harness !== null);
  if (connectors !== undefined && "message" in connectors && typeof connectors.message === "string") return connectors.message;
  const entry: AgentEntry = { id: v.id, harness: v.harness as HarnessId, pollsWork, cwd: v.cwd, env: { harness, connectionKey }, limits };
  // Set only when there is one, so an entry with none carries no `connectors`
  // key at all and compares equal to one read from a file that never had it.
  if (connectors !== undefined) entry.connectors = connectors as Connectors;
  return entry;
}

/**
 * Reads the file's text into a config, or refuses it in one sentence.
 *
 * The version is read first and decides everything: absent or unknown is
 * refused by name, and a version newer than this build is refused with a
 * sentence naming an upgrade, since the remedy is not an edit.
 */
export function parseConfig(text: string): ConfigReading {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return problem("config.json is not JSON.");
  }
  if (!isRecord(value)) return problem("config.json must be a JSON object.");
  if (value.version === undefined) return problem("config.json has no version. This build writes version 1.");
  if (typeof value.version !== "number" || !Number.isInteger(value.version)) {
    return problem(`config.json's version must be a whole number, not ${JSON.stringify(value.version)}.`);
  }
  if (value.version > CONFIG_VERSION) {
    return problem(`config.json is version ${value.version}, and this build of mdbrain reads up to version ${CONFIG_VERSION}. Upgrade mdbrain rather than editing the file.`);
  }
  if (value.version < CONFIG_VERSION) {
    return problem(`config.json is version ${value.version}, which this build does not know.`);
  }

  // A `poll` left in the file by an older build is read past rather than
  // refused: this reader takes the keys it knows and ignores the rest, so the
  // setting going away costs no version bump and no migration, and the key stops
  // being written on the next save.

  let sessionsPerHour: number | null = null;
  if (value.sessionsPerHour !== undefined && value.sessionsPerHour !== null) {
    const cap = value.sessionsPerHour;
    if (!Number.isInteger(cap) || (cap as number) < 1) return problem("sessionsPerHour must be a whole number of sessions.");
    if ((cap as number) > SESSION_CAP_HARD_MAX) {
      return problem(`sessionsPerHour is ${cap}, above the server's ceiling of ${SESSION_CAP_HARD_MAX}; the server would ignore it, so it is refused here instead.`);
    }
    sessionsPerHour = cap as number;
  }

  if (!isRecord(value.agents) || Object.keys(value.agents).length === 0) {
    return problem("agents must name at least one agent this machine runs.");
  }
  const agents = newAgentMap();
  let oldLimits = false;
  for (const [name, entry] of Object.entries(value.agents)) {
    if (name.trim() === "") return problem("An agent's name cannot be empty.");
    const read = readAgent(name, entry);
    if (typeof read === "string") return problem(read);
    agents[name] = read;
    if (isRecord(entry) && entry.bounds !== undefined) oldLimits = true;
  }
  return { kind: "config", config: { version: CONFIG_VERSION, sessionsPerHour, agents }, oldLimits };
}

/**
 * The text the file is written as: only the fields this build knows, in a
 * stable order, so two writes of the same config are byte-identical and a diff
 * of the file reads as a change of intent.
 */
export function serializeConfig(config: Config): string {
  // Built on the same prototype-less map the reader uses, and for the same
  // reason: `agents["__proto__"] = entry` on an ordinary object sets that
  // object's prototype instead of adding a key, so the entry would vanish here
  // rather than at the parse the map was written to survive.
  const agents = newAgentMap() as unknown as Record<string, unknown>;
  for (const [name, entry] of Object.entries(config.agents)) {
    const env: Record<string, string> = {};
    // Written only when there is one: an absent field says "the harness's own
    // account" without a reader having to know that null means that too.
    if (entry.env.harness !== null) env.harness = entry.env.harness;
    env.connectionKey = entry.env.connectionKey;
    agents[name] = {
      id: entry.id,
      harness: entry.harness,
      // Written only when it is false, for the same reason `env.harness` is
      // written only when there is one: absent already means *polls*, so the
      // file of a machine that never wanted an identity-only agent is unchanged
      // by this field existing, and the field appears exactly where somebody
      // decided something.
      ...(entry.pollsWork ? {} : { pollsWork: false }),
      cwd: entry.cwd,
      env,
      // Written only for an agent that has one, and only the fields that are
      // set: absent is none, so the file says a limit exactly where somebody
      // chose one.
      ...(hasLimits(entry.limits) ? { limits: writtenLimits(entry.limits) } : {}),
      // Written only for an agent that has one, each as its id and its url in
      // that order, so absent goes on meaning none.
      ...(connectorNames(entry).length > 0 ? { connectors: writtenConnectors(entry.connectors!) } : {}),
    };
  }
  const out: Record<string, unknown> = { version: config.version };
  if (config.sessionsPerHour !== null) out.sessionsPerHour = config.sessionsPerHour;
  out.agents = agents;
  return `${JSON.stringify(out, null, 2)}\n`;
}

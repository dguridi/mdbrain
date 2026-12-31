// When an agent should be in a brain's roster, and when it should leave.
//
// Pure, and it is the whole of the decision: the socket beside it only carries
// out the joins and leaves this produces. That split is what lets the one
// behaviour most likely to be got wrong be asserted without a network.
//
// **Presence is driven off the runner's `running` flag and never off the
// `start`/`done` event pair.** Between two queued units the flag goes false and
// true again synchronously, with no observable gap, while the events go `done`
// then `start` with a real gap between them. A publisher that joined on `start`
// and left on `done` would make an agent working through a queue leave and
// rejoin the roster between every unit — a flickering dot in production, and
// nothing at all in a test, which is why the rule is written down here rather
// than left to be discovered.
//
// So the input is a *desired set*, recomputed from the flags after anything
// changes, rather than a stream of transitions. The linger below is what absorbs
// the momentary false between two units of one stretch.
//
// **The entry also says which unit the agent is on.** Membership follows the
// stretch, but the work does not: a unit that starts inside the previous one's
// linger keeps the session standing and must still change what the roster says
// the agent is doing. That is the `announce` action, the one change that is
// neither a join nor a leave.

import { botPresencePayload, type BotPresencePayload, type BotPresenceWork } from "@markdown-den/collab-core";

/**
 * How long an agent stays in the roster after its last unit ends.
 *
 * Long enough that a unit arriving behind the one that just finished leaves the
 * session standing, and short enough that a run which is genuinely over stops
 * claiming to be working. It absorbs the gap between two units of one stretch;
 * it is not a grace period for a dead runner, which is the socket's own
 * heartbeat's business.
 */
export const PRESENCE_LINGER_MS = 5_000;

/**
 * The agent's presence payload, with no file, carrying the unit it is on.
 *
 * **Null is deliberate rather than missing.** A harness session's wall-clock is
 * mostly thinking, reading and running tests, which is not a place in a
 * document — and the file tree skips any session whose file is null, so this is
 * exactly what puts the agent in the roster and no dot on the tree. Everything
 * else, the colour included, comes from the builder both publishers share.
 *
 * @param work the unit being run, or null when the runner has none to name
 */
export function presencePayload(
  sessionKey: string,
  userId: string,
  name: string,
  work: BotPresenceWork | null = null,
): BotPresencePayload {
  return botPresencePayload({ sessionKey, userId, name, activeFileId: null, work });
}

/** Whether two units are the same one, as a reader of the roster would draw them. */
export function sameWork(a: BotPresenceWork | null, b: BotPresenceWork | null): boolean {
  if (a === null || b === null) return a === b;
  return a.kind === b.kind && a.fileId === b.fileId && a.startedAt === b.startedAt;
}

/**
 * The key this runner tracks presence under for one agent.
 *
 * Unique per process so two runners running the same agent are two roster
 * memberships rather than one they fight over, and stable across a reconnect so
 * a dropped socket coming back is the same session rather than a second one.
 *
 * @param nonce this process's own nonce, generated once at startup
 */
export function presenceKeyFor(nonce: string, userId: string): string {
  return `runner-${nonce}-${userId}`;
}

/** Where one agent stands: the brain it is present in, and when it may leave. */
export interface PresenceEntry {
  workspace: string;
  /** The moment the linger runs out, or null while the agent is still working. */
  leaveAt: number | null;
  /**
   * The unit last announced for this entry.
   *
   * **Kept through the linger**, so the roster goes on naming the finished unit
   * for up to {@link PRESENCE_LINGER_MS} more, until the next unit's announce or
   * the leave. Clearing it at the unit's end would cost one broadcast per unit and
   * make the row flicker between two back-to-back units.
   */
  work: BotPresenceWork | null;
}

/** What should be true of one agent: the brain it belongs in, and its unit. */
export interface DesiredPresence {
  workspace: string;
  work: BotPresenceWork | null;
}

/** Every agent this runner is publishing for, by its configured name. */
export type PresenceLedger = ReadonlyMap<string, PresenceEntry>;

/** What the socket has to do about a change. */
export type PresenceAction =
  | { kind: "join"; agent: string; workspace: string; work: BotPresenceWork | null }
  | { kind: "leave"; agent: string; workspace: string }
  /** Same brain, different unit: replace the payload and broadcast it once. */
  | { kind: "announce"; agent: string; workspace: string; work: BotPresenceWork | null };

/** A ledger publishing for nobody. */
export const emptyLedger: PresenceLedger = new Map<string, PresenceEntry>();

/**
 * The ledger after comparing it with what should be true now.
 *
 * Called on every change to the running flags **and** on a timer, because a
 * linger expiring is a change nothing else announces. The two cases are one
 * function on purpose: a separate expiry pass would be a second place that
 * decides whether an agent is present.
 *
 * @param ledger where the runner currently stands
 * @param desired the brain and unit of every agent whose `running` flag is set
 * @param now epoch milliseconds, the caller's clock
 * @returns the new ledger and what the socket must do, in the order to do it
 */
export function reconcile(
  ledger: PresenceLedger,
  desired: ReadonlyMap<string, DesiredPresence>,
  now: number,
): { ledger: PresenceLedger; actions: PresenceAction[]; nextDeadline: number | null } {
  const next = new Map<string, PresenceEntry>();
  const actions: PresenceAction[] = [];

  for (const [agent, entry] of ledger) {
    const wanted = desired.get(agent);
    if (wanted !== undefined && wanted.workspace === entry.workspace) {
      // Still working, in the same brain. A linger in flight is cancelled, which
      // is what keeps a stretch of queued units one unbroken session. A unit that
      // is not the one last announced is announced, without a rejoin: this is
      // the unit that starts inside the previous one's linger.
      if (!sameWork(wanted.work, entry.work)) {
        actions.push({ kind: "announce", agent, workspace: entry.workspace, work: wanted.work });
      }
      next.set(agent, { workspace: entry.workspace, leaveAt: null, work: wanted.work });
      continue;
    }
    if (wanted !== undefined) {
      // A different brain. Left at once rather than lingering: the linger exists
      // to bridge a gap in one roster, and sitting in the old brain's roster
      // while working in another would be a claim about the wrong place.
      actions.push({ kind: "leave", agent, workspace: entry.workspace });
      actions.push({ kind: "join", agent, workspace: wanted.workspace, work: wanted.work });
      next.set(agent, { workspace: wanted.workspace, leaveAt: null, work: wanted.work });
      continue;
    }
    if (entry.leaveAt === null) {
      next.set(agent, { ...entry, leaveAt: now + PRESENCE_LINGER_MS });
      continue;
    }
    if (now < entry.leaveAt) {
      next.set(agent, entry);
      continue;
    }
    actions.push({ kind: "leave", agent, workspace: entry.workspace });
  }

  for (const [agent, { workspace, work }] of desired) {
    if (next.has(agent)) continue;
    actions.push({ kind: "join", agent, workspace, work });
    next.set(agent, { workspace, leaveAt: null, work });
  }

  // When the next linger runs out, so the caller can set one timer rather than
  // poll. Null means nothing is waiting to leave.
  let nextDeadline: number | null = null;
  for (const entry of next.values()) {
    if (entry.leaveAt === null) continue;
    nextDeadline = nextDeadline === null ? entry.leaveAt : Math.min(nextDeadline, entry.leaveAt);
  }

  return { ledger: next, actions, nextDeadline };
}

/** What the runner knows about one agent, reduced to what presence reads. */
export interface RunningAgent {
  /** The flag `run.ts` already keeps to hold one session per agent at a time. */
  running: boolean;
  /** The brain of the unit being run, which is where presence belongs. */
  workspace: string | null;
  /** The unit being run, as the roster names it, or null when there is none. */
  work?: BotPresenceWork | null;
}

/**
 * Who should be in a roster right now, read off the running flags.
 *
 * **This is the whole of the `start`/`done` rule, as a function.** It is handed
 * the flags rather than told about a transition, so a queue's momentary false
 * between two units cannot be seen as an agent finishing — nothing here is
 * called *because* something happened, it is called *after* something happened
 * and asks what is true now.
 */
export function desiredPresence(work: ReadonlyMap<string, RunningAgent>): Map<string, DesiredPresence> {
  const desired = new Map<string, DesiredPresence>();
  for (const [agent, state] of work) {
    if (!state.running || state.workspace === null) continue;
    desired.set(agent, { workspace: state.workspace, work: state.work ?? null });
  }
  return desired;
}

/**
 * The roster's name for a unit: its kind, the file its event names, and when
 * it started.
 *
 * The file is the id and never the path, because the path of a file in an
 * agent's private folder is not every member's to read; each browser resolves
 * the id against its own tree.
 *
 * @param startedAt the stamp of the unit's `start` event, the moment the
 *   runner's own row counts from, so the two screens give one duration
 */
export function unitWork(kind: string, file: { id: string } | null, startedAt: Date): BotPresenceWork {
  return { kind, fileId: file?.id ?? null, startedAt: startedAt.toISOString() };
}

/** The topics the ledger is currently in, which is what a reconnect must rejoin. */
export function joinedWorkspaces(ledger: PresenceLedger): Map<string, string> {
  return new Map([...ledger].map(([agent, entry]) => [agent, entry.workspace]));
}

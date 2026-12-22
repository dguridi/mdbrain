// Spawning one harness session, and the two signals that end one that overstays.
//
// The impure edge, deliberately thin: everything about *what* to spawn is
// decided in `harness.ts` and everything about what the result means is decided
// in `outcome.ts`, so what is left here is a process, a timer and two kills.
//
// **It always resolves.** A failure to spawn is an outcome rather than an
// exception, because the caller keeps a set of agents with a session running and
// a throw would leave an agent in it forever — which looks exactly like an agent
// that is busy, and is the one state from which it is never asked for work again.
//
// **The child is its own process group on POSIX**, so the tools a session starts
// die with it. A harness that spawns a language server and is killed without its
// group leaves the language server holding the terminal. **On Windows it is on a
// hidden console of its own**, so nothing it starts can write on the live view —
// and that console outlives the runner, so the caller turns the runner's own
// window closing into a stop through the registry below, or a command the
// session's shell was running is left behind where nobody can see it.
//
// **There are three spawns here and not one spawn with a mode on it.** An
// unattended session captures its streams, is detached, and is bounded by a wall
// clock; an attended one inherits all three streams, must not be detached, and
// has no outer bound at all; and a session started only to learn which of its
// servers connected is read line by line and stopped on the line that says,
// before it has asked the model anything. They differ in every field that
// matters, so a single function taking a mode would read as one behaviour with a
// switch in it rather than as three things that happen to share a spawn call.
// What they do share is the rule in the paragraph above: all three always
// resolve.

import { spawn } from "node:child_process";
import type { ServerStates, Spawnable } from "./harness.ts";

/** How long to wait, after asking a session to stop, before killing it. */
export const GRACE_MS = 30_000;

/** What a finished session left behind, whatever ended it. */
export interface SessionEnding {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  /**
   * Who ended this session early, or null when nobody did: `runner` when the
   * runner was stopping, `person` when somebody killed this one session.
   */
  stoppedBy: "runner" | "person" | null;
  /**
   * Whether it ran on Windows, where an early ending is `taskkill /F` at once and
   * no polite signal is ever sent. Carried so the sentence about the ending never
   * blames a harness for ignoring a signal it was not given.
   */
  windows: boolean;
  /** Which signal ended the session; null when neither the wall clock nor a stop fired. */
  signal: "term" | "kill" | null;
  /** Set when the process never started at all. */
  spawnProblem: string | null;
}

/**
 * Why a session is being ended early: the runner is stopping (`stop`), or a
 * person picked this one session and killed it (`kill`). The two end the
 * process identically; only what the ending is called differs.
 */
export type StopReason = "stop" | "kill";

/** Ends one session early, for the reason given. A second call is a no-op. */
export type Stopper = (reason: StopReason) => void;

/**
 * Registers something to call when the runner is asked to stop, or when a
 * person kills this session, and answers how to unregister it.
 *
 * One call per session, so the caller can keep each stopper under the name of
 * the session it ends — which is what lets one session be ended while every
 * other keeps running.
 *
 * A session **must** be reachable this way, and it is not merely tidiness on
 * POSIX: the child is spawned `detached`, in its own process group, precisely so
 * that killing it reaches the tools it started — and the cost of that is that
 * the terminal's own Ctrl-C never reaches it. On Windows the hidden console it
 * is given costs the same thing for a different reason. Without this the runner would exit
 * while its harness sessions carried on with no terminal and nobody watching.
 */
export type StopRegistry = (stopper: Stopper) => () => void;

/** What one session needs from the outside world. */
export interface SessionRequest {
  spawnable: Spawnable;
  cwd: string;
  /**
   * The runner's outer bound, or **null for none**: no timer is armed, and the
   * session ends when the harness ends it, a person kills it, or the runner stops.
   */
  wallClockMs: number | null;
  graceMs?: number;
  /** How this session learns the runner is stopping, or that a person killed it. */
  onStop?: StopRegistry;
  /**
   * Called once the harness has actually started, with its pid.
   *
   * **The child's `spawn` event and not the return of `spawn()`**: a command
   * that is not on PATH still returns a child, and only says so afterwards with
   * `error`. The caller writes its in-flight record here, and a record written
   * for a session that never ran would offer a transcript that does not exist.
   */
  onSpawned?: (pid: number | undefined) => void;
  /**
   * Called with each whole line of the session's stdout as it arrives, the
   * newline removed, and with a last line that has none when the session
   * closes. stdout is still kept, at both ends, for the outcome; this is a second reader
   * of the same bytes, not a replacement for the first.
   *
   * **A throw here is swallowed.** What a line says is for the live view, and a
   * reader that broke on a line it did not expect must not end, or hang, the
   * session it was only watching.
   */
  onLine?: (line: string) => void;
}

/**
 * Splits a byte stream into lines, decoding each only once it is whole.
 *
 * **Framed on the bytes and never on decoded chunks**, for the reason stdout is
 * kept as bytes below: a chunk boundary can fall inside a UTF-8 sequence, and a
 * chunk decoded on its own turns that one character into two replacement
 * characters while `JSON.parse` still succeeds on the result. A newline byte
 * never occurs inside a multi-byte sequence, so a line cut at one is always
 * whole.
 *
 * @param emit called with each line, without its newline or a trailing `\r`
 * @returns `push` for each chunk, and `flush` for a last line with no newline
 */
export function lineFramer(emit: (line: string) => void): { push(chunk: Buffer): void; flush(): void } {
  let pending: Buffer = Buffer.alloc(0);
  const send = (bytes: Buffer) => {
    const line = bytes.toString("utf8").replace(/\r$/, "");
    if (line !== "") emit(line);
  };
  return {
    push(chunk) {
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      let start = 0;
      let end = pending.indexOf(0x0a, start);
      while (end !== -1) {
        send(pending.subarray(start, end));
        start = end + 1;
        end = pending.indexOf(0x0a, start);
      }
      pending = start === 0 ? pending : pending.subarray(start);
    },
    flush() {
      if (pending.length > 0) send(pending);
      pending = Buffer.alloc(0);
    },
  };
}

/** How much of the start of a session's stdout is kept: room for the init line, which is about 7 KB, and any hook lines before it. */
export const STDOUT_HEAD_BYTES = 256 * 1024;

/** How much of the end of a session's stdout is kept: room for the result object, whose `result` is the agent's whole closing report. */
export const STDOUT_TAIL_BYTES = 4 * 1024 * 1024;

/**
 * A session's stdout, kept at both ends and dropped in the middle once it is
 * longer than the two together.
 *
 * **Bounded because a stream is not one object.** Every message and every tool
 * result passes through stdout, so a long session that reads large files would
 * otherwise be held whole for its life, per running agent, and past the
 * runtime's longest string the decode at the end throws in a handler where
 * nothing catches it. The outcome reads only the two ends: the init line at the
 * start and the result object at the end.
 *
 * **Cut on newlines**, so what is kept is whole lines: a cut inside a line
 * would leave half a JSON object, and inside a character a replacement mark.
 *
 * @returns `push` for each chunk, `text` for what was kept, decoded once, and
 *   `held` for how many bytes are held now, which is what the bound is for
 */
export function keptOutput(
  headLimit = STDOUT_HEAD_BYTES,
  tailLimit = STDOUT_TAIL_BYTES,
): { push(chunk: Buffer): void; text(): string; held(): number } {
  const head: Buffer[] = [];
  let headBytes = 0;
  let headFull = false;
  let tail: Buffer[] = [];
  let tailBytes = 0;
  let dropped = false;
  return {
    push(chunk) {
      if (!headFull) {
        const room = headLimit - headBytes;
        if (chunk.length <= room) {
          head.push(chunk);
          headBytes += chunk.length;
          return;
        }
        head.push(chunk.subarray(0, room));
        headBytes += room;
        headFull = true;
        chunk = chunk.subarray(room);
      }
      tail.push(chunk);
      tailBytes += chunk.length;
      while (tailBytes - tail[0].length >= tailLimit) {
        tailBytes -= tail[0].length;
        tail = tail.slice(1);
        dropped = true;
      }
    },
    held() {
      return headBytes + tailBytes;
    },
    text() {
      const start = Buffer.concat(head);
      const end = Buffer.concat(tail);
      if (!dropped && end.length <= tailLimit) return Buffer.concat([start, end]).toString("utf8");
      // Something between the two was let go: keep each end's whole lines only.
      const headCut = start.lastIndexOf(0x0a);
      const tailFrom = end.length - tailLimit;
      const tailCut = end.indexOf(0x0a, Math.max(0, tailFrom));
      const kept = [
        headCut === -1 ? Buffer.alloc(0) : start.subarray(0, headCut + 1),
        tailCut === -1 ? Buffer.alloc(0) : end.subarray(tailCut + 1),
      ];
      return Buffer.concat(kept).toString("utf8");
    },
  };
}

/** The pieces a test stands in for, so none of this needs a real harness. */
export interface ExecuteDeps {
  spawn: typeof spawn;
  /** Whether this platform has signals worth sending, which decides the grace. */
  isWindows: boolean;
}

const defaultDeps: ExecuteDeps = { spawn, isWindows: process.platform === "win32" };

/**
 * Stop a running child, hardest-first on Windows and politely elsewhere.
 *
 * On POSIX the negative pid addresses the whole process group, which is what the
 * `detached` spawn above created. On Windows there is no group and no SIGTERM to
 * send, so `taskkill /T /F` is the only thing that reaches a tree; the grace
 * period is skipped there because there is nothing to be polite with, and the
 * outcome records which of the two happened.
 */
function stopChild(child: ReturnType<typeof spawn>, hard: boolean, isWindows: boolean): void {
  if (child.pid === undefined) return;
  if (isWindows) {
    // A fourth thing this program shells out to, and only on the path where
    // nothing else works: Node's `kill` reaches the child and not the tree.
    // Hidden like the session, so it neither joins a console that may be in
    // the middle of closing nor opens one where the runner has none.
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => {});
    return;
  }
  try {
    process.kill(-child.pid, hard ? "SIGKILL" : "SIGTERM");
  } catch {
    // The group is already gone, which is the outcome the kill was asking for.
    try {
      child.kill(hard ? "SIGKILL" : "SIGTERM");
    } catch {
      // Nothing left to signal.
    }
  }
}

/** How long a server check waits for its answer before giving up on the session. */
export const SERVER_CHECK_MS = 60_000;

/** What a server check is asked to do. */
export interface ServerCheckRequest {
  spawnable: Spawnable;
  cwd: string;
  /** Reads one line of the session's output for the servers it started with. */
  read: (line: string) => ServerStates | null;
  /** How long to wait for the line that says. Defaults to {@link SERVER_CHECK_MS}. */
  timeoutMs?: number;
  /**
   * Ends the check early, as unanswered. For a caller that is leaving: a
   * command must not go on waiting for an answer nobody will read, or exit
   * around a child it started.
   */
  signal?: AbortSignal;
}

/**
 * What a server check learned: how each server stands, or that the session
 * ended, or ran out its time, without saying.
 */
export type ServerCheck = { kind: "states"; states: ServerStates } | { kind: "unanswered"; reason: string };

/**
 * Start a session, read which of its servers connected, and stop it.
 *
 * **The child is stopped on the line that answers**, which the harness writes
 * before its first request to the model, so a check costs a process and no
 * tokens. It is stopped hard on every platform: there is no turn to leave
 * resumable, and nothing it wrote that anybody will read.
 *
 * **Four ways it can fail to answer, and each is an answer of its own** — the
 * command would not spawn, the session ended first, the time ran out, or the
 * caller stopped waiting. The caller decides what silence means; this only
 * says which silence it was.
 *
 * **Not detached, unlike an unattended session.** A check runs while the
 * command that started it is still starting, before any handler for an
 * interrupt exists. On POSIX, left in the terminal's own process group, Ctrl-C
 * reaches the child as it reaches the parent. On Windows the hidden console
 * may keep the interrupt from it; a check left behind that way has one short
 * question to ask and ends by itself, which is the most an orphan costs.
 *
 * @returns what was learned — never a rejection
 */
export function checkServers(request: ServerCheckRequest, given: Partial<ExecuteDeps> = {}): Promise<ServerCheck> {
  const deps: ExecuteDeps = { ...defaultDeps, ...given };
  const { spawnable, cwd } = request;
  return new Promise<ServerCheck>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = deps.spawn(spawnable.command, spawnable.args, {
        cwd,
        env: spawnable.env,
        // A hidden console on Windows, as an unattended session has, so nothing
        // it prints lands on the screen.
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (cause) {
      resolve({ kind: "unanswered", reason: `the harness could not be started: ${(cause as Error).message}` });
      return;
    }

    let settled = false;
    let pending = "";
    /**
     * @param running whether the child may still be alive. A child that has
     *   closed, or never started, is not signalled: its pid is the system's to
     *   hand to another process, and a stop sent to it could land there.
     */
    const settle = (check: ServerCheck, running = true) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
      if (running) stopChild(child, true, deps.isWindows);
      resolve(check);
    };
    const onAbort = () => settle({ kind: "unanswered", reason: "the check was stopped before the harness answered" });
    const timer = setTimeout(
      () => settle({ kind: "unanswered", reason: "the harness did not say which servers connected in time" }),
      request.timeoutMs ?? SERVER_CHECK_MS,
    );
    timer.unref?.();
    if (request.signal?.aborted) onAbort();
    else request.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      pending += chunk.toString("utf8");
      let end = pending.indexOf("\n");
      while (end !== -1) {
        const states = request.read(pending.slice(0, end));
        if (states !== null) return settle({ kind: "states", states });
        pending = pending.slice(end + 1);
        end = pending.indexOf("\n");
      }
    });
    // Drained and dropped: a pipe nobody reads fills, and a child blocked on a
    // full pipe never writes the line this is waiting for.
    child.stderr?.on("data", () => {});
    child.on("error", (cause: Error) => settle({ kind: "unanswered", reason: `the harness could not be started: ${cause.message}` }, false));
    child.on("close", () => {
      // A last line with no newline after it is still a line.
      const states = pending === "" ? null : request.read(pending);
      settle(states !== null ? { kind: "states", states } : { kind: "unanswered", reason: "the harness ended without saying which servers connected" }, false);
    });
  });
}

/**
 * Run one harness session to its end.
 *
 * stdout is kept at both ends (`keptOutput`) because the outcome is read off
 * them — the server states on its first lines and the result object on its last
 * — and is also handed line by line to `onLine` as it arrives; stderr is
 * captured because it is the only thing a harness that died without printing a
 * result has to say.
 *
 * @param given whichever edges the caller holds an answer for; the rest are
 *   the process's own. The runner hands in the platform it wired its signals
 *   for, so a session is spawned and stopped on the same answer.
 * @returns what the session left behind — never a rejection
 */
export function runSession(request: SessionRequest, given: Partial<ExecuteDeps> = {}): Promise<SessionEnding> {
  const deps: ExecuteDeps = { ...defaultDeps, ...given };
  const { spawnable, cwd, wallClockMs } = request;
  const graceMs = request.graceMs ?? GRACE_MS;

  return new Promise<SessionEnding>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = deps.spawn(spawnable.command, spawnable.args, {
        cwd,
        env: spawnable.env,
        // Its own process group where there is one, so the kill below reaches
        // whatever the session started as well as the session.
        detached: !deps.isWindows,
        // A console of its own on Windows, hidden, which is what the POSIX
        // process group already gives by leaving no controlling terminal. A
        // child otherwise shares the runner's console, and so does everything
        // the session starts: a tool that writes to the console directly rather
        // than to the pipes lands a line under the live view, and Ink, redrawing
        // from where it thinks the frame starts, leaves the frame's first line
        // behind for every such line. The pipes are unaffected.
        //
        // **It only holds while no stdio slot is inherited**: libuv gives the
        // child its own console only then, and otherwise merely hides a window
        // there is none of — so inheriting stderr here would quietly undo this.
        // Leaving the runner's console does not let the session itself outlive
        // the runner: libuv ties every child it did not detach to the parent's
        // life, and a node grandchild is inside that same job. **A command the
        // session's shell is running is not**: a shell is not libuv, its
        // children break away from the job, and this hidden console is not
        // closed by the runner going, so such a command sits on it afterwards
        // unless something walks the tree first. That is why the runner treats
        // its own window closing as a stop and walks the tree through the
        // registry below while the shell is still there to be walked.
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (cause) {
      resolve({
        stdout: "",
        stderr: "",
        exitCode: null,
        timedOut: false,
        stoppedBy: null,
        windows: deps.isWindows,
        signal: null,
        spawnProblem: (cause as Error).message,
      });
      return;
    }

    // **Chunks are kept as bytes and decoded once at the end.** A UTF-8
    // sequence can straddle a chunk boundary, and decoding each chunk on its own
    // turns one character into two replacement characters — in the harness's own
    // `result` text, which routinely carries em dashes and quotes. `JSON.parse`
    // still succeeds on the mangled string, so the corruption would be silent
    // rather than loud.
    const stdout = keptOutput();
    const stderrChunks: Buffer[] = [];
    let timedOut = false;
    let stoppedBy: SessionEnding["stoppedBy"] = null;
    let signal: "term" | "kill" | null = null;
    let settled = false;
    let hardKill: ReturnType<typeof setTimeout> | null = null;

    const onLine = request.onLine;
    const lines =
      onLine === undefined
        ? null
        : lineFramer((line) => {
            try {
              onLine(line);
            } catch {
              // Only a reader; see `SessionRequest.onLine`.
            }
          });

    child.on("spawn", () => request.onSpawned?.(child.pid));
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout.push(chunk);
      lines?.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    /**
     * Ask the session to end, then insist.
     *
     * The same two signals whether the wall clock fired, the runner is
     * stopping, or a person killed this session: SIGTERM leaves the turn unfinished and resumable, and SIGKILL
     * after the grace is for a harness that ignores it, which is exactly the
     * case both paths exist for. On Windows there is no polite signal, so the
     * grace is skipped and the outcome records that it was.
     */
    const end = (record = true) => {
      if (record) signal = deps.isWindows ? "kill" : "term";
      stopChild(child, deps.isWindows, deps.isWindows);
      if (deps.isWindows) return;
      hardKill = setTimeout(() => {
        if (record) signal = "kill";
        stopChild(child, true, false);
      }, graceMs);
      hardKill.unref?.();
    };

    // **The first early ending wins, whichever it is.** A session already being
    // ended is not relabelled by a second reason arriving during its grace, and
    // is not signalled a second time: a kill landing after the wall clock fired
    // is still a time-out, and a wall clock running out during a kill's grace is
    // still a kill. A stop that landed after the harness exited counts too: its
    // group is already being ended, and a second `end` would replace the SIGKILL
    // timer that `close` must clear, leaving the first one to fire at a group id
    // that may by then belong to something else.
    let lateStopSent = false;
    const wallClock =
      wallClockMs === null
        ? null
        : setTimeout(() => {
            if (stoppedBy !== null || lateStopSent) return;
            timedOut = true;
            end();
          }, wallClockMs);
    wallClock?.unref?.();

    // **A harness that has exited finished on its own, but its group may not
    // have.** Something it started can still hold its pipes, and with them the
    // process group, open, and left alone that runs to the wall clock. So a stop
    // arriving between exit and close still signals the group, once, and the
    // outcome says what happened: the session ended on its own, so neither the
    // reason nor the signal is recorded.
    //
    // **Not on Windows.** There is no group there: `taskkill /T` walks the tree
    // down from the harness's pid, and once the harness has exited that pid
    // names nothing, so the walk reaches no straggler. The pid is also free to
    // be handed to an unrelated process by then, whose whole tree `/F` would end.
    let exited = false;
    child.on("exit", () => {
      exited = true;
    });
    const unregister = request.onStop?.((reason) => {
      if (settled || stoppedBy !== null || timedOut) return;
      if (exited) {
        if (lateStopSent || deps.isWindows) return;
        lateStopSent = true;
        end(false);
        return;
      }
      stoppedBy = reason === "kill" ? "person" : "runner";
      end();
    });

    const settle = (exitCode: number | null, spawnProblem: string | null) => {
      if (settled) return;
      settled = true;
      if (wallClock !== null) clearTimeout(wallClock);
      // **Cleared, and this is not tidiness.** A child that answered SIGTERM
      // within the grace has exited and been reaped by the time this runs; an
      // orphaned timer firing afterwards sends SIGKILL to a process *group id*
      // that the operating system is free to have handed to something else —
      // plausibly a harness session this same runner started seconds ago, which
      // would die with nothing anywhere to say why.
      if (hardKill !== null) clearTimeout(hardKill);
      unregister?.();
      lines?.flush();
      resolve({
        stdout: stdout.text(),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        exitCode,
        timedOut,
        stoppedBy,
        windows: deps.isWindows,
        signal,
        spawnProblem,
      });
    };

    // `error` is the command not being there and the `cwd` being gone. It is an
    // outcome and never a throw, for the reason in this file's header.
    child.on("error", (cause: Error) => settle(null, cause.message));
    child.on("close", (code) => settle(code, null));
  });
}

/** What one attended session needs: something to spawn, and where. */
export interface AttachedRequest {
  spawnable: Spawnable;
  cwd: string;
  /**
   * Called once the harness has started, with its pid — on the `spawn` event,
   * for the reason {@link SessionRequest.onSpawned} gives. A resume records it,
   * because an attended harness can outlive the `mdbrain` that started it when
   * that process is killed outright.
   */
  onSpawned?: (pid: number | undefined) => void;
}

/**
 * What an attended session needs beyond an unattended one: a way to give the
 * terminal's input back before the child is handed it.
 *
 * It is a dependency rather than a call because the **order** is the whole of
 * it, and an order nothing can observe is an order nothing can hold.
 */
export interface AttachedDeps extends ExecuteDeps {
  releaseInput: () => void;
}

/**
 * Give the terminal's input back to whoever reads it next.
 *
 * A screen drawn before an attended session puts the terminal in raw mode to
 * read keys, and unmounting turns raw mode off again — but it does not stop
 * this process *reading*. A parent still reading the console while a child
 * reads the same console is **two readers for one keyboard**: each keystroke
 * goes to whichever asks for it first, so the child's first prompt looks dead
 * and the terminal looks hung. `pause()` is what stops the read, down to the
 * handle; the raw-mode reset is for a screen that left it on and costs nothing
 * when it did not.
 *
 * Each step is guarded on its own: neither is worth failing a session over, and
 * a stdin that is not a terminal has no raw mode to reset.
 */
export function releaseTerminalInput(stdin: NodeJS.ReadStream = process.stdin): void {
  try {
    if (stdin.isTTY && typeof stdin.setRawMode === "function") stdin.setRawMode(false);
  } catch {
    // A stdin that refuses the mode change is one that was never in it.
  }
  try {
    stdin.pause();
  } catch {
    // Likewise: a stream that cannot be paused is not one that is reading.
  }
}

const defaultAttachedDeps: AttachedDeps = { ...defaultDeps, releaseInput: () => releaseTerminalInput() };

/** How an attended session ended: the child's own code, or why it never started. */
export interface AttachedEnding {
  /** Null when a signal ended the child, which is what `signal` then names. */
  exitCode: number | null;
  /**
   * The signal that ended the child, or null when it exited on its own.
   *
   * Kept rather than collapsed into the code, because *exited 0* and *was killed*
   * are different answers and only one of them means the session finished. A
   * caller that read a null code as success would report a harness that was
   * killed as a clean run.
   */
  signal: NodeJS.Signals | null;
  /** Set when the process never started at all. */
  spawnProblem: string | null;
}

/**
 * Hand the terminal to one harness session and wait for the person to finish.
 *
 * Three things `runSession` does are removed rather than configured away, and
 * each is a separate reason the two cannot be one function:
 *
 * - **All three streams are inherited.** A harness whose stdout is a pipe has no
 *   terminal to draw on, and one whose stdin is `ignore` has nothing to read.
 * - **The child is not detached.** That is the one that would fail strangely
 *   rather than obviously: a detached child is not the foreground process group,
 *   so its first read from the terminal raises `SIGTTIN` and stops it. It also
 *   means the terminal's own Ctrl-C reaches the child, which is what this
 *   command wants and what `runSession` deliberately gives up.
 * - **There is no wall clock and no stop registry.** An attended session has no
 *   outer bound because the person ends it, and installing a `SIGINT` handler
 *   here would race the harness for a key the harness owns — Claude Code already
 *   has an opinion about what its own interrupt means, and it is *stop the turn*
 *   rather than *end the session*.
 *
 * @returns the child's exit code, or the sentence saying it never started —
 * never a rejection, for the reason this file's header gives
 */
export function runAttached(request: AttachedRequest, deps: AttachedDeps = defaultAttachedDeps): Promise<AttachedEnding> {
  const { spawnable, cwd } = request;

  // **Before the spawn rather than after it.** The child inherits these very
  // streams, so anything this process is still doing with them competes with it
  // from its first keystroke rather than from some later one.
  deps.releaseInput();

  return new Promise<AttachedEnding>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = deps.spawn(spawnable.command, spawnable.args, {
        cwd,
        env: spawnable.env,
        detached: false,
        stdio: "inherit",
      });
    } catch (cause) {
      resolve({ exitCode: null, signal: null, spawnProblem: (cause as Error).message });
      return;
    }

    child.on("spawn", () => request.onSpawned?.(child.pid));
    let settled = false;
    const settle = (exitCode: number | null, signal: NodeJS.Signals | null, spawnProblem: string | null) => {
      if (settled) return;
      settled = true;
      resolve({ exitCode, signal, spawnProblem });
    };

    child.on("error", (cause: Error) => settle(null, null, cause.message));
    child.on("close", (code, signal) => settle(code, signal, null));
  });
}

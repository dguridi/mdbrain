import { spawn } from "node:child_process";
import { render } from "ink-testing-library";
import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { STDOUT_HEAD_BYTES, STDOUT_TAIL_BYTES, keptOutput, lineFramer, runSession } from "../src/run/execute.ts";
import { ACTIVITY_LABEL_LIMIT, activityLabel, claudeActivity, claudeHarness } from "../src/run/harness.ts";
import { readOutcome, resultObject, serversFailed, type SessionEnd } from "../src/run/outcome.ts";
import { plainLine, type RunEvent } from "../src/run/present.ts";
import { activityText, livePresenter, liveView } from "../src/run/screen.ts";
import { applyEvent, emptyView, type ViewState } from "../src/run/view.ts";

// The live presenter mounts its screen on the real terminal. Only that mount is
// replaced, so the element it would have drawn can be driven here instead;
// everything else from Ink is the real thing.
const mounted = vi.hoisted(() => ({ element: null as unknown }));
vi.mock("ink", async (importOriginal) => {
  const real = await importOriginal<typeof import("ink")>();
  const keep = (element: unknown) => {
    mounted.element = element;
  };
  return {
    ...real,
    render: (element: unknown) => {
      keep(element);
      return { rerender: keep, unmount: () => {}, waitUntilExit: async () => {}, clear: () => {}, cleanup: () => {} };
    },
  };
});

const ending = (over: Partial<SessionEnd> = {}): SessionEnd => ({
  stdout: "",
  stderr: "",
  exitCode: 0,
  timedOut: false,
  stoppedBy: null,
  windows: false,
  signal: null,
  credentialVariable: "ANTHROPIC_API_KEY",
  ...over,
});

const line = (value: unknown) => JSON.stringify(value);

const init = (servers: Array<{ name: string; status: string }>) => line({ type: "system", subtype: "init", mcp_servers: servers, tools: [] });

const toolUse = (...calls: Array<{ name: string; input: unknown }>) =>
  line({ type: "assistant", message: { content: [{ type: "thinking", thinking: "…" }, ...calls.map((c) => ({ type: "tool_use", id: "t", ...c }))] } });

const result = (over: Record<string, unknown> = {}) =>
  line({ type: "result", subtype: "success", is_error: false, terminal_reason: "completed", result: "Done.", session_id: "s-1", total_cost_usd: 0.21, num_turns: 5, ...over });

/** A whole stream, as the harness writes it: init, a tool call and its result, then the result object. */
const stream = (servers = [{ name: "markdownbrain", status: "connected" }], last = result()) =>
  [
    init(servers),
    toolUse({ name: "Bash", input: { command: "npm test" } }),
    line({ type: "user", message: { content: [{ type: "tool_result", content: "ok" }] } }),
    last,
  ].join("\n") + "\n";

describe("the result object, under a stream", () => {
  it("487-S1: a stream cut off part-way through its last line is a failure, not a success", () => {
    const whole = stream();
    const cut = whole.slice(0, whole.lastIndexOf('"result"') + 4);
    expect(resultObject(cut)).toBeNull();
    const outcome = readOutcome(ending({ stdout: cut, exitCode: 1 }));
    expect(outcome.kind).toBe("failed");
    expect(outcome.message).toBe("The harness exited with code 1 and said nothing.");
  });

  it("487-S2: only an object that says it is the result is read as one, under either format", () => {
    expect(resultObject(result())).toMatchObject({ type: "result", result: "Done." });
    expect(resultObject(stream())).toMatchObject({ type: "result", result: "Done." });
    // An object with no type is not a result, so a clean exit printing one is unreadable.
    expect(resultObject(line({ is_error: false, result: "Done." }))).toBeNull();
    expect(readOutcome(ending({ stdout: line({ is_error: false, result: "Done." }) })).kind).toBe("unreadable");
    // A stream read whole still finds its result, its cost and its turns.
    expect(readOutcome(ending({ stdout: stream() }))).toMatchObject({ kind: "done", message: "Done.", costUsd: 0.21, turns: 5 });
  });
});

describe("the invocation", () => {
  it("487-S3: an unattended session streams, with the flag the harness requires beside it, and no token deltas", () => {
    const built = claudeHarness.build({
      session: { kind: "new", id: "3f2a0000-0000-4000-8000-000000000000" },
      agent: "dev-bot-mdden",
      mcpConfigPath: "/cfg/mcp/dev-bot-mdden.json",
      cwd: "/work",
      prompt: "Triage what landed.",
      limits: {},
      harnessCredential: null,
      connectionKeyVariable: "MDBRAIN_KEY_DEV_BOT_MDDEN",
      connectionKey: "smd_agent_deadbeef_secret",
      parentEnv: {},
      connectors: [],
    });
    const at = built.args.indexOf("--output-format");
    expect(built.args.slice(at, at + 3)).toEqual(["--output-format", "stream-json", "--verbose"]);
    expect(built.args).not.toContain("--include-partial-messages");
    expect(built.args).not.toContain("json");
  });
});

describe("a server that never connected", () => {
  it("487-S4: a workspace server that failed is a failure, read as the key, though every field of the result says success", () => {
    const outcome = readOutcome(ending({ stdout: stream([{ name: "markdownbrain", status: "failed" }], result({ result: "I could not find any tools." })) }));
    expect(outcome.kind).toBe("failed");
    expect(outcome.workspaceToolsRefused).toBe(true);
    expect(outcome.message).toBe(
      "The session never connected to the workspace server, so it could not read its instruction's subject or report what it did. It said: I could not find any tools.",
    );
    // The result's own figures are still carried.
    expect(outcome.costUsd).toBe(0.21);
  });

  it("487-S5: a server listed as pending is not a failure", () => {
    expect(serversFailed(stream([{ name: "markdownbrain", status: "pending" }]))).toEqual([]);
    expect(readOutcome(ending({ stdout: stream([{ name: "markdownbrain", status: "pending" }]) })).kind).toBe("done");
  });

  it("487-S6: a connector that failed is a failure that names it, and is not read as the key", () => {
    const outcome = readOutcome(
      ending({
        stdout: stream([
          { name: "markdownbrain", status: "connected" },
          { name: "linear", status: "failed" },
        ]),
      }),
    );
    expect(outcome.kind).toBe("failed");
    expect(outcome.workspaceToolsRefused).toBe(false);
    expect(outcome.message).toBe("The session never connected to its connector linear, and ran without it. It said: Done.");
  });

  it("487-S19: a server that refused its credential is listed as needing auth, and counts as never connected", () => {
    expect(serversFailed(stream([{ name: "markdownbrain", status: "needs-auth" }]))).toEqual(["markdownbrain"]);
    const outcome = readOutcome(ending({ stdout: stream([{ name: "markdownbrain", status: "needs-auth" }]) }));
    expect(outcome.kind).toBe("failed");
    expect(outcome.workspaceToolsRefused).toBe(true);
  });

  it("487-S20: a session that failed on its own keeps its own diagnosis after the server's sentence", () => {
    const unauthorized = readOutcome(
      ending({
        exitCode: 1,
        stdout: stream([{ name: "linear", status: "failed" }], result({ is_error: true, api_error_status: 401, result: "Failed to authenticate." })),
      }),
    );
    expect(unauthorized.kind).toBe("failed");
    expect(unauthorized.message.startsWith("The session never connected to its connector linear, and ran without it. Failed to authenticate.")).toBe(true);
    expect(unauthorized.message).toContain("ANTHROPIC_API_KEY");

    const crashed = readOutcome(ending({ exitCode: 1, stdout: init([{ name: "linear", status: "failed" }]) + "\n", stderr: "TypeError: boom\n" }));
    expect(crashed.message).toBe("The session never connected to its connector linear, and ran without it. TypeError: boom");

    // A refused workspace tool is still read as the key when only a connector failed.
    const refused = readOutcome(
      ending({
        stdout: stream([{ name: "linear", status: "failed" }], result({ permission_denials: [{ tool_name: "mcp__markdownbrain__read_file" }] })),
      }),
    );
    expect(refused.kind).toBe("failed");
    expect(refused.workspaceToolsRefused).toBe(true);
  });

  it("487-S7: an ending the runner caused is still that ending, whatever the init line said", () => {
    const failedInit = stream([{ name: "markdownbrain", status: "failed" }]);
    expect(readOutcome(ending({ stdout: failedInit, timedOut: true, signal: "term" })).kind).toBe("timed-out");
    expect(readOutcome(ending({ stdout: failedInit, stoppedBy: "person", signal: "term" })).kind).toBe("killed");
    // A stop the runner asked for, which under `--once` would otherwise make the run exit 1.
    expect(readOutcome(ending({ stdout: failedInit, stoppedBy: "runner", signal: "term" })).kind).toBe("stopped");
  });

  it("487-S4/S6: the sentence names what did not connect, and stands alone when the session said nothing", () => {
    const said = (servers: Array<{ name: string; status: string }>, over: Record<string, unknown> = {}) =>
      readOutcome(ending({ stdout: stream(servers, result(over)) })).message;
    expect(said([{ name: "markdownbrain", status: "failed" }], { result: "" })).toBe(
      "The session never connected to the workspace server, so it could not read its instruction's subject or report what it did.",
    );
    expect(
      said([
        { name: "markdownbrain", status: "failed" },
        { name: "linear", status: "failed" },
      ]),
    ).toBe(
      "The session never connected to the workspace server or to its connector linear, so it could not read its instruction's subject or report what it did. It said: Done.",
    );
    expect(
      said([
        { name: "markdownbrain", status: "connected" },
        { name: "linear", status: "failed" },
        { name: "github", status: "needs-auth" },
      ]),
    ).toMatch(/^The session never connected to its connectors linear.*github, and ran without them\. It said: Done\.$/);
  });
});

describe("reading what a session is doing", () => {
  it("487-S8: a tool call is named with the part of its input that says what it is about", () => {
    expect(claudeActivity(toolUse({ name: "Bash", input: { command: "npm test", description: "Run the tests" } }))).toEqual({ label: "Bash npm test", calls: 1 });
    expect(claudeActivity(toolUse({ name: "Read", input: { file_path: "src/a.ts" } }))).toEqual({ label: "Read src/a.ts", calls: 1 });
    expect(claudeActivity(toolUse({ name: "mcp__markdownbrain__read_file", input: { path: "TODO.md" } }))).toEqual({
      label: "markdownbrain read_file TODO.md",
      calls: 1,
    });
    expect(claudeActivity(toolUse({ name: "TodoWrite", input: { todos: [] } }))).toEqual({ label: "TodoWrite", calls: 1 });
  });

  it("487-S9: a line starting several calls counts each, and is labelled by the last", () => {
    expect(claudeActivity(toolUse({ name: "Read", input: { file_path: "a.ts" } }, { name: "Grep", input: { pattern: "TODO" } }))).toEqual({
      label: "Grep TODO",
      calls: 2,
    });
  });

  it("487-S10: nothing but a tool call is activity", () => {
    expect(claudeActivity(init([]))).toBeNull();
    expect(claudeActivity(line({ type: "assistant", message: { content: [{ type: "text", text: "All done." }] } }))).toBeNull();
    expect(claudeActivity(line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t", content: "tool_use" }] } }))).toBeNull();
    expect(claudeActivity(line({ type: "tool_progress", heartbeat: true, tool_name: "Bash", elapsed_time_seconds: 30 }))).toBeNull();
    expect(claudeActivity(result())).toBeNull();
    expect(claudeActivity('{"type":"assistant","message":{"content":[{"type":"tool_use"')).toBeNull();
  });

  it("487-S11: a label folds its whitespace and is cut to the limit with a mark", () => {
    expect(activityLabel("Bash", { command: "git add -A &&\n  git commit -m 'x'" })).toBe("Bash git add -A && git commit -m 'x'");
    const long = activityLabel("Bash", { command: "x".repeat(200) });
    expect(long).toHaveLength(ACTIVITY_LABEL_LIMIT);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("framing the stream", () => {
  const frame = (chunks: Buffer[]) => {
    const lines: string[] = [];
    const framer = lineFramer((l) => lines.push(l));
    for (const chunk of chunks) framer.push(chunk);
    framer.flush();
    return lines;
  };

  it("487-S12: lines are whole across chunk boundaries, a character split between chunks survives, and a last line with no newline is kept", () => {
    const bytes = Buffer.from('{"a":"— one"}\r\n{"b":"two"}\n{"c":"three"}', "utf8");
    // Split inside the em dash, which is three bytes, and inside the second line.
    const dash = bytes.indexOf(0xe2);
    const lines = frame([bytes.subarray(0, dash + 1), bytes.subarray(dash + 1, 20), bytes.subarray(20)]);
    expect(lines).toEqual(['{"a":"— one"}', '{"b":"two"}', '{"c":"three"}']);
    expect(lines.join("")).not.toContain("�");
  });

  it("487-S13: a session's lines reach the reader as they arrive, its stdout is still whole, and a reader that throws ends nothing", async () => {
    const script = [
      `process.stdout.write(${JSON.stringify(toolUse({ name: "Bash", input: { command: "npm test" } }) + "\n")});`,
      `setTimeout(() => process.stdout.write(${JSON.stringify(result() + "\n")}), 50);`,
    ].join("\n");
    const seen: string[] = [];
    const ended = await runSession(
      {
        spawnable: { command: process.execPath, args: ["-e", script], env: { PATH: process.env.PATH ?? "" } },
        cwd: process.cwd(),
        wallClockMs: 15_000,
        onLine: (l) => {
          seen.push(l);
          throw new Error("a reader that broke");
        },
      },
      { spawn, isWindows: process.platform === "win32" },
    );
    expect(seen.map((l) => (JSON.parse(l) as { type: string }).type)).toEqual(["assistant", "result"]);
    expect(ended.exitCode).toBe(0);
    expect(readOutcome(ending({ stdout: ended.stdout })).kind).toBe("done");
  }, 25_000);
});

describe("what is kept of a long stream", () => {
  it("487-S21: past its bound, stdout keeps whole lines at both ends, so the init line and the result are still read", () => {
    const kept = keptOutput(64, 160);
    const head = init([{ name: "markdownbrain", status: "failed" }]);
    const middle = Array.from({ length: 200 }, (_, i) => line({ type: "user", n: i, pad: "—".repeat(20) }));
    const bytes = Buffer.from([head, ...middle, result()].join("\n") + "\n", "utf8");
    // Fed in uneven chunks, so the cuts fall inside lines and inside characters.
    for (let at = 0; at < bytes.length; at += 37) kept.push(bytes.subarray(at, at + 37));
    // Held, not only returned: the tail lets go of a chunk once the rest still covers its bound.
    expect(kept.held()).toBeLessThanOrEqual(64 + 160 + 37);
    const text = kept.text();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(64 + 160);
    expect(text).not.toContain("\uFFFD");
    expect(text).not.toContain('"n":100,');
    for (const l of text.split("\n").filter(Boolean)) expect(() => JSON.parse(l)).not.toThrow();
    // The bound holds the result line but not the init line, which is longer
    // than 64 bytes here; at the real bound both fit.
    expect(resultObject(text)).toMatchObject({ type: "result" });

    const roomy = keptOutput(512, 4096);
    for (let at = 0; at < bytes.length; at += 37) roomy.push(bytes.subarray(at, at + 37));
    expect(readOutcome(ending({ stdout: roomy.text() })).kind).toBe("failed");
  });

  it("487-S21: a real session past both bounds keeps its init line, its result and its last unterminated line, and no more", async () => {
    // Enough filler to pass both bounds, and a closing report longer than a
    // small tail would hold, so the session's own bounds are what is measured.
    // Built inside the child: a command line has a length limit, on Windows
    // about 32 KB, that the filler alone would pass.
    const report = "r".repeat(8 * 1024);
    const FILLER = 64 * 1024;
    const script = [
      `const w = (s) => process.stdout.write(s);`,
      `w(${JSON.stringify(init([{ name: "markdownbrain", status: "failed" }]) + "\n")});`,
      `const filler = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "x".repeat(${FILLER}) }] } }) + String.fromCharCode(10);`,
      `let i = 0;`,
      `const more = () => { while (i < ${Math.ceil((STDOUT_HEAD_BYTES + STDOUT_TAIL_BYTES) / FILLER) + 4}) { i += 1; if (!w(filler)) return process.stdout.once("drain", more); }`,
      `  w(JSON.stringify(Object.assign(${result()}, { result: "r".repeat(${report.length}) }))); };`,
      `more();`,
    ].join("\n");
    let last = "";
    const ended = await runSession(
      {
        spawnable: { command: process.execPath, args: ["-e", script], env: { PATH: process.env.PATH ?? "" } },
        cwd: process.cwd(),
        wallClockMs: 30_000,
        onLine: (l) => {
          last = l;
        },
      },
      { spawn, isWindows: process.platform === "win32" },
    );
    expect(ended.exitCode).toBe(0);
    expect(Buffer.byteLength(ended.stdout)).toBeLessThanOrEqual(STDOUT_HEAD_BYTES + STDOUT_TAIL_BYTES);
    // The last line had no newline, and still reached the reader.
    expect((JSON.parse(last) as { type: string }).type).toBe("result");
    const outcome = readOutcome(ending({ stdout: ended.stdout }));
    expect(outcome.kind).toBe("failed");
    expect(outcome.workspaceToolsRefused).toBe(true);
    expect(outcome.message.endsWith(`It said: ${report}`)).toBe(true);
  }, 60_000);

  it("487-S22: under its bound, stdout is kept whole", () => {
    const kept = keptOutput(16, 32);
    const whole = "one\ntwo — three\nfour\n";
    for (const piece of [whole.slice(0, 5), whole.slice(5)]) kept.push(Buffer.from(piece, "utf8"));
    expect(kept.text()).toBe(whole);
  });
});

describe("the activity line", () => {
  const AT = new Date(2026, 11, 16, 10, 0, 0);
  const start = (claim: string): RunEvent => ({
    kind: "start",
    agent: "dev-bot-mdden",
    claim,
    unitKind: "file-changed",
    seq: 8,
    workspace: "ws-1",
    file: "TODO.md",
    brain: "markdown brain",
    recordedAt: AT.toISOString(),
  });
  const activity = (claim: string, label: string, toolCalls: number): RunEvent => ({ kind: "activity", agent: "dev-bot-mdden", claim, label, toolCalls });
  const feed = (events: Array<[RunEvent, Date]>): ViewState => events.reduce((state, [event, at]) => applyEvent(state, event, at), emptyView);
  // Ink wraps a long row at the test terminal's width; joined, a row reads as one line again.
  const drawn = (view: ReturnType<typeof liveView>) =>
    (render(view).lastFrame() ?? "").split("\n").map((l) => l.replace(/^│/, "").trim()).join(" ");
  const later = (s: number) => new Date(AT.getTime() + s * 1000);

  it("487-S14: the running row holds the latest call, the count and its moment; a new session starts with none", () => {
    const view = feed([
      [start("c-1"), AT],
      [activity("c-1", "Read TODO.md", 1), later(2)],
      [activity("c-1", "Bash npm test", 3), later(5)],
    ]);
    expect(view.agents[0].activity).toEqual({ label: "Bash npm test", toolCalls: 3, at: later(5) });

    const next = feed([
      [start("c-1"), AT],
      [activity("c-1", "Bash npm test", 3), later(5)],
      [{ kind: "done", agent: "dev-bot-mdden", claim: "c-1", ms: 6000, costUsd: 0.1, turns: 4, message: "Done." }, later(6)],
      [start("c-2"), later(7)],
    ]);
    expect(next.agents[0].activity).toBeNull();
  });

  it("487-S15: a line about a session that is no longer the one running is dropped", () => {
    const view = feed([
      [start("c-2"), AT],
      [activity("c-1", "Bash rm -rf build", 9), later(1)],
    ]);
    expect(view.agents[0].activity).toBeNull();
    expect(feed([[activity("c-1", "Bash npm test", 1), AT]]).agents).toEqual([]);
  });

  it("487-S16: the plain log prints nothing for it", () => {
    expect(plainLine({ at: AT, event: activity("c-1", "Bash npm test", 1) })).toBeNull();
  });

  it("487-S17: the screen draws the call, how long ago it started, and the count, on the row and in the picked session", () => {
    expect(activityText({ label: "Bash npm test", toolCalls: 1, at: AT }, later(12).getTime())).toBe("Bash npm test, 12s ago · 1 tool call");
    expect(activityText({ label: "Bash npm test", toolCalls: 7, at: AT }, later(130).getTime())).toBe("Bash npm test, 2m10s ago · 7 tool calls");

    const view = feed([
      [start("c-1"), AT],
      [activity("c-1", "Bash npm test", 7), AT],
    ]);
    const row = drawn(liveView(view, { now: later(12).getTime(), keysActive: true, selection: null }));
    expect(row).toContain("Bash npm test, 12s ago · 7 tool calls");

    const picked = drawn(liveView(view, { now: later(12).getTime(), keysActive: true, selection: "c-1" }));
    expect(picked).toContain("last: Bash npm test, 12s ago · 7 tool calls");

    const quiet = drawn(liveView(feed([[start("c-1"), AT]]), { now: later(12).getTime(), keysActive: true, selection: "c-1" }));
    expect(quiet).toContain("no tool call yet");
  });

  it("487-S17: the age beside the call moves by itself, when nothing else on the screen is ticking", async () => {
    vi.useFakeTimers({ now: AT });
    try {
      // No poll deadline, no recent runs and nothing picked: only the activity keeps the clock going.
      const presenter = livePresenter(() => {}, () => new Date());
      presenter.present(start("c-1"), AT);
      presenter.present(activity("c-1", "Bash npm test", 1), AT);
      const screen = render(mounted.element as ReactElement);
      // Half a second past the tick, so the frame Ink throttles is the one written.
      await vi.advanceTimersByTimeAsync(5_500);
      const frame = (screen.lastFrame() ?? "").split("\n").map((l) => l.replace(/^│/, "").trim()).join(" ");
      expect(frame).toContain("Bash npm test, 5s ago · 1 tool call");
      screen.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

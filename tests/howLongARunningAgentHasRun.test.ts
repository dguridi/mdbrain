import { render } from "ink-testing-library";
import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import type { RunEvent } from "../src/run/present.ts";
import { ENDING_BY_YOU, livePresenter, liveView, type ScreenFrame } from "../src/run/screen.ts";
import { applyEvent, emptyView, type ViewState } from "../src/run/view.ts";

// Short, so the test terminal's width squeezes the row's text rather than the name.
// The live presenter mounts its screen on the real terminal; only that mount is
// replaced, so the element it would have drawn can be driven here instead.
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

const AGENT = "scout";
const AT = new Date(2026, 11, 30, 10, 0, 0);
const later = (s: number) => new Date(AT.getTime() + s * 1000);

const start = (claim: string): RunEvent => ({
  kind: "start",
  agent: AGENT,
  claim,
  unitKind: "file-changed",
  seq: 12,
  workspace: "ws-1",
  file: "01-ideas/151-what-an-agent-is-working-on-and-for-how-long.md",
  brain: "markdown brain",
  recordedAt: AT.toISOString(),
});
const activity = (claim: string): RunEvent => ({ kind: "activity", agent: AGENT, claim, label: "Bash npm test", toolCalls: 17 });
const feed = (events: Array<[RunEvent, Date]>): ViewState => events.reduce((state, [event, at]) => applyEvent(state, event, at), emptyView);

// Ink colours each part of a row, so a frame is read without its escape codes.
const frameLines = (state: ViewState, frame: ScreenFrame) =>
  (render(liveView(state, frame)).lastFrame() ?? "").replace(/\u001b\[[0-9;]*m/g, "").split("\n").map((l) => l.replace(/^│/, "").trim());

/** The agent's row as one line: Ink wraps a long row at the test terminal's width, and the spinner's frame is not part of what it says. */
function agentRow(state: ViewState, frame: ScreenFrame): string {
  const lines = frameLines(state, frame);
  const from = lines.findIndex((l) => l.includes(AGENT));
  const to = lines.findIndex((l, i) => i > from && (l === "Recent runs" || l === "The session you picked"));
  return lines.slice(from, to).join(" ");
}

/** What the row says after the name and the spinner. */
const said = (row: string) => row.slice(row.indexOf(AGENT) + AGENT.length).replace(/^\s*[\u2800-\u28ff]\s*/, "");

const running = feed([
  [{ kind: "configured", agent: AGENT }, AT],
  [start("c-1"), AT],
  [activity("c-1"), later(14 * 60 - 4)],
]);

describe("how long a running agent has run, on its row", () => {
  it("520-S1: a running row begins with how long its session has run, and the activity follows it", () => {
    const row = said(agentRow(running, { now: later(14 * 60).getTime(), keysActive: true, selection: null }));
    expect(row.startsWith("running 14m00s · ")).toBe(true);
    expect(row.indexOf("running 14m00s")).toBeLessThan(row.indexOf("Bash npm test, 4s ago · 17 tool calls"));
  });

  it("520-S2: drawn a minute later with no new event, it reads a minute more", () => {
    const row = said(agentRow(running, { now: later(15 * 60).getTime(), keysActive: true, selection: null }));
    expect(row.startsWith("running 15m00s · ")).toBe(true);
  });

  it("520-S3: with a kill confirmed, how long it has run comes first and the kill marker second", () => {
    const row = said(agentRow(running, { now: later(14 * 60).getTime(), keysActive: true, selection: null, ending: new Set(["c-1"]) }));
    expect(row.startsWith(`running 14m00s · ${ENDING_BY_YOU} · `)).toBe(true);
  });

  it("520-S4: an idle row and a held row say nothing about running", () => {
    const idle = feed([
      [{ kind: "configured", agent: AGENT }, AT],
      [start("c-1"), AT],
      [{ kind: "done", agent: AGENT, claim: "c-1", ms: 60_000, costUsd: 0.1, turns: 4, message: "Done." }, later(60)],
    ]);
    expect(said(agentRow(idle, { now: later(14 * 60).getTime(), keysActive: true, selection: null }))).not.toContain("running");

    const held = feed([
      [{ kind: "configured", agent: AGENT }, AT],
      [{ kind: "held", agent: AGENT, reason: "ANTHROPIC_API_KEY is not set" }, AT],
    ]);
    expect(said(agentRow(held, { now: later(14 * 60).getTime(), keysActive: true, selection: null }))).not.toContain("running");
  });

  it("520-S4: a running row whose start was not read yet draws as before", () => {
    const unstarted = feed([[{ kind: "configured", agent: AGENT }, AT]]);
    const state: ViewState = { ...unstarted, agents: unstarted.agents.map((a) => ({ ...a, state: "running", claim: "c-1", startedAt: null })) };
    expect(said(agentRow(state, { now: later(14 * 60).getTime(), keysActive: true, selection: null }))).toBe("running");
  });

  it("520-S5: with the cursor on the row, the detail block's figure and the row's are the same string", () => {
    const frame: ScreenFrame = { now: later(14 * 60 + 7).getTime(), keysActive: true, selection: "c-1" };
    const whole = frameLines(running, frame).join(" ");
    const onRow = said(agentRow(running, frame)).match(/^running (\S+) · /)?.[1];
    const inDetail = whole.match(new RegExp(`${AGENT}  running (\\S+)  claim`))?.[1];
    expect(onRow).toBe("14m07s");
    expect(inDetail).toBe(onRow);
  });

  it("520-S2: the figure moves by itself for a session that has made no tool call, when nothing else on the screen is ticking", async () => {
    vi.useFakeTimers({ now: AT });
    try {
      // No poll deadline, no recent runs, nothing picked and no activity: only the running row keeps the clock going.
      const presenter = livePresenter(() => {}, () => new Date());
      presenter.present({ kind: "configured", agent: AGENT }, AT);
      presenter.present(start("c-1"), AT);
      const screen = render(mounted.element as ReactElement);
      // Half a second past the tick, so the frame Ink throttles is the one written.
      await vi.advanceTimersByTimeAsync(5_500);
      expect((screen.lastFrame() ?? "").replace(/\u001b\[[0-9;]*m/g, "")).toContain("running 5s · ");
      screen.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

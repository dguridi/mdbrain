import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { request } from "node:http";
import { join } from "node:path";
import { login } from "../src/commands/login.ts";
import { logout } from "../src/commands/logout.ts";
import { whoami } from "../src/commands/whoami.ts";
import { readySession } from "../src/commands/session.ts";
import { loadSession, SESSION_LOCK_STALE_MS } from "../src/auth/store.ts";

// A pass-through `writeFile` with one hook, so a case can make another process
// act at an exact point inside the store: between two of its own file operations,
// which no timer can land in reliably.
const beforeWrite = vi.hoisted(() => ({ hook: null as ((path: string) => void) | null }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const writeFile: typeof real.writeFile = (path, ...rest) => {
    beforeWrite.hook?.(String(path));
    return real.writeFile(path, ...rest);
  };
  return { ...real, writeFile, default: { ...real, writeFile } };
});

interface Call {
  url: string;
  authorization: string | undefined;
}

/**
 * Run `body` with `fetch` answered by `reply`, and with the state root pointed
 * at a fresh directory holding `session` — so a command can be driven end to end
 * without a network, a stack, or the developer's own signed-in session.
 */
async function withRuntime<T>(
  session: unknown,
  reply: (url: string) => Response,
  body: (calls: Call[]) => Promise<T>,
): Promise<T> {
  const state = mkdtempSync(join(tmpdir(), "mdbrain-cmd-"));
  const previousState = process.env.MDBRAIN_STATE_DIR;
  const originalFetch = globalThis.fetch;
  const calls: Call[] = [];
  process.env.MDBRAIN_STATE_DIR = state;
  if (session !== undefined) {
    writeFileSync(join(state, "session.json"), JSON.stringify(session));
  }
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ url, authorization: headers.get("authorization") ?? undefined });
    return Promise.resolve(reply(url));
  }) as typeof fetch;
  try {
    return await body(calls);
  } finally {
    globalThis.fetch = originalFetch;
    if (previousState === undefined) delete process.env.MDBRAIN_STATE_DIR;
    else process.env.MDBRAIN_STATE_DIR = previousState;
    rmSync(state, { recursive: true, force: true });
  }
}

const lines = () => {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { positional: [], flags: {}, out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
};

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

const EXPIRED = { accessToken: "an-hour-old", refreshToken: "rt", expiresAt: 1_000_000 };

describe("logout", () => {
  // The ordinary logout is signed in yesterday, out today, and the access token
  // on disk expired an hour into that. Revoking with it would be refused, and
  // the refresh token it was protecting deleted a line later.
  it("96-S40: an expired access token is refreshed before the revocation, not presented to it", async () => {
    await withRuntime(
      EXPIRED,
      (url) =>
        url.includes("grant_type=refresh_token")
          ? json({ access_token: "a-fresh-one", refresh_token: "rt2", expires_at: 9_000_000_000 })
          : new Response(null, { status: 204 }),
      async (calls) => {
        const { out, io } = lines();
        expect(await logout.run(io)).toBe(0);
        expect(calls.map((c) => c.url.includes("grant_type=refresh_token") ? "refresh" : "logout")).toEqual([
          "refresh",
          "logout",
        ]);
        expect(calls[1].authorization).toBe("Bearer a-fresh-one");
        expect(out.join(" ")).toContain("revoked");
        expect(await loadSession()).toEqual({ kind: "none" });
      },
    );
  });

  // A refused refresh is the server saying the session is already over, so there
  // is nothing left to revoke — which is a different sentence from "the server
  // was not told".
  it("96-S40a: a session the server has already ended is reported as ended, not as merely forgotten", async () => {
    await withRuntime(
      EXPIRED,
      () => json({ error: "invalid_grant" }, 400),
      async () => {
        const { out, err, io } = lines();
        expect(await logout.run(io)).toBe(0);
        expect(out.join(" ")).toContain("already ended this session");
        expect(err).toHaveLength(0);
      },
    );
  });

  it("96-S40b: a server that cannot be reached leaves the weaker outcome said out loud", async () => {
    await withRuntime(
      EXPIRED,
      () => {
        throw new TypeError("fetch failed");
      },
      async () => {
        const { out, err, io } = lines();
        expect(await logout.run(io)).toBe(0);
        expect(out.join(" ")).toContain("Signed out locally");
        expect(err.join(" ")).toContain("may still be live");
        // The file is already gone by now, so quoting the refresh's own
        // "try again when the connection is back" would name a remedy that no
        // longer exists.
        expect(err.join(" ")).not.toContain("try again");
      },
    );
  });
});

describe("the refresh every command does first", () => {
  // A refusal and an unreachable server mean opposite things, and only one of
  // them is a reason to sign in again.
  it("96-S5a: a refused refresh says the session has ended", async () => {
    await withRuntime(EXPIRED, () => json({ error: "invalid_grant" }, 400), async () => {
      const outcome = await readySession();
      expect(outcome).toMatchObject({ kind: "stop", reason: "refreshed-away" });
      expect((outcome as { message: string }).message).toContain("has ended");
    });
  });

  it("96-S35: a refresh that never reached an answer says the session has not ended", async () => {
    await withRuntime(
      EXPIRED,
      () => {
        throw new TypeError("fetch failed");
      },
      async () => {
        const outcome = await readySession();
        expect(outcome).toMatchObject({ kind: "stop", reason: "unreachable" });
        const message = (outcome as { message: string }).message;
        expect(message).toContain("has not ended");
        expect(message).not.toContain("signed out from the app");
      },
    );
  });
});

describe("a token refreshed ahead of its expiry", () => {
  const nowS = () => Math.floor(Date.now() / 1000);
  // Ten minutes left: usable by the ordinary margin, short of a twenty-minute one.
  const closing = () => ({ accessToken: "ten-minutes-left", refreshToken: "rt", expiresAt: nowS() + 600 });

  it("117-S41: a holder asking twenty minutes ahead gets a fresh token, and it is written back", async () => {
    await withRuntime(
      closing(),
      () => json({ access_token: "a-fresh-one", refresh_token: "rt2", expires_at: nowS() + 3600 }),
      async (calls) => {
        expect(await readySession(1200)).toEqual({ kind: "ready", accessToken: "a-fresh-one" });
        expect(calls).toHaveLength(1);
        const stored = await loadSession();
        expect(stored.kind === "session" && stored.session.accessToken).toBe("a-fresh-one");
      },
    );
  });

  it("117-S41: an early refresh that cannot reach the server keeps the token that still works", async () => {
    await withRuntime(
      closing(),
      () => {
        throw new TypeError("fetch failed");
      },
      async () => {
        expect(await readySession(1200)).toEqual({ kind: "ready", accessToken: "ten-minutes-left" });
      },
    );
  });

  it("117-S41: an early refresh met by a server error or a rate limit keeps the token that still works", async () => {
    for (const status of [503, 429]) {
      await withRuntime(closing(), () => json({ error: "try later" }, status), async () => {
        expect(await readySession(1200)).toEqual({ kind: "ready", accessToken: "ten-minutes-left" });
      });
    }
  });

  it("117-S41: an early refresh the server refuses still ends the session", async () => {
    await withRuntime(closing(), () => json({ error: "invalid_grant" }, 400), async () => {
      expect(await readySession(1200)).toMatchObject({ kind: "stop", reason: "refreshed-away" });
    });
  });

  it("117-S41: a caller that asks for no margin refreshes nothing early", async () => {
    await withRuntime(
      closing(),
      () => {
        throw new Error("no refresh was due");
      },
      async (calls) => {
        expect(await readySession()).toEqual({ kind: "ready", accessToken: "ten-minutes-left" });
        expect(calls).toHaveLength(0);
      },
    );
  });
});

describe("reading the stored session", () => {
  it("96-S36: a session that exists and cannot be read is unreadable, never absent", async () => {
    const state = mkdtempSync(join(tmpdir(), "mdbrain-read-"));
    const previous = process.env.MDBRAIN_STATE_DIR;
    process.env.MDBRAIN_STATE_DIR = state;
    try {
      // A directory where the file goes is the portable stand-in for the errors
      // that actually occur — a permission change, a lock, a sharing violation.
      // What matters is that it is not ENOENT.
      mkdirSync(join(state, "session.json"));
      expect(await loadSession()).toEqual({ kind: "unreadable" });
    } finally {
      if (previous === undefined) delete process.env.MDBRAIN_STATE_DIR;
      else process.env.MDBRAIN_STATE_DIR = previous;
      rmSync(state, { recursive: true, force: true });
    }
  });
});

describe("login's flags", () => {
  // Somebody passes `--port` because a firewall rule or a pasted address needs
  // the same port every time. Handing them a random one is the failure the flag
  // exists to prevent, so it has to be an error rather than a fallback.
  it("96-S37: --port with no number is refused rather than quietly floating", async () => {
    // `--port` alone parses to `true`; `--port=` parses to an empty string. Both
    // used to fall through to a floating port, which is the one outcome somebody
    // passing this flag is trying to avoid.
    for (const asked of [true, ""] as const) {
      const { err, io } = lines();
      const result = await login.run({ ...io, flags: { port: asked } });
      expect(result).toBe(1);
      expect(err.join(" ")).toContain("--port needs a port number");
    }
  });

  it("96-S37a: a port outside the range is refused, and zero is not a way in", async () => {
    for (const asked of ["0", "-1", "70000", "eight"]) {
      const { err, io } = lines();
      expect(await login.run({ ...io, flags: { port: asked } })).toBe(1);
      expect(err.join(" ")).toContain("--port must be a port number");
    }
  });
});

describe("what login exits with", () => {
  /**
   * Post a handover to the listener the running command has just opened, using
   * `node:http` rather than `fetch` because `fetch` is the thing `withRuntime`
   * has replaced — this request is the browser's, not the command's, and must
   * reach a real socket.
   */
  function postHandover(port: number, challenge: string): Promise<void> {
    const body = new URLSearchParams({
      challenge,
      access_token: "handed-over",
      refresh_token: "rt",
      expires_at: String(Math.floor(Date.now() / 1000) + 3600),
    }).toString();
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port,
          path: "/callback",
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "content-length": Buffer.byteLength(body),
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve());
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  }

  /** The address `login` printed, once it has printed one. */
  async function awaitLoginUrl(out: string[]): Promise<URL> {
    for (let i = 0; i < 200; i++) {
      const line = out.find((l) => l.includes("/cli-login?"));
      if (line) return new URL(line.trim());
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`login never printed an address: ${out.join(" | ")}`);
  }

  // The defect this exists for: the session is on disk by the time the account
  // is named, and that was read as "the login worked" whatever the naming call
  // came back with. A 403 is the server saying the session is not one, so a
  // script that trusts the exit code was told the opposite of the truth.
  it("96-S54: a handed-over session the server refuses is not a successful login", async () => {
    await withRuntime(undefined, () => json({ message: "invalid claim: missing sub" }, 403), async () => {
      const { out, err, io } = lines();
      const running = login.run({ ...io, flags: { "no-browser": true } });
      const url = await awaitLoginUrl(out);
      await postHandover(Number(url.searchParams.get("port")), url.searchParams.get("challenge")!);
      expect(await running).toBe(1);
      expect(err.join(" ")).toContain("is not accepted");
      expect(err.join(" ")).toContain("invalid claim: missing sub");
      expect(err.join(" ")).toContain("mdbrain login");
    });
  });

  // The other side of the same branch, and the reason the status is consulted
  // rather than the mere presence of an error: the session is on disk and will
  // refresh on the next command, so sending somebody back through a login they
  // have already done would be wrong.
  it("96-S54a: a naming call that could not be made is still a successful login", async () => {
    await withRuntime(undefined, () => { throw new TypeError("fetch failed"); }, async () => {
      const { out, err, io } = lines();
      const running = login.run({ ...io, flags: { "no-browser": true } });
      const url = await awaitLoginUrl(out);
      await postHandover(Number(url.searchParams.get("port")), url.searchParams.get("challenge")!);
      expect(await running).toBe(0);
      expect(err.join(" ")).toContain("could not be named");
      expect(out.join(" ")).toContain("Session stored at");
    });
  });
});

// A session that has NOT expired, so `sessionAction` says "use it" and the
// refusal arrives mid-command rather than at a refresh. That ordering is the
// whole subject of these cases.
const LIVE = { accessToken: "still-valid", refreshToken: "rt", expiresAt: Math.floor(Date.now() / 1000) + 3600 };

// What GoTrue actually answers `GET /auth/v1/user` for a token whose session was
// revoked, measured against a real stack rather than assumed: **403**, with this
// message. An earlier version of this feature keyed on 401 and could therefore
// never fire — and the tests did not catch it, because they exercised the
// predicate by hand instead of the path a command takes.
const REVOKED = { code: 403, msg: "Session from session_id claim in JWT does not exist" };

describe("whoami when the session was ended somewhere else", () => {
  const runWhoami = (reply: (url: string) => Response) => {
    const io = lines();
    return withRuntime(LIVE, reply, async () => ({ code: await whoami.run(io.io as never), io }));
  };

  it("99-S4: says the request was refused rather than blaming the roster", async () => {
    const { code, io } = await runWhoami((url) =>
      url.includes("/auth/v1/user") ? json(REVOKED, 403) : json([]));
    expect(code).toBe(1);
    const said = io.err.join("\n");
    expect(said).toContain("refused this request");
    expect(said).toContain("mdbrain login");
    expect(said).not.toContain("Could not read the roster");
  });

  // 99-S11 driven through the command rather than the builder: which command the
  // sentence names is the call site's decision, so the call site is where a wrong
  // one would ship. Sending somebody to `mdbrain login` first costs a
  // re-authentication that the retry usually makes unnecessary.
  it("99-S11: recommends running `whoami` again before re-authenticating", async () => {
    const { io } = await runWhoami((url) =>
      url.includes("/auth/v1/user") ? json(REVOKED, 403) : json([]));
    const said = io.err.join("\n");
    expect(said.indexOf("mdbrain whoami")).toBeGreaterThan(-1);
    expect(said.indexOf("mdbrain whoami")).toBeLessThan(said.indexOf("mdbrain login"));
  });

  it("99-S4: and keeps the server's own words, since the status cannot say which cause it was", async () => {
    const { io } = await runWhoami((url) =>
      url.includes("/auth/v1/user") ? json(REVOKED, 403) : json([]));
    expect(io.err.join("\n")).toContain("Session from session_id claim in JWT does not exist");
  });

  // Kept, but not kept raw. The body is written by whatever answered — the app's
  // route, or a proxy that echoed the request and the bearer with it — and this
  // line goes to a terminal and from there into whatever people paste when they
  // ask for help. `run`'s roster read is asserted this way already; the claim is
  // put here to the call site that prints it, because redacting is the call
  // site's decision and a site that forgets is what ships the token.
  it("99-S4: and redacts anything credential-shaped out of them first", async () => {
    const signature = "c2lnbmF0dXJlX2hlcmU";
    const leaked = `${REVOKED.msg} (eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.${signature})`;
    const { io } = await runWhoami((url) =>
      url.includes("/auth/v1/user") ? json({ code: 403, msg: leaked }, 403) : json([]));
    const said = io.err.join("\n");
    expect(said).toContain("[redacted]");
    expect(said).not.toContain(signature);
    // And the ordinary words survive, or the redaction would have taken the
    // reason with the token and left the person nothing to read.
    expect(said).toContain("Session from session_id claim in JWT does not exist");
  });

  // The failure the sentence must NOT claim. A server fault is not a signed-out
  // session, and sending somebody to `mdbrain login` over it wastes their time on
  // something logging in again cannot touch.
  it("99-S5: a server fault keeps the roster wording rather than blaming the session", async () => {
    const { code, io } = await runWhoami((url) =>
      url.includes("/auth/v1/user") ? json({ msg: "internal error" }, 500) : json([]));
    expect(code).toBe(1);
    expect(io.err.join("\n")).toContain("Could not read the roster");
    // Named rather than the old wording, which this sentence no longer contains:
    // an assertion against a phrase nothing can produce passes without measuring.
    expect(io.err.join("\n")).not.toContain("mdbrain login");
  });
});

describe("the roster whoami asks for", () => {
  const ORGANIZATIONS = [{ id: "o-mine", name: "mine" }, { id: "o-theirs", name: "theirs" }];
  const AGENTS = [
    { id: "a-1", org_id: "o-mine", display_name: "dev-bot", status: "active", bot_user_id: "u-dev-bot" },
    { id: "a-2", org_id: "o-theirs", display_name: "their-bot", status: "active", bot_user_id: "u-their-bot" },
  ];

  const serve = (memberships: unknown[]) => (url: string) => {
    if (url.includes("/auth/v1/user")) return json({ id: "u-1", email: "me@example.com" });
    if (url.includes("/organization_members")) return json(memberships);
    if (url.includes("/organizations")) return json(ORGANIZATIONS);
    if (url.includes("/agents")) return json(AGENTS);
    return json([]);
  };

  const runWhoami = (memberships: unknown[]) => {
    const io = lines();
    return withRuntime(LIVE, serve(memberships), async (calls) => ({
      code: await whoami.run(io.io as never),
      io,
      calls,
    }));
  };

  it("96-S60: names only the agents this account may run, and asks for its own roles to decide", async () => {
    const { code, io, calls } = await runWhoami([{ org_id: "o-mine", role: "owner" }]);
    expect(code).toBe(0);
    const printed = io.out.join("\n");
    expect(printed).toContain("dev-bot");
    expect(printed).not.toContain("their-bot");
    // Filtered by the account's own id, because the policy admits every member
    // row of every organization it is in.
    const roles = calls.find((c) => c.url.includes("/organization_members"));
    expect(roles?.url).toContain("user_id=eq.u-1");
  });

  it("96-S61: an account that owns none of the organizations it is in is told so, and still exits 0", async () => {
    const { code, io } = await runWhoami([{ org_id: "o-mine", role: "member" }]);
    expect(code).toBe(0);
    const printed = io.out.join("\n");
    expect(printed).toContain("belong to an organization you own");
    expect(printed).not.toContain("dev-bot");
    expect(printed).not.toContain("not shown here");
  });
});

describe("two commands renewing one login at once", () => {
  const nowS = () => Math.floor(Date.now() / 1000);
  const fresh = () => json({ access_token: "a-fresh-one", refresh_token: "rt2", expires_at: nowS() + 3600 });
  const lockPath = () => join(process.env.MDBRAIN_STATE_DIR!, "session.json.lock");
  const writeStaleLock = (lock: string, text: string) => {
    writeFileSync(lock, text);
    const old = (Date.now() - SESSION_LOCK_STALE_MS - 1000) / 1000;
    utimesSync(lock, old, old);
  };
  const guardFor = (lock: string, staleText: string) =>
    `${lock}.${createHash("sha256").update(staleText).digest("hex").slice(0, 16)}`;
  const until = async (done: () => boolean) => {
    const by = Date.now() + 5000;
    while (!done()) {
      if (Date.now() > by) throw new Error("timed out waiting for the store");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  it("202-S19: three commands that find the token expired refresh it once, and all three get the new one", async () => {
    await withRuntime(EXPIRED, fresh, async (calls) => {
      const outcomes = await Promise.all([readySession(), readySession(), readySession()]);
      expect(outcomes).toEqual(Array(3).fill({ kind: "ready", accessToken: "a-fresh-one" }));
      expect(calls.filter((c) => c.url.includes("grant_type=refresh_token"))).toHaveLength(1);
      expect(existsSync(join(process.env.MDBRAIN_STATE_DIR!, "session.json.lock"))).toBe(false);
    });
  });

  it("202-S20: a lock left by a process that died is taken over once it is stale", async () => {
    await withRuntime(EXPIRED, fresh, async (calls) => {
      const lock = lockPath();
      writeStaleLock(lock, "");
      expect(await readySession()).toEqual({ kind: "ready", accessToken: "a-fresh-one" });
      expect(calls).toHaveLength(1);
      expect(existsSync(lock)).toBe(false);
    });
  });

  // Two processes that both find the lock stale must not both remove it: the
  // second would remove the fresh lock the first made in its place.
  it("202-S20: a stale lock another process is already taking over is left to it", async () => {
    await withRuntime(EXPIRED, fresh, async (calls) => {
      const lock = lockPath();
      writeStaleLock(lock, "the-dead-one");
      const guard = guardFor(lock, "the-dead-one");
      writeFileSync(guard, "");
      const asked = readySession();
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(readFileSync(lock, "utf8")).toBe("the-dead-one");
      expect(calls).toHaveLength(0);
      // The other taker finishes: the stale lock and its guard both gone.
      rmSync(lock);
      rmSync(guard);
      expect(await asked).toEqual({ kind: "ready", accessToken: "a-fresh-one" });
      expect(calls).toHaveLength(1);
    });
  });

  // The guard settles which of two takers removes a stale lock, but not what the
  // lock holds by the time the winner gets there: a third process can take over
  // and lock again between this one's stale read and its guard. The winner must
  // re-read and leave a lock that is no longer the stale one.
  it("202-S20: a taker that wins the guard after the stale lock was replaced leaves the replacement alone", async () => {
    await withRuntime(EXPIRED, fresh, async (calls) => {
      const lock = lockPath();
      writeStaleLock(lock, "the-dead-one");
      const guard = guardFor(lock, "the-dead-one");
      let fired = false;
      // As a real taker would: the stale lock removed, then its own created
      // exclusively, all just before this process creates the guard.
      beforeWrite.hook = (path) => {
        if (path !== guard) return;
        beforeWrite.hook = null;
        fired = true;
        rmSync(lock);
        writeFileSync(lock, "the-next-taking", { flag: "wx" });
      };
      const asked = readySession();
      try {
        // The guard is released once takeOver is done with it.
        await until(() => fired && !existsSync(guard));
        expect(readFileSync(lock, "utf8")).toBe("the-next-taking");
        expect(calls).toHaveLength(0);
        // The next taker finishes without refreshing, so this one still has to.
        rmSync(lock);
        expect(await asked).toEqual({ kind: "ready", accessToken: "a-fresh-one" });
        expect(calls).toHaveLength(1);
      } finally {
        beforeWrite.hook = null;
        rmSync(lock, { force: true });
        await asked.catch(() => undefined);
      }
    });
  });

  it("202-S20: a holder whose lock was taken over does not remove the lock that replaced it", async () => {
    const state = mkdtempSync(join(tmpdir(), "mdbrain-cmd-"));
    const previousState = process.env.MDBRAIN_STATE_DIR;
    const originalFetch = globalThis.fetch;
    process.env.MDBRAIN_STATE_DIR = state;
    writeFileSync(join(state, "session.json"), JSON.stringify(EXPIRED));
    const lock = join(state, "session.json.lock");
    let answer: (r: Response) => void = () => {};
    globalThis.fetch = (() => new Promise<Response>((resolve) => (answer = resolve))) as typeof fetch;
    try {
      const asked = readySession();
      while (!existsSync(lock)) await new Promise((resolve) => setTimeout(resolve, 10));
      // Another process judged this holder stale and took the lock over.
      writeFileSync(lock, "another-taking");
      answer(json({ access_token: "a-fresh-one", refresh_token: "rt2", expires_at: Math.floor(Date.now() / 1000) + 3600 }));
      expect(await asked).toEqual({ kind: "ready", accessToken: "a-fresh-one" });
      expect(readFileSync(lock, "utf8")).toBe("another-taking");
    } finally {
      globalThis.fetch = originalFetch;
      if (previousState === undefined) delete process.env.MDBRAIN_STATE_DIR;
      else process.env.MDBRAIN_STATE_DIR = previousState;
      rmSync(state, { recursive: true, force: true });
    }
  });

  it("202-S20: a session file read mid-write is read again under the lock before it is called unreadable", async () => {
    await withRuntime(undefined, fresh, async (calls) => {
      const state = process.env.MDBRAIN_STATE_DIR!;
      const lock = join(state, "session.json.lock");
      // A refresh elsewhere holds the lock and has written half the file.
      writeFileSync(join(state, "session.json"), '{"accessToken":"the-hold');
      writeFileSync(lock, "the-writer");
      const asked = readySession();
      await new Promise((resolve) => setTimeout(resolve, 150));
      writeFileSync(join(state, "session.json"), JSON.stringify({ accessToken: "the-holders", refreshToken: "rt9", expiresAt: nowS() + 3600 }));
      rmSync(lock);
      expect(await asked).toEqual({ kind: "ready", accessToken: "the-holders" });
      expect(calls).toHaveLength(0);
    });
  });

  it("202-S20: a lock that is still fresh is waited on, and the pair its holder wrote is used without a second refresh", async () => {
    await withRuntime(EXPIRED, fresh, async (calls) => {
      const state = process.env.MDBRAIN_STATE_DIR!;
      const lock = join(state, "session.json.lock");
      writeFileSync(lock, "");
      const asked = readySession();
      await new Promise((resolve) => setTimeout(resolve, 150));
      // The holder finishes: a fresh pair on disk, and its lock gone.
      writeFileSync(join(state, "session.json"), JSON.stringify({ accessToken: "the-holders", refreshToken: "rt9", expiresAt: nowS() + 3600 }));
      rmSync(lock);
      expect(await asked).toEqual({ kind: "ready", accessToken: "the-holders" });
      expect(calls).toHaveLength(0);
    });
  });
});

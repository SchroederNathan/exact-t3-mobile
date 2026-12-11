import { expect, test, describe } from "bun:test";
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import {
  DirectSession,
  connectionDiagnosis,
  environmentPermissions,
  normalizeEnvironment,
  pair,
  parsePairingAddress,
  socketUrl,
  splitPairingInput,
} from "../connection";
import { answer } from "../app";
import type { Storage, Store } from "../app.contract.d.ts";

describe("PR 2 connection, retry, and pairing parity", () => {
  test("accepts t3code-dev://, t3code-preview://, ws://, wss:// and splits pasted pairing URLs", async () => {
    expect(
      parsePairingAddress("t3code-dev://pair?host=ws%3A%2F%2F127.0.0.1%3A3773&token=dev-tok", ""),
    ).toEqual({ origin: "http://127.0.0.1:3773", credential: "dev-tok" });
    expect(
      parsePairingAddress("t3code-preview://pair?pairingUrl=wss%3A%2F%2Fbox.tail.ts.net%2F%23token%3Dprev-tok", ""),
    ).toEqual({ origin: "https://box.tail.ts.net", credential: "prev-tok" });
    expect(parsePairingAddress("wss://box.tail.ts.net", "tok")).toEqual({
      origin: "https://box.tail.ts.net",
      credential: "tok",
    });
    expect(splitPairingInput("http://192.168.1.5:3773/#token=abc123")).toEqual({
      address: "http://192.168.1.5:3773",
      code: "abc123",
      split: true,
    });
    expect(splitPairingInput("192.168.1.5:3773")).toEqual({
      address: "192.168.1.5:3773",
      code: "",
      split: false,
    });

    const noopStore = {} as Store;
    const noopStorage = {} as Storage;
    expect(
      await answer(
        "decodePairingScan",
        ["t3code-dev://pair?host=http%3A%2F%2F127.0.0.1%3A3773&token=abc", "r1"],
        noopStore,
        noopStorage,
      ),
    ).toEqual({
      route: "r1",
      address: "http://127.0.0.1:3773",
      code: "abc",
      error: "",
    });
    expect(
      await answer(
        "decodePairingScan",
        ["t3code-preview://pair?host=https%3A%2F%2Fdemo.ts.net&token=xyz", "r2"],
        noopStore,
        noopStorage,
      ),
    ).toEqual({
      route: "r2",
      address: "https://demo.ts.net",
      code: "xyz",
      error: "",
    });
  });

  test("terminates zombie sockets on subscribeShell Exit, subscribeServerConfig Exit, Defect, and environmentId mismatch", () => {
    const makeSession = () => {
      const sent: { id: string; tag: string }[] = [];
      let closed = 0;
      const session = new DirectSession({
        id: "env-a",
        label: "Mac A",
        url: "http://127.0.0.1:3773",
        enabled: true,
        status: "Connecting",
        machineSymbol: "macmini",
      });
      session.open({
        readyState: 1,
        bufferedAmount: 0,
        send(data) {
          const parsed = JSON.parse(String(data)) as { id?: string; tag?: string };
          if (parsed.id && parsed.tag) sent.push({ id: parsed.id, tag: parsed.tag });
        },
        close() {
          closed++;
        },
      });
      return { session, sent, getClosed: () => closed };
    };

    // 1. subscribeShell Exit closes socket recoverably
    {
      const { session, sent, getClosed } = makeSession();
      const shellReq = sent.find((r) => r.tag === "orchestration.subscribeShell")!;
      session.receive(JSON.stringify({ _tag: "Exit", requestId: shellReq.id, exit: { _tag: "Success", value: null } }));
      expect(getClosed()).toBe(1);
      expect(session.closeRecoverable).toBe(true);
      expect(session.environment.phase).toBe("reconnecting");
    }

    // 2. subscribeServerConfig Exit closes socket recoverably
    {
      const { session, sent, getClosed } = makeSession();
      const configReq = sent.find((r) => r.tag === "subscribeServerConfig")!;
      session.receive(JSON.stringify({ _tag: "Exit", requestId: configReq.id, exit: { _tag: "Failure", cause: [{ error: { message: "boom" } }] } }));
      expect(getClosed()).toBe(1);
      expect(session.closeRecoverable).toBe(true);
      expect(session.environment.phase).toBe("reconnecting");
      expect(session.environment.error).toBe("boom");
    }

    // 3. Defect frame closes socket recoverably
    {
      const { session, getClosed } = makeSession();
      session.receive(JSON.stringify({ _tag: "Defect", defect: { message: "server crashed" } }));
      expect(getClosed()).toBe(1);
      expect(session.closeRecoverable).toBe(true);
      expect(session.environment.phase).toBe("reconnecting");
    }

    // 4. environmentId mismatch in config snapshot closes socket non-recoverably
    {
      const { session, sent, getClosed } = makeSession();
      const configReq = sent.find((r) => r.tag === "subscribeServerConfig")!;
      session.receive(
        JSON.stringify({
          _tag: "Chunk",
          requestId: configReq.id,
          values: [{ type: "snapshot", config: { environment: { environmentId: "env-other" } } }],
        }),
      );
      expect(getClosed()).toBe(1);
      expect(session.closeRecoverable).toBe(false);
      expect(session.environment.failureKind).toBe("mismatch");
      expect(session.environment.phase).toBe("error");
    }
  });

  test("pair checks duplicate environmentId before redeeming one-time token and preserves custom label on re-pair", async () => {
    let tokenCalls = 0;
    await using server = NodeHttp.createServer(async (req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/.well-known/t3/environment") {
        res.end(JSON.stringify({ environmentId: "env-1", label: "Default Name", orchestrationProtocolVersion: 2 }));
        return;
      }
      if (req.url === "/oauth/token") {
        tokenCalls++;
        res.end(JSON.stringify({ access_token: "fresh-token" }));
        return;
      }
      res.writeHead(404).end("{}");
    });
    await NodeEvents.once(server.listen(0, "127.0.0.1"), "listening");
    const port = (server.address() as { port: number }).port;
    const origin = `http://127.0.0.1:${port}`;

    // Different origin claiming saved env-1 rejects BEFORE calling /oauth/token
    const existingOtherOrigin = [
      normalizeEnvironment({
        id: "env-1",
        label: "My Custom Studio",
        url: "http://10.0.0.5:3773",
        enabled: true,
        status: "Connected",
        machineSymbol: "macstudio",
      }),
    ];
    await expect(pair(origin, "one-time", existingOtherOrigin)).rejects.toThrow("already saved");
    expect(tokenCalls).toBe(0);

    // Same origin re-pair redeems token and preserves custom label
    const existingSameOrigin = [
      normalizeEnvironment({
        id: "env-1",
        label: "My Custom Studio",
        url: origin,
        enabled: true,
        status: "Disconnected",
        machineSymbol: "macstudio",
      }),
    ];
    const repaired = await pair(origin, "one-time", existingSameOrigin);
    expect(tokenCalls).toBe(1);
    expect(repaired.environment.label).toBe("My Custom Studio");
    expect(repaired.token).toBe("fresh-token");
  });

  test("socketUrl verifies /.well-known/t3/environment before sending Bearer token and falls back on 404 ticket route", async () => {
    const requests: { url: string; auth: string | undefined }[] = [];
    let descriptorId = "env-mismatch";
    await using server = NodeHttp.createServer((req, res) => {
      requests.push({ url: req.url || "", auth: req.headers.authorization });
      res.setHeader("content-type", "application/json");
      if (req.url === "/.well-known/t3/environment") {
        res.end(JSON.stringify({ environmentId: descriptorId, orchestrationProtocolVersion: 2 }));
        return;
      }
      if (req.url === "/api/auth/websocket-ticket/rpc") {
        res.writeHead(404).end(JSON.stringify({ message: "Not found" }));
        return;
      }
      if (req.url === "/api/auth/websocket-ticket") {
        res.end(JSON.stringify({ ticket: "legacy-ticket" }));
        return;
      }
      res.writeHead(404).end("{}");
    });
    await NodeEvents.once(server.listen(0, "127.0.0.1"), "listening");
    const port = (server.address() as { port: number }).port;
    const env = normalizeEnvironment({
      id: "env-expected",
      label: "Mac",
      url: `http://127.0.0.1:${port}`,
      enabled: true,
      status: "Connecting",
      machineSymbol: "macmini",
    });

    // Mismatch must fail before sending Bearer token!
    await expect(socketUrl(env, "secret-token")).rejects.toThrow("different environment");
    expect(requests).toEqual([{ url: "/.well-known/t3/environment", auth: undefined }]);

    // Valid descriptor falls back from /rpc 404 -> /api/auth/websocket-ticket and adds frameParts=1
    requests.length = 0;
    descriptorId = "env-expected";
    const ws = await socketUrl(env, "secret-token");
    expect(ws).toContain("wsTicket=legacy-ticket");
    expect(ws).toContain("frameParts=1");
    expect(requests.map((r) => r.url)).toEqual([
      "/.well-known/t3/environment",
      "/api/auth/websocket-ticket/rpc",
      "/api/auth/websocket-ticket",
    ]);
  });

  test("command('reconnect') auto-enables disabled environments", async () => {
    const files = new Map<string, string>([
      [
        "app:/data/environments-v1.json",
        JSON.stringify([
          { id: "env-off", label: "Off Mac", url: "http://127.0.0.1:3773", enabled: false, machineSymbol: "macmini" },
        ]),
      ],
    ]);
    const storage = {
      fs: {
        readFile: async (path: string) => {
          const text = files.get(path);
          if (text === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          return new TextEncoder().encode(text).buffer;
        },
        atomicWriteFile: async (path: string, data: Uint8Array) => {
          files.set(path, new TextDecoder().decode(data));
        },
      },
    } as Storage;
    const store = { get: () => "{}", set: () => {} } as Store;
    const reply = await answer("command", ["reconnect", "env-off", ""], store, storage, null);
    expect(reply).toEqual({ ok: true, error: "" });
    const persisted = JSON.parse(files.get("app:/data/environments-v1.json")!) as { id: string; enabled: boolean }[];
    expect(persisted[0]?.enabled).toBe(true);
  });

  test("connectionDiagnosis and environmentPermissions project actionable states", () => {
    const authDiag = connectionDiagnosis(
      normalizeEnvironment({
        id: "e1",
        label: "Studio",
        url: "https://studio.ts.net",
        enabled: true,
        status: "Pairing required",
        phase: "error",
        error: "Pairing required",
        failureKind: "auth",
        detail: "ticket HTTP 401",
        machineSymbol: "macstudio",
      }),
    );
    expect(authDiag.visible).toBe(true);
    expect(authDiag.hops.map((h) => h.result)).toEqual(["ok", "ok", "failed"]);
    expect(authDiag.copyText).toContain("ticket HTTP 401");

    const perms = environmentPermissions({
      authenticated: true,
      scopes: ["orchestration:read", "terminal:operate"],
    });
    expect(perms.authenticated).toBe(true);
    expect(perms.rows.find((r) => r.id === "terminal:read")?.granted).toBe(true);
    expect(perms.rows.find((r) => r.id === "orchestration:operate")?.granted).toBe(false);
  });

  test("DirectSession.threads stays fast for 600 threads, formats lastErrorTime only when errored, and caches unchanged threads", () => {
    const sent: { id: string; tag: string; payload: unknown }[] = [];
    const session = new DirectSession({
      id: "env-perf",
      label: "Studio",
      url: "http://127.0.0.1:3773",
      enabled: true,
      status: "Connecting",
      machineSymbol: "macstudio",
    });
    session.open({
      readyState: 1,
      bufferedAmount: 0,
      send(data) {
        const parsed = JSON.parse(String(data)) as { id?: string; tag?: string; payload?: unknown };
        if (parsed.id && parsed.tag) sent.push({ id: parsed.id, tag: parsed.tag, payload: parsed.payload });
      },
      close() {},
    });
    const configReq = sent.find((entry) => entry.tag === "subscribeServerConfig")!;
    expect(configReq.payload).toMatchObject({
      workspaceSnapshotsOnDemand: true,
      providerCatalogsOnDemand: true,
      usageLimitSources: true,
      usageLimitsCommand: true,
    });

    const shellReq = sent.find((entry) => entry.tag === "orchestration.subscribeShell")!;
    const projects = Array.from({ length: 12 }, (_, i) => ({
      id: `proj-${i}`,
      title: `Project ${i}`,
      workspaceRoot: `/Users/dev/project-${i}`,
      updatedAt: "2026-12-02T16:00:00.000Z",
    }));
    const threads = Array.from({ length: 600 }, (_, i) => ({
      id: `thread-${i}`,
      projectId: `proj-${i % 12}`,
      title: `Thread #${i}`,
      status: i === 0 ? "failed" : "idle",
      ...(i === 0 ? { lastError: "Rate limited", latestRunCompletedAt: "2026-11-08T17:05:00.000Z" } : {}),
      updatedAt: new Date(Date.parse("2026-12-02T16:00:00.000Z") - i * 60_000).toISOString(),
      createdAt: new Date(Date.parse("2026-12-02T15:00:00.000Z") - i * 60_000).toISOString(),
    }));
    session.receive(
      JSON.stringify({
        _tag: "Chunk",
        requestId: shellReq.id,
        values: [{ kind: "snapshot", snapshot: { projects, threads } }],
      }),
    );

    const first = session.threads(Date.parse("2026-12-02T16:05:00.000Z"));
    expect(first).toHaveLength(600);
    const errored = first.find((t) => t.serverThreadId === "thread-0")!;
    const healthy = first.find((t) => t.serverThreadId === "thread-1")!;
    expect(errored.lastError).toBe("Rate limited");
    expect(errored.lastErrorTime).toMatch(/^[A-Z][a-z]{2} \d{1,2} at \d{1,2}:\d{2} [AP]M$/);
    expect(healthy.lastError).toBe("");
    expect(healthy.lastErrorTime).toBe("");

    // Single thread update should reuse static projections for the other 599 threads.
    session.receive(
      JSON.stringify({
        _tag: "Chunk",
        requestId: shellReq.id,
        values: [
          {
            kind: "thread.updated",
            location: "active",
            thread: { ...threads[1], title: "Updated thread #1", updatedAt: "2026-12-02T16:04:00.000Z" },
          },
        ],
      }),
    );
    const start = performance.now();
    const second = session.threads(Date.parse("2026-12-02T16:05:00.000Z"));
    const elapsed = performance.now() - start;
    expect(second.find((t) => t.serverThreadId === "thread-1")?.title).toBe("Updated thread #1");
    expect(elapsed).toBeLessThan(50);
  });

  test("loadEnvironmentState does not read shells-v1.json and nativeCatalog survives send refusal on thread select", async () => {
    const readPaths: string[] = [];
    const writtenPaths: string[] = [];
    const files = new Map<string, string>([
      [
        "app:/data/environments-v1.json",
        JSON.stringify([
          { id: "env-race", label: "Race Mac", url: "https://race.example", enabled: true, machineSymbol: "macmini" },
        ]),
      ],
      [
        "app:/cache/shells-v1.json",
        JSON.stringify({
          version: 1,
          environments: {
            "env-race": {
              projects: [{ id: "p1", title: "Cached Project", workspaceRoot: "/repo" }],
              threads: [{ id: "t1", projectId: "p1", title: "Cached Thread", updatedAt: "2026-12-02T16:00:00.000Z" }],
            },
          },
        }),
      ],
    ]);
    const storage = {
      fs: {
        readFile: async (path: string) => {
          readPaths.push(path);
          const text = files.get(path);
          if (text === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          return new TextEncoder().encode(text).buffer;
        },
        atomicWriteFile: async (path: string, data: Uint8Array) => {
          writtenPaths.push(path);
          files.set(path, new TextDecoder().decode(data));
        },
      },
    } as unknown as Storage;
    const store = {
      get: (key: string) => (key === "t3-environment-tokens" ? JSON.stringify({ "env-race": "tok-race" }) : ""),
      set: () => {},
    } as unknown as Store;

    const envState = await answer("loadEnvironmentState", [], store, storage, null);
    expect(envState.loaded).toBe(true);
    expect(readPaths).toEqual(["app:/data/environments-v1.json"]);

    const cacheState = await answer("loadShellCache", [], store, storage, null);
    expect(cacheState.loaded).toBe(true);
    expect(readPaths).toEqual(["app:/data/environments-v1.json", "app:/cache/shells-v1.json"]);

    // Subsequent loadShellCache calls do not re-read shells-v1.json (drops file watch).
    await answer("loadShellCache", [], store, storage, null);
    expect(readPaths).toEqual(["app:/data/environments-v1.json", "app:/cache/shells-v1.json"]);

    let gen = 0;
    const queuedEvents: Record<string, unknown>[] = [];
    let refuseSend = false;
    let lastShellRequestId = "";
    const native = {
      available: true,
      watch() {},
      later: () => Promise.resolve({}),
      call(request: Record<string, unknown>) {
        if (request.op === "connections.sync") {
          const list = (request.connections as { id: string; generation: number }[]) ?? [];
          const found = list.find((item) => item.id === "env-race");
          if (found) gen = found.generation;
          return { owner: "owner-race", networkOnline: true, events: queuedEvents.splice(0) };
        }
        if (request.op === "connections.send") {
          if (refuseSend) throw new Error("This environment is disconnected.");
          const parsed = JSON.parse(String(request.data)) as { id?: string; tag?: string };
          if (parsed.tag === "orchestration.subscribeShell" && parsed.id) {
            lastShellRequestId = parsed.id;
          }
          return {};
        }
        if (request.op === "connections.close") return {};
        throw new Error(`Unexpected op ${String(request.op)}`);
      },
    };

    // Hydrates cached thread immediately without writing shells-v1.json during loadCatalog.
    const initial = await answer("loadCatalog", ["", "", envState.items, 0], store, storage, native);
    expect(initial.threads.map((t) => t.title)).toEqual(["Cached Thread"]);
    expect(writtenPaths).toEqual([]);

    // Open + configReady (before shell snapshot) projects phase="connected" + hasSyncingEnvironment=true.
    queuedEvents.push(
      { id: "env-race", generation: gen, attempt: 1, type: "open" },
      {
        id: "env-race",
        generation: gen,
        attempt: 1,
        type: "message",
        data: JSON.stringify({
          _tag: "Chunk",
          requestId: "2",
          values: [{ type: "snapshot", config: { environment: { environmentId: "env-race" } } }],
        }),
      },
    );
    const syncing = await answer("loadCatalog", ["", "", envState.items, 0], store, storage, native);
    expect(syncing.environments[0]?.phase).toBe("connected");
    expect(syncing.hasSyncingEnvironment).toBe(true);

    // Selecting a thread while native refuses send (race with socket close) must NEVER fail loadCatalog.
    refuseSend = true;
    const afterRace = await answer("loadCatalog", ["", "env-race:t1", envState.items, 0], store, storage, native);
    expect(afterRace.environments).toHaveLength(1);

    // Live-session loss clears stale error so UI shows clean "Reconnecting..." instead of a failure reason.
    queuedEvents.push({
      id: "env-race",
      generation: gen,
      attempt: 1,
      type: "close",
      reason: "Disconnected. Reconnect to continue.",
      recoverable: true,
      liveLoss: true,
      retryAttempt: 1,
      failureKind: "timeout",
    });
    const reconnecting = await answer("loadCatalog", ["", "", envState.items, 0], store, storage, native);
    expect(reconnecting.environments[0]?.phase).toBe("reconnecting");
    expect(reconnecting.environments[0]?.error).toBe("");

    // Decoupled saveShellCache writes shells-v1.json outside loadCatalog.
    refuseSend = false;
    queuedEvents.push({ id: "env-race", generation: gen, attempt: 2, type: "open" });
    await answer("loadCatalog", ["", "", envState.items, 0], store, storage, native);
    expect(lastShellRequestId).not.toBe("");
    queuedEvents.push({
      id: "env-race",
      generation: gen,
      attempt: 2,
      type: "message",
      data: JSON.stringify({
        _tag: "Chunk",
        requestId: lastShellRequestId,
        values: [{ kind: "snapshot", snapshot: { projects: [], threads: [] } }],
      }),
    });
    const live = await answer("loadCatalog", ["", "", envState.items, 0], store, storage, native);
    expect(writtenPaths).toEqual([]);
    expect(live.shellCacheRevision).toBeGreaterThan(0);
    await answer("saveShellCache", [live.shellCacheRevision], store, storage, native);
    expect(writtenPaths).toEqual(["app:/cache/shells-v1.json"]);
  });

  test("socketUrl sends Expo mobile query parameters and classifies HTTP 426 as unsupported", async () => {
    let status = 200;
    await using server = NodeHttp.createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/.well-known/t3/environment") {
        if (status === 426) {
          res.writeHead(426).end(JSON.stringify({ message: "Upgrade required" }));
          return;
        }
        res.end(JSON.stringify({ environmentId: "env-expo", orchestrationProtocolVersion: 2 }));
        return;
      }
      if (req.url === "/api/auth/websocket-ticket/rpc") {
        res.end(JSON.stringify({ ticket: "expo-ticket" }));
        return;
      }
      res.writeHead(404).end("{}");
    });
    await NodeEvents.once(server.listen(0, "127.0.0.1"), "listening");
    const port = (server.address() as { port: number }).port;
    const env = normalizeEnvironment({
      id: "env-expo",
      label: "Expo Studio",
      url: `http://127.0.0.1:${port}`,
      enabled: true,
      status: "Connecting",
      machineSymbol: "macstudio",
    });

    const ws = new URL(await socketUrl(env, "tok"));
    expect(ws.searchParams.get("wsTicket")).toBe("expo-ticket");
    expect(ws.searchParams.get("orchestrationProtocol")).toBe("2");
    expect(ws.searchParams.get("frameParts")).toBe("1");
    expect(ws.searchParams.get("clientCapabilities")).toBe("settings-secret-references");
    expect(ws.searchParams.get("clientSurface")).toBe("mobile");
    expect(ws.searchParams.get("clientOs")).toBe("ios");
    expect(ws.searchParams.get("connectionMethod")).toBe("direct");

    status = 426;
    await expect(socketUrl(env, "tok")).rejects.toMatchObject({
      recoverable: false,
      failureKind: "unsupported",
    });
  });

  test("corrupt secret store JSON does not fail loadCatalog", async () => {
    const store = { get: () => "{not-valid-json", set: () => {} } as unknown as Store;
    const storage = {
      fs: {
        readFile: async () => {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
      },
    } as unknown as Storage;
    const result = await answer("loadCatalog", ["", "", [], 0], store, storage, null);
    expect(result.environments).toEqual([]);
  });

  test("draftSettings preserves auto and auto-accept-edits defaults and woke threads advance visit watermark", () => {
    const sent: string[] = [];
    const session = new DirectSession(
      normalizeEnvironment({
        id: "env-modes",
        label: "Mac",
        url: "http://127.0.0.1:3773",
        enabled: true,
        status: "Connected",
        machineSymbol: "macmini",
      }),
    );
    session.open({ readyState: 1, bufferedAmount: 0, send: (d) => sent.push(String(d)), close() {} });
    const reqs = sent.map((raw) => JSON.parse(raw) as { id: string; tag: string });
    const shellReq = reqs.find((r) => r.tag === "orchestration.subscribeShell")!;
    const configReq = reqs.find((r) => r.tag === "subscribeServerConfig")!;
    const sendConfig = (defaultRuntimeMode: string) =>
      session.receive(
        JSON.stringify({
          _tag: "Chunk",
          requestId: configReq.id,
          values: [
            {
              type: "snapshot",
              config: {
                capabilities: { threadSnooze: true },
                settings: { defaultRuntimeMode },
                providers: [
                  {
                    provider: "claudeAgent",
                    enabled: true,
                    installed: true,
                    models: [{ slug: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", isCustom: false }],
                  },
                ],
              },
            },
          ],
        }),
      );
    sendConfig("auto");
    expect(session.draftSettings("p1", null).settings("new-task~1").runtimeMode).toBe("auto");
    sendConfig("auto-accept-edits");
    expect(session.draftSettings("p1", null).settings("new-task~2").runtimeMode).toBe("auto-accept-edits");

    session.receive(
      JSON.stringify({
        _tag: "Chunk",
        requestId: shellReq.id,
        values: [
          {
            kind: "snapshot",
            snapshot: {
              projects: [{ id: "p1", title: "App", workspaceRoot: "/repo" }],
              threads: [
                {
                  id: "t-woke",
                  projectId: "p1",
                  title: "Snoozed thread",
                  createdAt: "2026-12-02T10:00:00.000Z",
                  updatedAt: "2026-12-02T10:05:00.000Z",
                  lastVisitedAt: "2026-12-02T10:05:00.000Z",
                  snoozedUntil: "2026-12-02T11:00:00.000Z",
                },
              ],
            },
          },
        ],
      }),
    );
    const wokeRow = session.threads(Date.parse("2026-12-02T11:05:00.000Z")).find((t) => t.serverThreadId === "t-woke")!;
    expect(wokeRow.status).toBe("Woke");
    expect(wokeRow.visit.at).toBe("2026-12-02T11:00:00.000Z");
    expect(wokeRow.visit.watermark).toBe(Date.parse("2026-12-02T11:00:00.000Z"));
    expect(wokeRow.visit.urgent).toBe(true);
  });
});

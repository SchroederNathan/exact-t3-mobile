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
});

import { emptyDraft } from "../drafts";
import { expect, test, spyOn } from "bun:test";
import { answer as sourceAnswer } from "../app";
import type { Answer, NativeModule, Storage, Store } from "../app.contract.d.ts";

test("a scanned pairing link only returns reviewable fields and never contacts the host", async () => {
  const inaccessible = new Proxy({}, { get() { throw new Error("scan must not read or persist credentials"); } });
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(() => { throw new Error("scan must not connect"); });
  const decode = (text: string) => sourceAnswer("decodePairingScan", [text, "route-a"], inaccessible as Store, inaccessible as Storage);
  try {
    expect(await decode("t3code://pair?pairingUrl=http%3A%2F%2Flocalhost%3A8181%2F%23token%3Dfixture")).toEqual({
      route: "route-a", address: "http://localhost:8181", code: "fixture", error: "",
    });
    for (const text of ["", "https://example.test", "unrelated QR code", "file:///tmp/test#token=fixture", "x".repeat(8193)]) {
      expect(await decode(text)).toMatchObject({ route: "route-a", address: "", code: "", error: expect.stringContaining("Invalid pairing QR code") });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally { fetchSpy.mockRestore(); }
});

test("native environments aggregate colliding IDs and keep commands and connection lifetimes scoped", async () => {
  let saved = JSON.stringify(
    ["a", "b"].map((id) => ({
      id,
      label: `Mac ${id}`,
      url: `http://${id}.example`,
      enabled: true,
    })),
  );
  const secrets = new Map([
    ["t3-environment-tokens", JSON.stringify({ a: "token-a", b: "token-b" })],
  ]);
  let readingStore = false;
  const answer: Answer = (...args) => {
    readingStore = true;
    try {
      return sourceAnswer(...args);
    } finally {
      readingStore = false;
    }
  };
  const store = {
    get: (key: string) => {
      if (!readingStore) throw new Error("Read the store before the answer's first await.");
      return secrets.get(key) ?? null;
    },
    set: (key: string, value: string) => {
      if (!readingStore) throw new Error("This continuation has no store.");
      secrets.set(key, value);
    },
  } as Store;
  const createdDirectories: string[] = [];
  const otherFiles = new Map<string, string>();
  const storage = {
    fs: {
      mkdir: async (path: string) => {
        createdDirectories.push(path);
      },
      readFile: async (path: string) => {
        if (path === "app:/data/environments-v1.json") return new TextEncoder().encode(saved).buffer;
        const found = otherFiles.get(path);
        if (found === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        return new TextEncoder().encode(found).buffer;
      },
      atomicWriteFile: async (path: string, data: Uint8Array) => {
        const text = new TextDecoder().decode(data);
        if (path === "app:/data/environments-v1.json") saved = text;
        else otherFiles.set(path, text);
      },
    },
  } as Storage;
  type Connection = { id: string; generation: number; origin: string; token: string };
  let connections: Connection[] = [];
  const events: Record<string, unknown>[] = [];
  const receipts = new Map<string, { finish?: () => void; finished: boolean }>();
  const delayedRegistrations: (() => void)[] = [];
  let delayRegistration = false;
  const sent: {
    environmentId: string;
    generation: number;
    frame: {
      _tag: string;
      id: string;
      requestId?: string;
      tag: string;
      payload: Record<string, unknown>;
    };
  }[] = [];
  const measurements: {
    resolve: (value: Record<string, unknown>) => void;
    reject: (error: Error) => void;
  }[] = [];
  const highlights: { code: string; resolve: (value: Record<string, unknown>) => void }[] = [];
  const native: NativeModule = {
    available: true,
    watch() {},
    later(request) {
      if (request.op === "markdown.measureTable") {
        if (!readingStore)
          throw new Error("Table measurement must be issued before the first await.");
        return new Promise((resolve, reject) => measurements.push({ resolve, reject }));
      }
      if (request.op === "markdown.highlight") {
        if (!readingStore) throw new Error("Highlight work must be issued before the first await.");
        return new Promise((resolve) => highlights.push({ code: String(request.code), resolve }));
      }
      if (request.op !== "connections.wait") throw new Error("Unexpected native.later");
      return new Promise((resolve) => {
        const register = () => {
          const id = String(request.receipt);
          const receipt = receipts.get(id);
          if (receipt?.finished) {
            receipts.delete(id);
            resolve({});
          } else {
            receipts.set(id, { finished: false, finish: () => resolve({}) });
          }
        };
        if (delayRegistration) delayedRegistrations.push(register);
        else register();
      });
    },
    call(request) {
      if (request.op === "connections.finish") {
        const receipt = String(request.receipt);
        const finish = receipts.get(receipt)?.finish;
        if (finish) {
          receipts.delete(receipt);
          finish();
        } else {
          receipts.set(receipt, { finished: true });
        }
        return {};
      }
      if (request.op === "connections.sync") {
        connections = request.connections as Connection[];
        return { events: events.splice(0) };
      }
      if (request.op === "connections.send") {
        const frame = JSON.parse(String(request.data));
        if (
          ["runtime-request.respond", "thread.user-input.dismiss", "run.interrupt"].includes(
            frame.payload?.type,
          ) &&
          !readingStore
        )
          throw new Error("Controls must send before the first await.");
        const connection = connections.find(
          (entry) => entry.id === request.id && entry.generation === request.generation,
        );
        if (!connection) throw new Error("Disconnected");
        sent.push({
          environmentId: connection.id,
          generation: connection.generation,
          frame: JSON.parse(String(request.data)),
        });
        return {};
      }
      if (request.op === "connections.close") return {};
      throw new Error("Unexpected native operation");
    },
  };
  const idleNative: NativeModule = {
    ...native,
    get available() {
      throw new Error("No native answer is active.");
    },
    watch() {
      throw new Error("No native answer is active.");
    },
  };
  expect(await answer("loadToolPanels", ["", "", []], store, storage, idleNative)).toEqual({
    viewKey: "",
    panels: [],
  });
  expect(await answer("loadCodeHighlights", ["", "", 0, []], store, storage, idleNative)).toEqual({
    threadId: "",
    viewKey: "",
    highlights: [],
  });
  expect(await answer("loadTableLayouts", ["", "", 0, []], store, storage, idleNative)).toEqual({
    threadId: "",
    viewKey: "",
    layouts: [],
  });
  expect(await answer("loadLinkedFile", ["", "", "0", "0"], store, storage, idleNative)).toEqual({
    path: "",
    targetLine: "0",
    error: "",
    lines: [],
  });
  using _fetch = spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("Use the native transport"));
  const catalogNative: NativeModule = {
    ...native,
    call(request) {
      if (!readingStore)
        throw new Error("native storage is unavailable during bake or in an unconfigured host");
      return native.call(request);
    },
  };
  let activeThread = "b:t";
  const load = async (selected = "") => {
    const environmentState = await answer("loadEnvironmentState", [], store, storage, native);
    const environments = environmentState.items;
    return answer(
      "loadCatalog",
      [selected, activeThread, environments, 0],
      store,
      storage,
      catalogNative,
    );
  };
  const emit = (id: string, type: string, data = "", reason = "", recoverable = false) => {
    events.push({
      id,
      generation: connections.find((entry) => entry.id === id)?.generation ?? 1,
      type,
      data,
      reason,
      ...(recoverable ? { recoverable: true } : {}),
    });
  };
  const chunk = (id: string, requestId: string, value: object) =>
    emit(
      id,
      "message",
      JSON.stringify({
        _tag: "Chunk",
        requestId,
        values: [value],
      }),
    );
  const reply = (id: string, requestId: string, value: object) =>
    emit(
      id,
      "message",
      JSON.stringify({
        _tag: "Exit",
        requestId,
        exit: { _tag: "Success", value },
      }),
    );
  await load();
  for (const id of ["a", "b"]) {
    emit(id, "open");
    chunk(id, "1", {
      kind: "snapshot",
      snapshot: {
        projects: [{ id: "p", title: `Project ${id}`, workspaceRoot: `/${id}` }],
        threads: [
          { id: "t", title: `Thread ${id}`, projectId: "p", updatedAt: "2026-11-10T00:00:00Z" },
        ],
      },
    });
    chunk(id, "2", {
      type: "snapshot",
      config: {
        environment: {
          capabilities: {
            threadForceStop: true,
            attachmentUploads: true,
            fileAttachments: { maxUploadBytes: 52428800 },
          },
        },
        settings: { favorites: [] },
        providers: [
          {
            instanceId: "provider",
            enabled: true,
            installed: true,
            models: [{ slug: "model" }],
          },
        ],
      },
    });
  }
  const catalog = await load();
  const usageDate = Date.parse("2026-11-10T12:05:00Z");
  const usageFrames = () => sent.filter(({ frame }) => frame.tag === "server.getUsageSummary");
  expect((await answer("loadUsage", [[], "", 30, 0, usageDate], store, storage, idleNative)).hasData).toBe(false);
  _fetch.mockImplementationOnce(async (url, init) => {
    expect(String(url)).toBe("http://b.example/api/auth/session");
    expect(init?.headers).toEqual({ Authorization: "Bearer token-b" });
    return new Response(JSON.stringify({ authenticated: true, permissions: ["orchestration:operate"] }));
  });
  const deniedUsage = await answer("loadUsage", [catalog.environments.filter(({id}) => id === "b"), "", 30, 1, usageDate], store, storage, idleNative);
  expect(deniedUsage.error).toBe("This connection does not have permission to read usage.");
  expect(usageFrames()).toHaveLength(0);
  const initialSubscriptions = sent.filter(
    ({ frame }) => frame.tag === "orchestration.subscribeThread",
  );
  expect(
    initialSubscriptions.map(({ environmentId, frame }) => ({
      environmentId,
      threadId: frame.payload.threadId,
    })),
  ).toEqual([{ environmentId: "b", threadId: "t" }]);
  let bSubscription = initialSubscriptions[0]!.frame.id;
  chunk("b", bSubscription, {
    kind: "snapshot",
    projection: {
      messages: [
        {
          id: "b-message",
          role: "user",
          text: "Opened by a cold link",
          createdAt: "2026-11-10T00:00:00Z",
        },
      ],
    },
  });
  expect(
    (await load()).threads
      .find(({ id }) => id === "b:t")
      ?.rows.flatMap((row) => (row.message ? [row.message] : []))
      .map(({ body }) => body),
  ).toEqual(["Opened by a cold link"]);
  expect(catalog.threads.map(({ id, title }) => ({ id, title }))).toEqual([
    { id: "a:t", title: "Thread a" },
    { id: "b:t", title: "Thread b" },
  ]);
  expect(catalog.projects).toEqual([
    expect.objectContaining({ id: "a:p", title: "Project a", environmentId: "a" }),
    expect.objectContaining({ id: "b:p", title: "Project b", environmentId: "b" }),
  ]);
  chunk("b", bSubscription, {
    kind: "snapshot",
    snapshotSequence: 30,
    projection: {
      turnItems: [
        {
          id: "approval-item",
          type: "approval_request",
          requestId: "request",
          options: [{ decision: "acceptAlways", label: "Always" }],
        },
      ],
      visibleTurnItems: [],
      runtimeRequests: [
        { id: "request", kind: "command", status: "pending", responseCapability: { type: "live" } },
      ],
    },
  });
  const controls = (await load()).threads.find(({ id }) => id === "b:t")!.controls;
  _fetch.mockImplementationOnce(async (url, init) => {
    expect(String(url)).toBe("http://b.example/api/auth/session");
    expect(init?.headers).toEqual({ Authorization: "Bearer token-b" });
    return new Response(
      JSON.stringify({ authenticated: true, permissions: ["orchestration:operate"] }),
    );
  });
  expect(
    await answer("loadControlAccess", ["b", controls.accessKey, 0], store, storage, idleNative),
  ).toEqual({ key: controls.accessKey, allowed: true, error: "" });
  const beforeWrongTarget = sent.length;
  expect(
    await answer(
      "submitControl",
      [
        "b:t",
        controls.accessKey,
        "approve",
        "request",
        '["a","t","request"]',
        "acceptAlways",
        [],
        [],
      ],
      store,
      storage,
      native,
    ),
  ).toEqual({
    ok: false,
    error: "This request belongs to a different thread.",
    key: '["a","t","request"]',
    threadId: "b:t",
    drafts: [],
  });
  expect(sent.length).toBe(beforeWrongTarget);
  const controlPromise = answer(
    "submitControl",
    [
      "b:t",
      controls.accessKey,
      "approve",
      "request",
      '["b","t","request"]',
      "acceptAlways",
      [],
      [],
    ],
    store,
    storage,
    native,
  );
  const controlRequest = sent.findLast(
    (entry) => entry.frame.payload?.type === "runtime-request.respond",
  )!;
  expect(controlRequest.environmentId).toBe("b");
  expect(controlRequest.frame.payload).toEqual({
    type: "runtime-request.respond",
    commandId: expect.any(String),
    threadId: "t",
    requestId: "request",
    decision: "acceptAlways",
  });
  expect(receipts.size).toBe(1);
  activeThread = "a:t";
  await load();
  const aControlSubscription = sent.findLast(
    (entry) => entry.environmentId === "a" && entry.frame.tag === "orchestration.subscribeThread",
  )!.frame.id;
  chunk("a", aControlSubscription, {
    kind: "snapshot",
    projection: {
      runs: [{ id: "run-A", ordinal: 1, status: "waiting" }],
      runtimeRequests: [],
      turnItems: [],
      visibleTurnItems: [],
    },
  });
  const aControls = (await load()).threads.find(({ id }) => id === "a:t")!.controls;
  _fetch.mockImplementationOnce(
    async () =>
      new Response(JSON.stringify({ authenticated: true, permissions: ["orchestration:operate"] })),
  );
  await answer("loadControlAccess", ["a", aControls.accessKey, 0], store, storage, idleNative);
  const stopPromise = answer(
    "stopControl",
    ["a:t", aControls.accessKey, "run-A", "a:t:stop:run-A"],
    store,
    storage,
    native,
  );
  const stopRequest = sent.findLast((entry) => entry.frame.payload?.type === "run.interrupt")!;
  expect(stopRequest.environmentId).toBe("a");
  expect(stopRequest.frame.payload).toEqual({
    type: "run.interrupt",
    commandId: expect.any(String),
    threadId: "t",
    runId: "run-A",
    holdQueue: true,
  });
  expect(receipts.size).toBe(2);
  reply("a", stopRequest.frame.id, { sequence: 1 });
  await load();
  expect(await stopPromise).toEqual({
    ok: true,
    error: "",
    key: "a:t:stop:run-A",
    threadId: "a:t",
    drafts: [],
  });
  expect(receipts.size).toBe(1);
  reply("b", controlRequest.frame.id, { sequence: 31 });
  await load();
  expect(await controlPromise).toEqual({
    ok: true,
    error: "",
    key: '["b","t","request"]',
    threadId: "b:t",
    drafts: [],
  });
  expect(receipts.size).toBe(0);
  chunk("a", aControlSubscription, {
    kind: "event",
    sequence: 2,
    event: {
      threadId: "t",
      type: "turn-item.updated",
      payload: {
        id: "interrupt-A",
        type: "run_interrupt_request",
        runId: "run-A",
        ordinal: 1,
        unresponsiveAt: "2026-11-10T00:00:00Z",
      },
    },
  });
  const forceCatalog = await load();
  expect(
    await answer(
      "loadForceStopAccess",
      ["a:t", aControls.accessKey, true, forceCatalog],
      store,
      storage,
      idleNative,
    ),
  ).toEqual({
    threadId: "a:t",
    accessKey: aControls.accessKey,
    allowed: true,
    pending: false,
  });
  const forceTarget = {
    threadId: "a:t",
    routeId: "route-A",
    accessKey: aControls.accessKey,
    runId: "run-A",
  };
  const forcePromise = answer("forceStopControl", [forceTarget], store, storage, native);
  const forceRequest = sent.findLast(
    (entry) => entry.frame.tag === "orchestration.forceStopThread",
  )!;
  expect(forceRequest.environmentId).toBe("a");
  expect(forceRequest.frame.payload).toEqual({ threadId: "t", runId: "run-A" });
  expect(receipts.size).toBe(1);
  activeThread = "b:t";
  await load();
  reply("a", forceRequest.frame.id, { outcome: "shared", sharedWithThreadIds: ["another-thread"] });
  await load();
  expect(await forcePromise).toEqual({
    target: forceTarget,
    ok: true,
    error: "",
    outcome: "shared",
    sharedWithThreadIds: ["another-thread"],
  });
  expect(receipts.size).toBe(0);
  activeThread = "b:t";
  await load();
  bSubscription = sent.findLast(
    (entry) => entry.environmentId === "b" && entry.frame.tag === "orchestration.subscribeThread",
  )!.frame.id;
  const attachmentAccess = await answer(
    "loadAttachmentAccess",
    ["b:t", controls.accessKey, true],
    store,
    storage,
    native,
  );
  expect(attachmentAccess).toMatchObject({
    threadId: "b:t",
    allowed: true,
    uploads: true,
    maxFileBytes: 52428800,
    origin: "http://b.example",
  });
  const picked = {
    type: "file",
    id: "",
    name: "notes.txt",
    mimeType: "text/plain",
    sizeBytes: 12,
    width: 0,
    height: 0,
    localId: "notes",
    path: "app:/data/composer-attachments/notes/content.txt",
    state: "local",
    attempt: 1,
    error: "",
    insertionRevision: 1,
  };
  const slot = {
    index: 0,
    state: "minting",
    threadId: "b:t",
    draftId: "question-draft",
    localId: picked.localId,
    attempt: 1,
    accessKey: attachmentAccess.accessKey,
    origin: attachmentAccess.origin,
    item: picked,
    attachmentId: "",
    url: "",
    revision: 0,
  };
  const mint = answer("mintAttachment", [slot], store, storage, native);
  const mintRequest = sent.at(-1)!;
  expect(mintRequest).toMatchObject({
    environmentId: "b",
    frame: {
      tag: "attachments.createUploadUrl",
      payload: { type: "file", name: "notes.txt", mimeType: "text/plain", sizeBytes: 12 },
    },
  });
  reply("b", mintRequest.frame.id, {
    attachmentId: "pending-notes",
    relativeUrl: "/api/attachments/upload/signed-ticket",
    expiresAt: "2026-11-11T01:00:00Z",
  });
  await load();
  const minted = await mint;
  expect(minted.error).toBe("");
  expect(minted.slot).toMatchObject({
    origin: "http://b.example",
    attachmentId: "pending-notes",
    url: "http://b.example/api/attachments/upload/signed-ticket",
  });
  expect(receipts.size).toBe(0);
  const transferFetches = _fetch.mock.calls.length;
  for (const changed of [{ accessKey: "previous-session" }, { origin: "http://a.example" }]) {
    expect(
      await answer(
        "uploadAttachment",
        [{ ...minted.slot, ...changed, state: "uploading" }],
        store,
        storage,
        native,
      ),
    ).toMatchObject({
      state: "failed",
      error: "Reconnect and check your attachment upload permission.",
    });
  }
  expect(_fetch.mock.calls.length).toBe(transferFetches);
  _fetch.mockImplementationOnce(async (url, init) => {
    expect(readingStore).toBe(true);
    expect(String(url)).toBe("http://b.example/api/attachments/upload/signed-ticket");
    expect(init).toMatchObject({
      method: "POST",
      headers: { "content-type": "text/plain" },
      exactBodyFrom: picked.path,
      exactUploadProgress: true,
    });
    expect(init?.headers).not.toHaveProperty("authorization");
    return init!.exactStream!({
      type: "load",
      status: 204,
      data: "",
      lastEventId: "",
      coalesced: 0,
    }) as never;
  });
  expect(
    await answer(
      "uploadAttachment",
      [{ ...minted.slot, state: "uploading" }],
      store,
      storage,
      native,
    ),
  ).toEqual({
    threadId: "b:t",
    localId: "notes",
    attempt: 1,
    state: "uploaded",
    progress: 100,
    error: "",
  });
  const verification = answer(
    "verifyAttachment",
    [
      "b:t",
      "question-draft",
      attachmentAccess.accessKey,
      { ...picked, id: "pending-notes", state: "uploaded" },
    ],
    store,
    storage,
    native,
  );
  const verificationRequest = sent.at(-1)!;
  expect(verificationRequest).toMatchObject({
    environmentId: "b",
    frame: {
      tag: "assets.createUrl",
      payload: {
        resource: {
          _tag: "attachment",
          attachmentId: "pending-notes",
          fileName: "notes.txt",
          mimeType: "text/plain",
          disposition: "inline",
        },
      },
    },
  });
  emit(
    "b",
    "message",
    JSON.stringify({
      _tag: "Exit",
      requestId: verificationRequest.frame.id,
      exit: {
        _tag: "Failure",
        cause: [{ _tag: "Fail", error: { _tag: "AssetAttachmentNotFoundError", message: "Gone" } }],
      },
    }),
  );
  await load();
  expect(await verification).toMatchObject({
    state: "missing",
    error: "Gone",
    attachmentId: "pending-notes",
    threadId: "b:t",
    draftId: "question-draft",
  });
  const removing = answer(
    "cleanupAttachment",
    [
      {
        threadId: "b:t",
        accessKey: attachmentAccess.accessKey,
        attachmentId: "pending-notes",
        path: "",
        revision: 1,
      },
    ],
    store,
    storage,
    native,
  );
  const removeRequest = sent.at(-1)!;
  expect(removeRequest).toMatchObject({
    environmentId: "b",
    frame: { tag: "attachments.delete", payload: { attachmentId: "pending-notes" } },
  });
  reply("b", removeRequest.frame.id, {});
  await load();
  expect(await removing).toEqual({ ok: true, error: "" });
  expect(receipts.size).toBe(0);
  const codeSnapshot = async (body: string, streaming = false) => {
    chunk("b", bSubscription, {
      kind: "snapshot",
      projection: { messages: [{ id: "code-message", role: "assistant", text: body, streaming }] },
    });
    return (await load()).threads.find(({ id }) => id === "b:t")!;
  };
  const highlightArgs = (thread: (typeof catalog.threads)[number]) =>
    [
      thread.id,
      thread.toolViewKey,
      thread.markdownRevision,
      [
        {
          threadId: thread.id,
          viewKey: thread.toolViewKey,
          messageId: "code-message",
          blockId: "code-message:block:0",
        },
      ],
    ] as [
      string,
      string,
      number,
      { threadId: string; viewKey: string; messageId: string; blockId: string }[],
    ];
  const pendingCode = await codeSnapshot("```ts\nconst value = 1;", true);
  expect(
    (await answer("loadCodeHighlights", highlightArgs(pendingCode), store, storage, native))
      .highlights,
  ).toEqual([]);
  expect(highlights).toHaveLength(0);
  const closedCode = await codeSnapshot("```ts\nconst value = 1;\n```", true);
  const firstHighlight = answer(
    "loadCodeHighlights",
    highlightArgs(closedCode),
    store,
    storage,
    native,
  );
  const duplicateHighlight = answer(
    "loadCodeHighlights",
    highlightArgs(closedCode),
    store,
    storage,
    native,
  );
  expect(highlights.map(({ code }) => code)).toEqual(["const value = 1;", "const value = 1;"]);
  const changedCode = await codeSnapshot("```ts\nconst value = 2;\n```");
  expect(
    (await answer("loadCodeHighlights", highlightArgs(closedCode), store, storage, native))
      .highlights,
  ).toEqual([]);
  const changedHighlight = answer(
    "loadCodeHighlights",
    highlightArgs(changedCode),
    store,
    storage,
    native,
  );
  expect(highlights.map(({ code }) => code)).toEqual([
    "const value = 1;",
    "const value = 1;",
    "const value = 2;",
  ]);
  highlights[2]!.resolve({ tokens: [{ start: 0, end: 5, kind: 0 }] });
  expect((await changedHighlight).highlights[0]).toMatchObject({
    body: "const value = 2;",
    runs: [
      { text: "const", kind: 0 },
      { text: " value = 2;", kind: -1 },
    ],
  });
  highlights[0]!.resolve({ tokens: [] });
  highlights[1]!.resolve({ tokens: [] });
  expect((await firstHighlight).viewKey).toBe(closedCode.toolViewKey);
  expect((await duplicateHighlight).highlights[0]?.body).toBe("const value = 1;");
  await answer("loadCodeHighlights", highlightArgs(changedCode), store, storage, native);
  expect(highlights).toHaveLength(3);
  const tableThread = await codeSnapshot("| One | Two |\n| --- | --- |\n| wide | cell |");
  const firstTable = answer("loadTableLayouts", highlightArgs(tableThread), store, storage, native);
  const secondTable = answer(
    "loadTableLayouts",
    highlightArgs(tableThread),
    store,
    storage,
    native,
  );
  expect(measurements).toHaveLength(2);
  measurements[0]!.reject(new Error("Superseded"));
  measurements[1]!.resolve({ widths: [120, 240] });
  expect((await firstTable).layouts).toEqual([]);
  expect((await secondTable).layouts).toMatchObject([{ widths: [120, 240] }]);
  await answer("loadTableLayouts", highlightArgs(tableThread), store, storage, native);
  expect(measurements).toHaveLength(2);
  const changedTable = await codeSnapshot("| One | Two |\n| --- | --- |\n| much wider | cell |");
  expect(
    (await answer("loadTableLayouts", highlightArgs(tableThread), store, storage, native)).layouts,
  ).toEqual([]);
  const changedMeasurement = answer(
    "loadTableLayouts",
    highlightArgs(changedTable),
    store,
    storage,
    native,
  );
  expect(measurements).toHaveLength(3);
  measurements[2]!.resolve({ widths: [160, 240] });
  expect((await changedMeasurement).layouts).toMatchObject([{ widths: [160, 240] }]);
  chunk("b", bSubscription, {
    kind: "snapshot",
    projection: {
      messages: [
        {
          id: "b-message",
          role: "user",
          text: "Opened by a cold link",
          createdAt: "2026-11-10T00:00:00Z",
        },
      ],
    },
  });
  await load();
  const initialGenerations = connections.map(({ id, generation }) => ({ id, generation }));
  for (const selected of ["a", "b", ""]) {
    expect((await load(selected)).threads.map(({ id }) => id)).toEqual(["a:t", "b:t"]);
    expect(connections.map(({ id, generation }) => ({ id, generation }))).toEqual(
      initialGenerations,
    );
  }
  expect(sent.filter(({ frame }) => frame.tag === "orchestration.subscribeThread").length).toBe(3);

  activeThread = "a:t";
  const beforeSwitch = sent.length;
  await load();
  expect(
    sent.slice(beforeSwitch).map(({ environmentId, frame }) => ({
      environmentId,
      type: frame._tag,
      threadId: frame.payload?.threadId,
      requestId: frame.requestId,
    })),
  ).toEqual([
    { environmentId: "a", type: "Request", threadId: "t", requestId: undefined },
    { environmentId: "b", type: "Interrupt", threadId: undefined, requestId: bSubscription },
  ]);
  const aSubscription = sent.slice(beforeSwitch).find(({ environmentId }) => environmentId === "a")!
    .frame.id;
  chunk("b", bSubscription, {
    kind: "snapshot",
    projection: {
      messages: [{ id: "stale", role: "user", text: "Stale unsubscribed transcript" }],
    },
  });
  chunk("a", aSubscription, {
    kind: "snapshot",
    projection: {
      messages: [
        {
          id: "a-message",
          role: "user",
          text: "Selected by the route",
          createdAt: "2026-11-10T00:00:00Z",
        },
      ],
    },
  });
  const switched = await load();
  expect(
    switched.threads
      .find(({ id }) => id === "a:t")
      ?.rows.flatMap((row) => (row.message ? [row.message] : []))
      .map(({ body }) => body),
  ).toEqual(["Selected by the route"]);
  expect(
    switched.threads
      .find(({ id }) => id === "b:t")
      ?.rows.flatMap((row) => (row.message ? [row.message] : []))
      .map(({ body }) => body),
  ).toEqual(["Opened by a cold link"]);

  const visiting = answer(
    "visitThread",
    ["b:t", "2026-11-10T01:00:00Z", true],
    store,
    storage,
    native,
  );
  const visit = sent.at(-1)!;
  expect(visit).toMatchObject({
    environmentId: "b",
    frame: {
      tag: "orchestration.dispatchCommand",
      payload: {
        type: "thread.visit",
        threadId: "t",
        visitedAt: "2026-11-10T01:00:00Z",
        opened: true,
      },
    },
  });
  expect(receipts.size).toBe(1);
  reply("b", visit.frame.id, { sequence: 3 });
  await load();
  expect(await visiting).toEqual({ ok: true, error: "" });
  expect(receipts.size).toBe(0);

  const updatingVisit = answer(
    "visitThread",
    ["a:t", "2026-11-10T01:01:00Z", false],
    store,
    storage,
    native,
  );
  const visitUpdate = sent.at(-1)!;
  expect(visitUpdate.environmentId).toBe("a");
  expect(visitUpdate.frame.payload.opened).toBeUndefined();
  emit(
    "a",
    "message",
    JSON.stringify({
      _tag: "Exit",
      requestId: visitUpdate.frame.id,
      exit: { _tag: "Failure", cause: [{ _tag: "Fail", error: { message: "Visit refused." } }] },
    }),
  );
  await load();
  expect(await updatingVisit).toEqual({ ok: false, error: "Visit refused." });
  expect(receipts.size).toBe(0);
  expect(
    await answer(
      "visitThread",
      ["missing:t", "2026-11-10T01:01:00Z", true],
      store,
      storage,
      native,
    ),
  ).toEqual({ ok: false, error: "This environment is disconnected." });

  const historyRow = (id: string, ordinal: number) => ({
    position: ordinal,
    visibility: "local",
    sourceThreadId: "t",
    sourceItemId: id,
    item: { id, threadId: "t", type: "assistant_message", ordinal, text: id, status: "completed" },
  });
  chunk("a", aSubscription, {
    kind: "snapshot",
    snapshotSequence: 20,
    historyCursor: "older/opaque+cursor",
    hasMoreHistory: true,
    latestLocalTurnOrdinal: 10,
    projection: { thread: { id: "t" }, visibleTurnItems: [historyRow("recent", 10)] },
  });
  expect((await load()).threads.find(({ id }) => id === "a:t")?.history).toMatchObject({
    ready: true,
    hasMore: true,
  });
  _fetch.mockResolvedValueOnce(new Response("Unavailable", { status: 503 }));
  expect(await answer("loadEarlierThread", ["a:t"], store, storage, native)).toEqual({
    ok: false,
    error: "Earlier messages could not be loaded (503).",
  });
  expect((await load()).threads.find(({ id }) => id === "a:t")?.history).toMatchObject({
    hasMore: true,
    loading: false,
    error: "Earlier messages could not be loaded (503).",
  });
  const page = Promise.withResolvers<Response>();
  _fetch.mockImplementationOnce(async (input, init) => {
    expect(String(input)).toBe(
      "http://a.example/api/orchestration/threads/t/history?cursor=older%2Fopaque%2Bcursor",
    );
    expect(init?.headers).toEqual({
      Authorization: "Bearer token-a",
      "x-t3-orchestration-protocol": "2",
    });
    return page.promise;
  });
  const loadingHistory = answer("loadEarlierThread", ["a:t"], store, storage, native);
  expect((await load()).threads.find(({ id }) => id === "a:t")?.history).toMatchObject({
    loading: true,
    error: "",
  });
  page.resolve(
    Response.json({ items: [historyRow("earlier", 1)], nextCursor: null, hasMoreHistory: false }),
  );
  expect(await loadingHistory).toEqual({ ok: true, error: "" });
  const withHistory = (await load()).threads.find(({ id }) => id === "a:t");
  expect(
    withHistory?.rows.flatMap((row) => (row.message ? [row.message] : [])).map(({ body }) => body),
  ).toEqual(["earlier", "recent"]);
  expect(withHistory?.history).toMatchObject({ hasMore: false, loading: false, error: "" });
  _fetch.mockClear();
  const afterSwitch = sent.length;
  await load();
  expect(sent.length).toBe(afterSwitch);

  activeThread = "";
  await load();
  expect(
    sent.slice(afterSwitch).map(({ environmentId, frame }) => ({
      environmentId,
      type: frame._tag,
      requestId: frame.requestId,
    })),
  ).toEqual([{ environmentId: "a", type: "Interrupt", requestId: aSubscription }]);
  const afterLeaving = sent.length;
  await load();
  expect(sent.length).toBe(afterLeaving);

  const favoriting = answer(
    "setModelFavorite",
    ["a:t", "provider:model", true],
    store,
    storage,
    native,
  );
  const favorite = sent.at(-1)!;
  expect(favorite).toMatchObject({ environmentId: "a", frame: { tag: "server.updateSettings" } });
  reply("a", favorite.frame.id, { favorites: [{ provider: "provider", model: "model" }] });
  await answer("loadSettings", ["a:t"], store, storage, native);
  expect(events).toEqual([]);
  expect(await favoriting).toEqual({ ok: true, error: "" });
  const sheet = await answer("loadSettings", ["a:t"], store, storage, native);
  expect(sheet.groups[0]?.models[0]?.isFavorite).toBe(true);

  expect(await answer("command", ["open", "b:t", ""], store, storage, native)).toEqual({
    ok: true,
    error: "",
  });
  expect(sent.at(-1)).toMatchObject({
    environmentId: "b",
    frame: { tag: "orchestration.subscribeThread", payload: { threadId: "t" } },
  });
  const prepared = await answer(
    "prepareSend",
    [{ ...emptyDraft("a:t"), text: "hello a" }],
    store,
    storage,
    native,
  );
  expect(prepared.pending).not.toBeNull();
  const sending = answer("sendDraft", ["a:t", prepared.pending!], store, storage, native);
  let sendState = "pending";
  void Promise.resolve(sending).then(() => {
    sendState = "accepted";
  });
  const send = sent.at(-1)!;
  expect(send).toMatchObject({
    environmentId: "a",
    frame: { payload: { type: "message.dispatch", threadId: "t", text: "hello a" } },
  });
  await load();
  expect(sendState).toBe("pending");
  expect(receipts.size).toBe(1);
  reply("a", String(send.frame.id), { sequence: 1 });
  await load();
  expect(await sending).toEqual({
    id: "a:t",
    commandId: prepared.pending!.commandId,
    state: "accepted",
    ok: true,
    error: "",
  });
  expect(receipts.size).toBe(0);

  const rejectedDraft = await answer(
    "prepareSend",
    [{ ...emptyDraft("a:t"), text: "refused" }],
    store,
    storage,
    native,
  );
  const rejected = answer("sendDraft", ["a:t", rejectedDraft.pending!], store, storage, native);
  const rejection = sent.at(-1)!;
  emit(
    "a",
    "message",
    JSON.stringify({
      _tag: "Exit",
      requestId: rejection.frame.id,
      exit: {
        _tag: "Failure",
        cause: [{ _tag: "Fail", error: { message: "Fixture rejected the message." } }],
      },
    }),
  );
  await load();
  expect(await rejected).toEqual({
    id: "a:t",
    commandId: rejectedDraft.pending!.commandId,
    state: "rejected",
    ok: false,
    error: "Fixture rejected the message.",
  });
  expect(receipts.size).toBe(0);

  delayRegistration = true;
  const unsupported = answer("inspectThread", ["b:t", "unsupported", ""], store, storage, native);
  await load();
  expect([...receipts.values()].map(({ finished }) => finished)).toEqual([true]);
  delayedRegistrations.splice(0).forEach((register) => register());
  expect((await unsupported).error).toBe("This inspector is not available.");
  expect(receipts.size).toBe(0);
  delayRegistration = false;

  const inspection = answer("inspectThread", ["b:t", "files", ""], store, storage, native);
  const inspect = sent.at(-1)!;
  expect(inspect).toMatchObject({
    environmentId: "b",
    frame: { tag: "projects.listEntries", payload: { cwd: "/b" } },
  });
  reply("b", String(inspect.frame.id), {
    entries: [
      { path: "file.ts", kind: "file" },
      { path: "src", kind: "directory" },
    ],
    truncated: false,
  });
  await load();
  expect((await inspection).items).toEqual([
    { id: "src", label: "src", detail: "src", kind: "directory" },
    { id: "file.ts", label: "file.ts", detail: "file.ts", kind: "file" },
  ]);

  const nestedInspection = answer("inspectThread", ["b:t", "files", "src"], store, storage, native);
  const nestedInspect = sent.at(-1)!;
  expect(nestedInspect.frame).toMatchObject({
    tag: "projects.listEntries",
    payload: { cwd: "/b", directoryPath: "src" },
  });
  reply("b", String(nestedInspect.frame.id), {
    entries: [{ path: "src/deep", kind: "directory" }, { path: "src/needle.ts", kind: "file" }],
    truncated: false,
  });
  await load();
  expect((await nestedInspection).items).toEqual([
    { id: "src/deep", label: "deep", detail: "src/deep", kind: "directory" },
    { id: "src/needle.ts", label: "needle.ts", detail: "src/needle.ts", kind: "file" },
  ]);

  expect(
    await answer(
      "resolveMarkdownLink",
      ["b:t", "t3-thread://v2/a/t", "source-route"],
      store,
      storage,
      native,
    ),
  ).toMatchObject({ kind: "thread", threadId: "a:t", originRoute: "source-route", error: "" });
  const fileLink = await answer(
    "resolveMarkdownLink",
    ["b:t", "file:///b/My%20File.ts#L2C2", "source-route"],
    store,
    storage,
    native,
  );
  expect(fileLink).toMatchObject({
    kind: "file",
    threadId: "b:t",
    path: "/b/My File.ts",
    line: 2,
    column: 2,
  });
  const preview = answer(
    "loadLinkedFile",
    ["b:t", fileLink.path, "2", "2"],
    store,
    storage,
    native,
  );
  const previewRequest = sent.at(-1)!;
  expect(previewRequest.frame).toMatchObject({
    tag: "projects.readFile",
    payload: { cwd: "/b", relativePath: "/b/My File.ts" },
  });
  reply("b", previewRequest.frame.id, {
    contents: "first\nA😀B\nthird",
    relativePath: fileLink.path,
  });
  await load();
  expect(await preview).toMatchObject({
    targetLine: "2",
    lines: [
      { text: "first", prefix: "first", focus: "", suffix: "" },
      { text: "A😀B", prefix: "A", focus: "😀", suffix: "B" },
      { text: "third", prefix: "third", focus: "", suffix: "" },
    ],
  });

  const launching = answer(
    "sendDraft",
    [
      "new-task~abc-12345678",
      {
        commandId: "launch-b",
        messageId: "message-b",
        revision: 1,
        text: "Created in b",
        attachments: [],
        paths: [],
        selection: JSON.stringify({
          threadId: "new-b",
          runtimeMode: "full-access",
          modelSelection: { instanceId: "codex", model: "gpt-5" },
        }),
        approval: "",
        state: "prepared",
        error: "",
        launch: {
          threadId: "b:new-b",
          projectId: "b:p",
          projectTitle: "Project b",
          title: "Created in b",
          runtimeMode: "full-access",
          interactionMode: "default",
          strategy: "root",
          branch: null,
          baseRef: null,
          worktreePath: null,
          startFromOrigin: false,
        },
      },
    ],
    store,
    storage,
    native,
  );
  const launch = sent.at(-1)!;
  expect(launch).toMatchObject({
    environmentId: "b",
    frame: {
      tag: "orchestration.launchThread",
      payload: { threadId: "new-b", projectId: "p", title: "Created in b", workspaceStrategy: { type: "root" } },
    },
  });
  reply("b", String(launch.frame.id), { threadId: "new-b", resumed: false });
  await load();
  expect(await launching).toEqual({
    id: "new-task~abc-12345678",
    commandId: "launch-b",
    ok: true,
    error: "",
    state: "accepted",
  });

  const oldA = connections.find(({ id }) => id === "a")!;
  await answer("command", ["toggle", "a", "false"], store, storage, native);
  const disabled = await load();
  expect(disabled.threads.map(({ id }) => id)).toEqual(["b:t"]);
  expect(connections.map(({ id, generation }) => ({ id, generation }))).toEqual(
    initialGenerations.filter(({ id }) => id === "b"),
  );
  expect(
    await answer(
      "prepareSend",
      [{ ...emptyDraft("a:t"), text: "must not send" }],
      store,
      storage,
      native,
    ),
  ).toEqual({ id: "a:t", revision: 0, pending: null, error: "This environment is disconnected." });

  await answer("command", ["toggle", "a", "true"], store, storage, native);
  await load();
  expect(connections.find(({ id }) => id === "a")?.generation).not.toBe(oldA.generation);
  events.push({
    id: "a",
    generation: oldA.generation,
    type: "message",
    data: "invalid stale frame",
  });
  const afterStale = await load();
  expect(afterStale.environments.find(({ id }) => id === "a")?.status).toBe("Connecting");
  expect(afterStale.threads.map(({ id }) => id)).toEqual(["b:t"]);

  const beforeRotation = connections.find(({ id }) => id === "a")!.generation;
  secrets.set("t3-environment-tokens", JSON.stringify({ a: "replacement-token", b: "token-b" }));
  await load();
  expect(connections.find(({ id }) => id === "a")!.generation).not.toBe(beforeRotation);
  expect(connections.find(({ id }) => id === "b")!.generation).toBe(
    initialGenerations.find(({ id }) => id === "b")!.generation,
  );

  activeThread = "b:t";
  await load();
  const retainedSubscription = sent.findLast(
    ({ environmentId, frame }) =>
      environmentId === "b" && frame.tag === "orchestration.subscribeThread",
  )!;
  chunk("b", retainedSubscription.frame.id, {
    kind: "snapshot",
    snapshotSequence: 30,
    historyCursor: "older-b",
    hasMoreHistory: true,
    latestLocalTurnOrdinal: 10,
    projection: { thread: { id: "t" }, visibleTurnItems: [historyRow("recent-b", 10)] },
  });
  await load();
  _fetch.mockResolvedValueOnce(
    Response.json({ items: [historyRow("earlier-b", 1)], nextCursor: null, hasMoreHistory: false }),
  );
  expect(await answer("loadEarlierThread", ["b:t"], store, storage, native)).toEqual({
    ok: true,
    error: "",
  });
  _fetch.mockClear();
  const interruptedDraft = await answer(
    "prepareSend",
    [{ ...emptyDraft("b:t"), text: "pending message" }],
    store,
    storage,
    native,
  );
  const interrupted = answer(
    "sendDraft",
    ["b:t", interruptedDraft.pending!],
    store,
    storage,
    native,
  );
  emit("b", "close", "", "Connection lost", true);
  const disconnected = await load();
  expect(await interrupted).toEqual({
    id: "b:t",
    commandId: interruptedDraft.pending!.commandId,
    state: "unknown",
    ok: false,
    error: "Connection lost",
  });
  expect(receipts.size).toBe(0);
  expect(disconnected.environments.find(({ id }) => id === "b")?.status).toBe("Reconnecting");
  const reconnecting = connections.find(({ id }) => id === "b")!.generation;
  await answer("command", ["reconnect", "b", ""], store, storage, native);
  activeThread = "b:t";
  const reconnected = await load();
  expect(connections.find(({ id }) => id === "b")!.generation).not.toBe(reconnecting);
  expect(
    reconnected.threads
      .find(({ id }) => id === "b:t")
      ?.rows.flatMap((row) => (row.message ? [row.message] : []))
      .map(({ body }) => body),
  ).toEqual(["earlier-b", "recent-b"]);
  expect(reconnected.environments.find(({ id }) => id === "b")?.status).toBe("Reconnecting");
  const beforeReopen = sent.length;
  emit("b", "open");
  await load();
  const reopenedConfig = sent
    .slice(beforeReopen)
    .find(({ frame }) => frame.tag === "subscribeServerConfig")!;
  chunk("b", reopenedConfig.frame.id, {
    type: "snapshot",
    config: { threadSnapshotPagination: true, threadResumeCompletionMarker: true },
  });
  await load();
  const resumedSubscriptions = sent
    .slice(beforeReopen)
    .filter(({ frame }) => frame.tag === "orchestration.subscribeThread");
  expect(
    resumedSubscriptions.map(({ environmentId, frame }) => ({ environmentId, ...frame.payload })),
  ).toEqual([
    {
      environmentId: "b",
      threadId: "t",
      afterSequence: 30,
      acceptBoundedSnapshot: true,
      requestCompletionMarker: true,
    },
  ]);
  chunk("b", resumedSubscriptions[0]!.frame.id, {
    kind: "event",
    sequence: 31,
    event: {
      threadId: "t",
      type: "turn-item.updated",
      payload: { ...historyRow("recent-b", 10).item, text: "resumed-b" },
    },
  });
  chunk("b", resumedSubscriptions[0]!.frame.id, { kind: "synchronized" });
  const resumed = (await load()).threads.find(({ id }) => id === "b:t");
  expect(
    resumed?.rows.flatMap((row) => (row.message ? [row.message] : [])).map(({ body }) => body),
  ).toEqual(["earlier-b", "resumed-b"]);
  expect(resumed?.history).toMatchObject({ synchronized: true, hasMore: false });

  chunk("b", reopenedConfig.frame.id, {
    type: "snapshot",
    config: {
      threadSnapshotPagination: true,
      threadResumeCompletionMarker: true,
      environment: { capabilities: { commandOutputStreaming: true } },
    },
  });
  const tool = {
    ...historyRow("command", 11),
    item: {
      id: "command",
      threadId: "t",
      type: "command_execution",
      ordinal: 11,
      input: "bun test",
      outputOmitted: true,
      status: "running",
      updatedAt: "2026-11-10T12:00:00Z",
    },
  };
  chunk("b", resumedSubscriptions[0]!.frame.id, {
    kind: "event",
    sequence: 32,
    event: { threadId: "t", type: "turn-item.updated", payload: tool.item },
  });
  const toolThread = (await load()).threads.find(({ id }) => id === "b:t")!;
  const wanted = [{ rowId: JSON.stringify(["t", "command"]), revision: "live", retry: 1 }];
  const openingTool = answer(
    "loadToolPanels",
    ["b:t", toolThread.toolViewKey, wanted],
    store,
    storage,
    native,
  );
  const stream = sent.at(-1)!;
  expect(stream).toMatchObject({
    environmentId: "b",
    frame: {
      tag: "orchestration.subscribeCommandOutput",
      payload: { threadId: "t", itemId: "command" },
    },
  });
  chunk("b", stream.frame.id, {
    kind: "replace",
    text: "Initial output",
    truncated: false,
    running: true,
  });
  const firstPanels = await answer(
    "loadToolPanels",
    ["b:t", toolThread.toolViewKey, wanted],
    store,
    storage,
    native,
  );
  expect(firstPanels.panels[0]).toMatchObject({ state: "ready", output: "Initial output" });
  expect(await openingTool).toEqual(firstPanels);
  chunk("b", stream.frame.id, {
    kind: "append",
    text: "\nFinished",
    truncated: false,
    running: false,
  });
  expect(
    (
      await answer(
        "loadToolPanels",
        ["b:t", toolThread.toolViewKey, wanted],
        store,
        storage,
        native,
      )
    ).panels[0]?.output,
  ).toBe("Initial output\nFinished");
  expect(await answer("loadToolPanels", ["", "", []], store, storage, native)).toEqual({
    viewKey: "",
    panels: [],
  });
  expect(sent.at(-1)).toMatchObject({
    environmentId: "b",
    frame: { _tag: "Interrupt", requestId: stream.frame.id },
  });
  expect(receipts.size).toBe(0);

  chunk("b", resumedSubscriptions[0]!.frame.id, {
    kind: "event",
    sequence: 33,
    event: {
      threadId: "t",
      type: "turn-item.updated",
      payload: {
        id: "screenshots",
        threadId: "t",
        type: "dynamic_tool",
        ordinal: 12,
        toolName: "mcp__t3_code__device_screenshot",
        input: {},
        status: "completed",
        updatedAt: "2026-11-10T12:00:01Z",
        output: {
          content: [
            { type: "image", mimeType: "image/png", data: "AQID" },
            { type: "image", mimeType: "image/jpeg", data: "AQID" },
          ],
        },
      },
    },
  });
  const screenshotThread = (await load()).threads.find(({ id }) => id === "b:t")!;
  const screenshotRowId = JSON.stringify(["t", "screenshots"]);
  await answer(
    "loadToolPanels",
    [
      "b:t",
      screenshotThread.toolViewKey,
      [{ rowId: screenshotRowId, revision: "2026-11-10T12:00:01Z", retry: 0 }],
    ],
    store,
    storage,
    native,
  );
  const requestsBeforePreview = sent.length;
  const fetchesBeforePreview = _fetch.mock.calls.length;
  const galleryPrepared = await answer(
    "prepareToolImageViewer",
    ["b:t", "route", screenshotRowId, 1],
    store,
    storage,
    native,
  );
  expect(galleryPrepared.viewer).toMatchObject({
    threadId: "b:t",
    routeId: "route",
    selectedIndex: 1,
    imageGallery: true,
    items: [
      { toolImage: { threadId: "t", itemId: "screenshots", index: 0 }, state: "loading", url: "" },
      { toolImage: { threadId: "t", itemId: "screenshots", index: 1 }, state: "loading", url: "" },
    ],
  });
  expect(galleryPrepared.viewer.items[1]!.path).toMatch(/attachment-1\.jpg$/);
  expect(createdDirectories).toContain(
    `app:/cache/attachment-previews/${galleryPrepared.viewer.presentationId}`,
  );
  expect(sent).toHaveLength(requestsBeforePreview);
  expect(_fetch).toHaveBeenCalledTimes(fetchesBeforePreview);
  const selectedImage = {
    presentationId: galleryPrepared.viewer.presentationId,
    threadId: "b:t",
    accessKey: galleryPrepared.viewer.accessKey,
    origin: galleryPrepared.viewer.origin,
    index: 1,
    attempt: 1,
    item: galleryPrepared.viewer.items[1]!,
  };
  const imageUrl = answer("attachmentViewerUrl", [selectedImage], store, storage, native);
  const imageRequest = sent.at(-1)!;
  expect(imageRequest).toMatchObject({
    environmentId: "b",
    frame: {
      tag: "assets.createUrl",
      payload: {
        resource: { _tag: "tool-output-image", threadId: "t", itemId: "screenshots", index: 1 },
      },
    },
  });
  reply("b", imageRequest.frame.id, {
    relativeUrl: "/api/assets/fresh-gallery-image",
    expiresAt: 1794312000000,
  });
  await load();
  const resolvedImage = await imageUrl;
  expect(resolvedImage.work.item.url).toBe("http://b.example/api/assets/fresh-gallery-image");
  expect(_fetch).toHaveBeenCalledTimes(fetchesBeforePreview);
  _fetch.mockImplementationOnce(async (url, init) => {
    expect(url).toBe("http://b.example/api/assets/fresh-gallery-image");
    expect(init?.exactBodyTo).toBe(selectedImage.item.path);
    return new Response("image", { status: 200 });
  });
  expect(
    (await answer("downloadAttachment", [resolvedImage.work], store, storage, native)).work.item
      .state,
  ).toBe("ready");
  expect(galleryPrepared.viewer.items[0]!.state).toBe("loading");
  expect(
    sent
      .filter(({ frame }) => frame.tag === "assets.createUrl")
      .slice(-1)
      .map(({ frame }) => frame.payload),
  ).toEqual([
    { resource: { _tag: "tool-output-image", threadId: "t", itemId: "screenshots", index: 1 } },
  ]);
  await answer("loadToolPanels", ["", "", []], store, storage, native);

  const beforeEdit = connections.map(({ id, generation }) => ({ id, generation }));
  expect(
    await answer(
      "updateEnvironment",
      ["a", " Renamed Mac ", "http://a.example/"],
      store,
      storage,
      native,
    ),
  ).toEqual({ ok: true, error: "" });
  const renamed = await load();
  expect(renamed.environments.find(({ id }) => id === "a")).toMatchObject({
    label: "Renamed Mac",
    url: "http://a.example",
  });
  expect(connections.map(({ id, generation }) => ({ id, generation }))).toEqual(beforeEdit);

  const beforeInvalid = saved;
  expect(
    await answer("updateEnvironment", ["a", " ", "http://changed.example"], store, storage, native),
  ).toEqual({ ok: false, error: "Enter an environment name." });
  expect(saved).toBe(beforeInvalid);
  expect(
    await answer(
      "updateEnvironment",
      ["missing", "Mac", "http://changed.example"],
      store,
      storage,
      native,
    ),
  ).toEqual({ ok: false, error: "This environment is no longer available." });
  expect(saved).toBe(beforeInvalid);

  expect(
    await answer(
      "updateEnvironment",
      ["a", "Renamed Mac", "https://changed.example/"],
      store,
      storage,
      native,
    ),
  ).toEqual({ ok: true, error: "" });
  const moved = await load();
  expect(moved.environments.find(({ id }) => id === "a")).toMatchObject({
    label: "Renamed Mac",
    url: "https://changed.example",
    status: "Connecting",
  });
  expect(connections.find(({ id }) => id === "a")!.generation).not.toBe(
    beforeEdit.find(({ id }) => id === "a")!.generation,
  );
  expect(connections.find(({ id }) => id === "b")!.generation).toBe(
    beforeEdit.find(({ id }) => id === "b")!.generation,
  );

  expect(await answer("command", ["remove", "a", ""], store, storage, native)).toEqual({
    ok: true,
    error: "",
  });
  expect((await load()).environments.map(({ id }) => id)).toEqual(["b"]);
  expect(JSON.parse(secrets.get("t3-environment-tokens")!)).toEqual({ b: "token-b" });
  expect(connections.map(({ id, generation }) => ({ id, generation }))).toEqual(
    beforeEdit.filter(({ id }) => id === "b"),
  );

  const environments = (await answer("loadEnvironmentState", [], store, storage, native)).items;
  const fallback = await answer("loadCatalog", ["b", "b:t", environments, 0], store, storage, null);
  expect(fallback.environments.map(({ id, status }) => ({ id, status }))).toEqual([
    { id: "b", status: "Use the native transport" },
  ]);
});

test("cleaning a preview file also removes its empty presentation directory", async () => {
  const removed: string[] = [];
  const storage = {
    fs: {
      async rm(path: string) {
        removed.push(path);
      },
      async readdir(path: string) {
        return path.endsWith("gallery") ? [] : ["gallery"];
      },
    },
  } as unknown as Storage;
  expect(
    await sourceAnswer(
      "cleanupAttachment",
      [
        {
          threadId: "a:t",
          accessKey: "",
          attachmentId: "",
          path: "app:/cache/attachment-previews/gallery/attachment-0.png",
          revision: -1,
        },
      ],
      {} as Store,
      storage,
      null,
    ),
  ).toEqual({ ok: true, error: "" });
  expect(removed).toEqual([
    "app:/cache/attachment-previews/gallery/attachment-0.png",
    "app:/cache/attachment-previews/gallery",
  ]);
});

test("native sync scopes reconcile, owner, and socket attempt across recovery", async () => {
  const store = {
    get(key: string) {
      return key === "t3-environment-tokens" ? JSON.stringify({ env1: "tok-1" }) : "";
    },
    set() {},
  } as unknown as Store;
  const saved = JSON.stringify([
    { id: "env1", label: "Work Mac", url: "https://work.example", enabled: true },
  ]);
  const storage = {
    fs: {
      async readFile() {
        return new TextEncoder().encode(saved).buffer;
      },
    },
  } as unknown as Storage;

  const syncCalls: { reconcile: unknown; owner: unknown; count: number }[] = [];
  const sends: { attempt: unknown; tag: string }[] = [];
  const closes: { attempt: unknown }[] = [];
  let activeGeneration = 0;
  let activeAttempt = 0;
  const events: Record<string, unknown>[] = [];
  const native: NativeModule = {
    available: true,
    watch() {},
    later() {
      return Promise.resolve({});
    },
    call(request) {
      if (request.op === "connections.sync") {
        const list = (request.connections as { id: string; generation: number }[]) ?? [];
        syncCalls.push({
          reconcile: request.reconcile,
          owner: request.owner,
          count: list.length,
        });
        if (request.reconcile === true) {
          const entry = list.find((item) => item.id === "env1");
          if (entry) activeGeneration = entry.generation;
        }
        return { owner: "owner-native-1", events: events.splice(0) };
      }
      if (request.op === "connections.send") {
        const frame = JSON.parse(String(request.data)) as { _tag: string };
        sends.push({ attempt: request.attempt, tag: frame._tag });
        if (typeof request.attempt === "number" && request.attempt !== activeAttempt) return {};
        return {};
      }
      if (request.op === "connections.close") {
        closes.push({ attempt: request.attempt });
        return {};
      }
      throw new Error(`Unexpected op ${String(request.op)}`);
    },
  };

  const environments = [
    {
      id: "env1",
      label: "Work Mac",
      url: "https://work.example",
      enabled: true,
      status: "Disconnected",
      machineSymbol: "server.rack",
    },
  ];
  await sourceAnswer("loadCatalog", ["", "", environments, 0], store, storage, native);
  expect(syncCalls.at(-1)).toMatchObject({ reconcile: true, count: 1 });
  expect(activeGeneration).toBeGreaterThan(0);

  // Non-catalog watchers drain without reconciling desired connections.
  await sourceAnswer("loadAttachmentAccess", ["env1:t1"], store, storage, native);
  expect(syncCalls.at(-1)).toMatchObject({ reconcile: false, owner: undefined });

  // Next catalog reconcile sends back the host-minted owner token.
  activeAttempt = 1;
  events.push({ id: "env1", generation: activeGeneration, attempt: 1, type: "open" });
  await sourceAnswer("loadCatalog", ["", "", environments, 0], store, storage, native);
  expect(syncCalls.at(-1)).toMatchObject({ reconcile: true, owner: "owner-native-1" });
  expect(sends.some((item) => item.attempt === 1)).toBe(true);

  // A buffered chunk from attempt 1 followed by its recoverable close while native already moved to
  // attempt 2 must not close attempt 2 or drop recovery.
  activeAttempt = 2;
  events.push(
    {
      id: "env1",
      generation: activeGeneration,
      attempt: 1,
      type: "message",
      data: JSON.stringify({ _tag: "Chunk", requestId: "1", values: [] }),
    },
    {
      id: "env1",
      generation: activeGeneration,
      attempt: 1,
      type: "close",
      reason: "Disconnected. Reconnect to continue.",
      recoverable: true,
    },
  );
  const reconnecting = await sourceAnswer(
    "loadCatalog",
    ["", "", environments, 0],
    store,
    storage,
    native,
  );
  expect(reconnecting.environments.find((env) => env.id === "env1")?.status).toBe("Reconnecting");
  expect(closes).toEqual([]);

  // Opening attempt 2 then receiving a stale close from attempt 1 keeps attempt 2 connected.
  events.push(
    { id: "env1", generation: activeGeneration, attempt: 2, type: "open" },
    {
      id: "env1",
      generation: activeGeneration,
      attempt: 1,
      type: "close",
      reason: "Stale close",
      recoverable: false,
    },
  );
  await sourceAnswer("loadCatalog", ["", "", environments, 0], store, storage, native);
  events.push({
    id: "env1",
    generation: activeGeneration,
    attempt: 2,
    type: "message",
    data: JSON.stringify({
      _tag: "Chunk",
      requestId: String(sends.filter((item) => item.attempt === 2 && item.tag === "Request").length ? "4" : "1"),
      values: [{ kind: "snapshot", snapshot: { projects: [], threads: [] } }],
    }),
  });
  const recovered = await sourceAnswer(
    "loadCatalog",
    ["", "", environments, 0],
    store,
    storage,
    native,
  );
  expect(recovered.environments.find((env) => env.id === "env1")?.status).not.toBe("Stale close");
});

test("native preview waiters wake directly on preview replies, skip empty/cached waits, and cancel cleanly", async () => {
  const secret = new Map<string, string>([["t3-environment-tokens", JSON.stringify({ envp: "tok" })]]);
  const store: Store = {
    get: (key) => secret.get(key) ?? null,
    set: (key, value) => {
      secret.set(key, value);
    },
    delete: (key) => {
      secret.delete(key);
    },
  };
  const storage = {
    fs: {
      mkdir: async () => {},
      readFile: async () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      atomicWriteFile: async () => {},
    },
  } as Storage;

  let activeGeneration = 0;
  let eventVersion = 0;
  const events: Record<string, unknown>[] = [];
  const sent: { id: string; tag: string; payload: Record<string, unknown> }[] = [];
  const watched: string[] = [];
  const finishes: { receipt: string; cancel?: boolean }[] = [];
  const waiters = new Map<
    string,
    { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }
  >();
  let waitCalls = 0;

  const native: NativeModule = {
    available: true,
    watch(topic) {
      watched.push(topic);
    },
    call(request) {
      if (request.op === "connections.sync") {
        if (request.reconcile) {
          const list = request.connections as { id: string; generation: number }[];
          activeGeneration = list.find((entry) => entry.id === "envp")?.generation ?? activeGeneration;
        }
        return { events: events.splice(0), networkOnline: true, eventVersion, owner: "owner-preview" };
      }
      if (request.op === "connections.send") {
        const frame = JSON.parse(String(request.data)) as {
          _tag?: string;
          id?: string;
          tag?: string;
          payload?: Record<string, unknown>;
        };
        if (frame._tag === "Request") {
          sent.push({ id: String(frame.id ?? ""), tag: String(frame.tag ?? ""), payload: frame.payload ?? {} });
        }
        return {};
      }
      if (request.op === "connections.finish") {
        const receipt = String(request.receipt);
        finishes.push({ receipt, ...(request.cancel === true ? { cancel: true } : {}) });
        const waiter = waiters.get(receipt);
        if (waiter) {
          waiters.delete(receipt);
          waiter.resolve({});
        }
        return {};
      }
      if (request.op === "connections.close") return {};
      throw new Error(`Unexpected op ${String(request.op)}`);
    },
    later(request) {
      if (request.op !== "connections.wait") throw new Error("Unexpected later op");
      waitCalls++;
      const receipt = String(request.receipt);
      return new Promise((resolve, reject) => {
        waiters.set(receipt, { resolve, reject });
      });
    },
  };

  const environments = [
    {
      id: "envp",
      label: "Preview",
      url: "https://preview.example",
      enabled: true,
      status: "Disconnected",
      machineSymbol: "server.rack",
    },
  ];
  await sourceAnswer("loadCatalog", ["", "envp:t1", environments, 0], store, storage, native);
  events.push({ id: "envp", generation: activeGeneration, attempt: 1, type: "open" });
  await sourceAnswer("loadCatalog", ["", "envp:t1", environments, 0], store, storage, native);

  const shellId = sent.find((item) => item.tag === "orchestration.subscribeShell")!.id;
  const configId = sent.find((item) => item.tag === "subscribeServerConfig")!.id;
  events.push(
    {
      id: "envp",
      generation: activeGeneration,
      attempt: 1,
      type: "message",
      data: JSON.stringify({
        _tag: "Chunk",
        requestId: shellId,
        values: [
          {
            kind: "snapshot",
            snapshot: {
              projects: [{ id: "p1", title: "Proj", workspaceRoot: "/proj" }],
              threads: [{ id: "t1", projectId: "p1", title: "Images" }],
            },
          },
        ],
      }),
    },
    {
      id: "envp",
      generation: activeGeneration,
      attempt: 1,
      type: "message",
      data: JSON.stringify({
        _tag: "Chunk",
        requestId: configId,
        values: [
          {
            type: "snapshot",
            config: {
              environment: { environmentId: "envp" },
              attachments: { maxBytes: 10_000_000 },
              providers: [],
            },
          },
        ],
      }),
    },
  );
  await sourceAnswer("loadCatalog", ["", "envp:t1", environments, 0], store, storage, native);

  const threadSubId = sent.find((item) => item.tag === "orchestration.subscribeThread")!.id;
  events.push({
    id: "envp",
    generation: activeGeneration,
    attempt: 1,
    type: "message",
    data: JSON.stringify({
      _tag: "Chunk",
      requestId: threadSubId,
      values: [
        {
          kind: "snapshot",
          projection: {
            messages: [
              {
                id: "m1",
                role: "user",
                text: "See image",
                createdAt: "2026-11-10T00:00:00Z",
                attachments: [
                  { id: "att-1", type: "image", name: "a.png", mimeType: "image/png", sizeBytes: 120, width: 320, height: 240 },
                  { id: "att-2", type: "image", name: "b.png", mimeType: "image/png", sizeBytes: 120, width: 320, height: 240 },
                ],
              },
            ],
          },
        },
      ],
    }),
  });
  const catalog = await sourceAnswer("loadCatalog", ["", "envp:t1", environments, 0], store, storage, native);
  const viewKey = catalog.threads.find((thread) => thread.id === "envp:t1")!.toolViewKey;

  // Empty demands / empty tool panels skip native.later completely.
  waitCalls = 0;
  watched.length = 0;
  expect(
    (await sourceAnswer("loadAttachmentPreviews", ["envp:t1", viewKey, [], 0, 1000], store, storage, native)).previews,
  ).toEqual([]);
  expect(
    (await sourceAnswer("loadToolPanels", ["envp:t1", viewKey, [], 0, 1000], store, storage, native)).panels,
  ).toEqual([]);
  expect(waitCalls).toBe(0);
  expect(watched).toContain("connections.preview");

  // Pending preview wakes directly via `{ woke: true, eventVersion }` without calling loadCatalog.
  const demand1 = { threadId: "envp:t1", viewKey, messageId: "m1", attachmentId: "att-1", attempt: 0 };
  const previewPromise = sourceAnswer(
    "loadAttachmentPreviews",
    ["envp:t1", viewKey, [demand1], 0, 1000],
    store,
    storage,
    native,
  );
  expect(waitCalls).toBe(1);
  const assetReq1 = sent.findLast((item) => item.tag === "assets.createUrl")!;
  eventVersion++;
  events.push({
    id: "envp",
    generation: activeGeneration,
    attempt: 1,
    type: "message",
    data: JSON.stringify({
      _tag: "Exit",
      requestId: assetReq1.id,
      exit: {
        _tag: "Success",
        value: {
          relativeUrl: "/api/assets/signed/a.png",
          expiresAt: 500_000,
          imageDimensions: { width: 320, height: 240 },
        },
      },
    }),
  });
  for (const [receipt, waiter] of [...waiters]) {
    waiters.delete(receipt);
    waiter.resolve({ woke: true, eventVersion });
  }
  const resolved = await previewPromise;
  expect(resolved.previews).toMatchObject([
    { attachmentId: "att-1", state: "ready", url: "https://preview.example/api/assets/signed/a.png" },
  ]);

  // Cached hit serves synchronously with zero additional native.later calls.
  const cached = await sourceAnswer(
    "loadAttachmentPreviews",
    ["envp:t1", viewKey, [demand1], 0, 2000],
    store,
    storage,
    native,
  );
  expect(cached.previews).toEqual(resolved.previews);
  expect(waitCalls).toBe(1);

  // Cancelled waiter rejects cleanly inside awaitReply and notifies native with cancel: true.
  const demand2 = { threadId: "envp:t1", viewKey, messageId: "m1", attachmentId: "att-2", attempt: 0 };
  finishes.length = 0;
  const cancelledPromise = sourceAnswer(
    "loadAttachmentPreviews",
    ["envp:t1", viewKey, [demand1, demand2], 0, 2000],
    store,
    storage,
    native,
  );
  expect(waitCalls).toBe(2);
  for (const [receipt, waiter] of [...waiters]) {
    waiters.delete(receipt);
    waiter.reject(new Error("the answer was let go before this reply"));
  }
  expect((await cancelledPromise).previews).toEqual([]);
  expect(finishes.some((item) => item.cancel === true)).toBe(true);
});

test("loadHomeList retains hits for the same query without leaking them into a different query", async () => {
  const store = {} as Store;
  const storage = {} as Storage;
  const native = { available: false, call: () => ({}), later: async () => ({}) } as unknown as NativeModule;
  const thread = (id: string, title: string) => ({
    id,
    environmentId: "env-a",
    projectId: "env-a:p1",
    project: "App",
    title,
    branch: "main",
    searchReferences: [],
    searchTerms: [],
    activityAt: 1000,
    listed: true,
    working: false,
    settled: false,
    wakeAt: 0,
    pinRank: -1,
    returnAt: 0,
    activeOrderKey: "",
    sendAt: 0,
    settledAt: 0,
  });
  const threads = [thread("env-a:alpha", "Alpha"), thread("env-a:beta", "Beta")];
  const hit = {
    id: "env-a:beta",
    snippet: "deterministic test conversation",
    source: "assistant",
    messageId: "m1",
    runs: [{ start: 0, text: "deterministic", highlighted: true }],
  };
  const first = await sourceAnswer(
    "loadHomeList",
    [[], [], threads, [], [hit], "", "", "deterministic", false, false, false, true, 25, "", 2000],
    store,
    storage,
    native,
  );
  expect(first.searchRows.map((row: { id: string }) => row.id)).toEqual(["env-a:beta"]);

  const sameQuery = await sourceAnswer(
    "loadHomeList",
    [[], [], threads, [], [], "", "", "deterministic", false, false, false, true, 25, "", 2000],
    store,
    storage,
    native,
  );
  expect(sameQuery.searchRows.map((row: { id: string }) => row.id)).toEqual(["env-a:beta"]);

  const otherQuery = await sourceAnswer(
    "loadHomeList",
    [[], [], threads, [], [], "", "", "Alpha", false, false, false, true, 25, "", 2000],
    store,
    storage,
    native,
  );
  expect(otherQuery.searchRows.map((row: { id: string }) => row.id)).toEqual(["env-a:alpha"]);
});

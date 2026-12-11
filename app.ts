import type { Answer, NativeModule, Result, Sources, Storage, Store } from "./app.contract.d.ts";
import { TableLayouts } from "./table-layout";
import { emptyMergedUsage, mergeEnvironmentUsage, usageWindow } from "./usage";
import { poolLimitReports } from "./limit-pools";
import { pullCounts, pullRow } from "./pull-row";
import { activityEvents, activityTimeline } from "./pull-activity";
import { discussionGrants, discussionPage, discussionPosts, discussionSeeds } from "./pull-discussion";
import { hostFacetChoices, facetSearchRows } from "./pull-facet-search";
import { orderPulls, pullControlMenu, pullFacets } from "./pull-controls";
import { decodePullRoute, providerLink, pullRouteKey } from "./pull-route";
import { ChangedFilePages, filePickerRows } from "./pull-files";
import { pullDiffRows } from "./pull-diff-view";
import { pullListPredicate } from "./pull-search";
import { PullPages } from "./pull-pages";
import { readPullPreferences, writePullPreference } from "./pull-preferences";
import { customSnoozeDeadline, localSnoozeField } from "./snooze";
import { excerptRuns, needsServerMessageSearch } from "./search-excerpt";
import { betweenOrderKey, projectHomeList } from "./home-list";
import { CodeHighlights, codeRuns, type CodeRun } from "./code-highlight";
import { parseFileLink, parseThreadLink, resolveThreadLink } from "./markdown-links";
import { markdownBlocks } from "./markdown";
import { regroupNavigation } from "./navigation";
import { loadDrafts, removeDrafts, saveDraft, restoreDrafts, parseSendSelection, parseLaunch, parseTaskStamp, type Draft } from "./drafts";
import { RpcFailure } from "./attachment-session";
import { mediaSources, writeMediaData } from "./media-sources";
import {
  freezeGallery,
  freezeToolGallery,
  galleryWorkKey,
  GalleryDownloads,
} from "./attachment-gallery";
import {
  PREVIEW_DIRECTORY,
  ATTACHMENT_DIRECTORY,
  ownedAttachmentPath,
  ownedPreviewPath,
  parseDraftAttachment,
  stageAttachments,
  storedReference,
  uploadEvent,
  validateAttachments,
} from "./attachments";
import { ComposerSettings } from "./composer-settings";
import { composerSources } from "./composer-sources";
import { appendComposerAttachmentReferences, bindComposerAttachmentContext, composerImportSources } from "./composer-import";
import { pruneComposerContext } from "./composer-context";
import { loadModelDrafts, saveModelDrafts } from "./model-drafts";
import { isDraftKey, planLaunch } from "./new-task";
import { newTaskSources } from "./new-task-sources";
import { controlKey } from "./thread-controls";
import { questionAttachmentState } from "./question-attachments";
import { ComposerSendScope, parseApprovalSend } from "./approval-send";
import { projectTurnDiff } from "./turn-review";
import { addProjectSources } from "./add-project-sources";
import {
  DirectSession,
  SocketConnectError,
  connectionDiagnosis,
  environmentPermissions,
  normalizeEnvironment,
  rankThreadPins,
  newPinKey,
  normalizeEnvironmentUrl,
  object,
  pair,
  parsePairingAddress,
  readJson,
  socketUrl,
  scopedThreadId,
  string,
  threadIdentity,
  catalogThreadIdentity,
  threadIdFromUrl,
  type Catalog,
  type Environment,
  pullRequestSummary,
} from "./connection";

export const grants =
  "device.camera purpose.camera\n" +
  "device.microphone purpose.microphone\nfs.read app:/data/pull-list-controls-v1.json\nfs.write app:/data/pull-list-controls-v1.json\nfs.read app:/data/new-task-prefs-v1.json\nfs.write app:/data/new-task-prefs-v1.json\nfs.read app:/tmp/picked\nfs.read app:/data/composer-attachments\nfs.write app:/data/composer-attachments\nfs.read app:/cache/attachment-previews\nfs.write app:/cache/attachment-previews\nfs.read app:/cache/shells-v1.json\nfs.write app:/cache/shells-v1.json\nfs.read app:/data/environments-v1.json\nfs.write app:/data/environments-v1.json\nfs.read app:/data/drafts-v1.json\nfs.write app:/data/drafts-v1.json\nfs.read app:/data/model-drafts-v1.json\nfs.write app:/data/model-drafts-v1.json\nsecret.keep t3-environment-tokens\nnet.fetch http:\nnet.fetch https:\nnet.websocket ws:\nnet.websocket wss:";

export const turnBudgets = {
  loadCatalog: 500,
  loadHomeList: 500,
} as const;

const FILE = "app:/data/environments-v1.json";
const SHELL_CACHE_FILE = "app:/cache/shells-v1.json";
const SECRET = "t3-environment-tokens";
const composerSettings = new ComposerSettings();
const composerSendScope = new ComposerSendScope();
const codeHighlights = new CodeHighlights();
const tableLayouts = new TableLayouts();
const galleryDownloads = new GalleryDownloads();
let modelDraftRevision = 0;
let current: DirectSession | undefined;
let attachmentFilesCleaned = false;
let savedEnvironmentsValue: Environment[] | undefined;
let savedEnvironmentsStorage: Storage | undefined;
let nextGeneration = 0;
let nativeNetworkOnline = true;
type CachedShellEntry = { projects: Record<string, unknown>[]; threads: Record<string, unknown>[] };
let shellCacheLoaded = false;
let shellCacheStorage: Storage | undefined;
let shellCacheLoadedRevision = 0;
let shellCacheDirtyRevision = 0;
let shellCacheByEnvironment: Record<string, CachedShellEntry> = {};
const seenShellRevisions = new Map<string, number>();
const savedShellRevisions = new Map<string, number>();

function fileLanguage(path: string): string {
  const extension = path.split(".").at(-1)?.toLowerCase() ?? "";
  return ({
    bash: "bash",
    c: "c",
    css: "css",
    go: "go",
    h: "c",
    html: "html",
    java: "java",
    js: "javascript",
    jsx: "javascript",
    json: "json",
    md: "markdown",
    markdown: "markdown",
    py: "python",
    rs: "rust",
    sh: "bash",
    ts: "typescript",
    tsx: "tsx",
    yaml: "yaml",
    yml: "yaml",
  } as Record<string, string>)[extension] ?? "";
}

function fileLineRuns(body: string, runs: CodeRun[]): CodeRun[][] {
  const lines: CodeRun[][] = [[]];
  const append = (line: CodeRun[], text: string, kind: number) => {
    if (!text) return;
    const previous = line.at(-1);
    if (previous?.kind === kind) previous.text += text;
    else line.push({ id: String(line.length), text, kind });
  };
  for (const run of runs) {
    const parts = run.text.split("\n");
    for (const [index, part] of parts.entries()) {
      append(lines.at(-1)!, part, run.kind);
      if (index < parts.length - 1) lines.push([]);
    }
  }
  while (lines.length < body.split("\n").length) lines.push([]);
  return lines;
}
const connections = new Map<
  string,
  {
    origin: string;
    token: string;
    generation: number;
    attempt?: number;
    session: DirectSession;
    open: boolean;
  }
>();
let nativeOwner = "";
let nativeCatalogSynced = false;

async function removeOwnedAttachmentFile(storage: Storage, path: string) {
  if (!ownedAttachmentPath(path) && !ownedPreviewPath(path)) return;
  await storage.fs.rm(path).catch(() => {});
  if (!ownedPreviewPath(path)) return;
  const directory = path.slice(0, path.lastIndexOf("/"));
  try {
    if ((await storage.fs.readdir(directory)).length === 0) await storage.fs.rm(directory);
  } catch {}
}

async function cleanPreviewDirectories(storage: Storage) {
  try {
    for (const directory of await storage.fs.readdir(PREVIEW_DIRECTORY)) {
      if (!/^[A-Za-z0-9_-]+$/.test(directory)) continue;
      const path = `${PREVIEW_DIRECTORY}${directory}`;
      for (const name of await storage.fs.readdir(path)) {
        const file = `${path}/${name}`;
        if (ownedPreviewPath(file)) await storage.fs.rm(file).catch(() => {});
      }
      try {
        if ((await storage.fs.readdir(path)).length === 0) await storage.fs.rm(path);
      } catch {}
    }
  } catch {}
}

function credentials(store: Store): Record<string, string> {
  try {
    const saved: unknown = JSON.parse(store.get(SECRET) || "{}");
    return Object.fromEntries(
      Object.entries(object(saved)).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch {
    return {};
  }
}

async function loadEnvironments(storage: Storage): Promise<Environment[]> {
  if (savedEnvironmentsStorage === storage && savedEnvironmentsValue !== undefined) {
    return savedEnvironmentsValue;
  }
  return readEnvironments(storage);
}

async function readEnvironments(storage: Storage): Promise<Environment[]> {
  let bytes: ArrayBuffer;
  try {
    bytes = await storage.fs.readFile(FILE);
  } catch (error) {
    if (object(error).code === "ENOENT") {
      savedEnvironmentsStorage = storage;
      savedEnvironmentsValue = [];
      return [];
    }
    throw error;
  }
  const saved: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (!Array.isArray(saved)) throw new Error("The saved environment list could not be read.");
  const items = saved.map((value: unknown) => {
    const environment = object(value);
    if (!string(environment.id) || !string(environment.url))
      throw new Error("A saved environment is missing its address.");
    return normalizeEnvironment({
      id: string(environment.id),
      label: string(environment.label),
      url: string(environment.url),
      enabled: environment.enabled === true,
      status: environment.enabled === true ? "Disconnected" : "Off",
      machineSymbol: string(environment.machineSymbol) || "server.rack",
    });
  });
  savedEnvironmentsStorage = storage;
  savedEnvironmentsValue = items;
  return items;
}

async function saveEnvironments(storage: Storage, environments: Environment[]): Promise<void> {
  const persisted = environments.map((environment) => ({
    id: environment.id,
    label: environment.label,
    url: environment.url,
    enabled: environment.enabled,
    machineSymbol: environment.machineSymbol || "server.rack",
  }));
  await storage.fs.atomicWriteFile(FILE, new TextEncoder().encode(JSON.stringify(persisted)));
  savedEnvironmentsStorage = storage;
  savedEnvironmentsValue = undefined;
}

async function readShellCacheOnce(storage: Storage): Promise<Record<string, CachedShellEntry>> {
  if (shellCacheLoaded && shellCacheStorage === storage) return shellCacheByEnvironment;
  try {
    const bytes = await storage.fs.readFile(SHELL_CACHE_FILE);
    const parsed = object(JSON.parse(new TextDecoder().decode(bytes)));
    const envs = object(parsed.environments);
    const loaded: Record<string, CachedShellEntry> = {};
    for (const [id, value] of Object.entries(envs)) {
      const entry = object(value);
      loaded[id] = {
        projects: Array.isArray(entry.projects) ? entry.projects.map(object) : [],
        threads: Array.isArray(entry.threads) ? entry.threads.map(object) : [],
      };
    }
    shellCacheByEnvironment = loaded;
  } catch {
    shellCacheByEnvironment = {};
  }
  shellCacheStorage = storage;
  shellCacheLoaded = true;
  shellCacheLoadedRevision++;
  return shellCacheByEnvironment;
}

async function writeShellCacheFile(storage: Storage): Promise<void> {
  try {
    const snapshot = JSON.stringify({ version: 1, environments: shellCacheByEnvironment });
    await storage.fs.atomicWriteFile(SHELL_CACHE_FILE, new TextEncoder().encode(snapshot));
  } catch {}
}

function computeShellCacheRevision(sessions: readonly DirectSession[]): number {
  for (const session of sessions) {
    if (!session.shellReady()) continue;
    const rev = session.shellCacheRevisionValue();
    if (seenShellRevisions.get(session.environment.id) !== rev) {
      seenShellRevisions.set(session.environment.id, rev);
      shellCacheDirtyRevision++;
    }
  }
  return shellCacheDirtyRevision;
}

async function flushShellCacheToDisk(storage: Storage, sessions: readonly DirectSession[]): Promise<void> {
  let dirty = false;
  for (const session of sessions) {
    if (!session.shellReady()) continue;
    const rev = session.shellCacheRevisionValue();
    if (savedShellRevisions.get(session.environment.id) === rev) continue;
    const exported = session.exportCachedShell();
    if (!exported) continue;
    savedShellRevisions.set(session.environment.id, exported.revision);
    shellCacheByEnvironment[session.environment.id] = {
      projects: exported.projects,
      threads: exported.threads,
    };
    dirty = true;
  }
  if (dirty) await writeShellCacheFile(storage);
}

async function cleanupRemovedEnvironmentData(storage: Storage, environmentId: string) {
  const existingConnection = connections.get(environmentId);
  if (existingConnection) {
    existingConnection.open = false;
    existingConnection.session.disconnected("Disconnected");
    connections.delete(environmentId);
  }
  if (current?.environment.id === environmentId) {
    current.disconnected("Disconnected");
    current = undefined;
  }
  seenShellRevisions.delete(environmentId);
  savedShellRevisions.delete(environmentId);
  if (environmentId in shellCacheByEnvironment) {
    delete shellCacheByEnvironment[environmentId];
    await writeShellCacheFile(storage);
  }
  // Remove local drafts and model drafts owned by this environment.
  const ownedDraftIds = new Set<string>();
  const encodedPrefix = `${encodeURIComponent(environmentId)}:`;
  const ownedByEnvironment = (draft: Draft) => {
    if (draft.id.startsWith(encodedPrefix) || draft.task?.environmentId === environmentId) return true;
    if (draft.id.startsWith(`composer-edit:${encodedPrefix}`)) return true;
    if (draft.id.startsWith("question:")) {
      const colon = draft.id.indexOf(":", "question:".length);
      if (colon > "question:".length && draft.id.slice(colon + 1).startsWith(encodedPrefix)) return true;
    }
    return false;
  };
  try {
    const removed = await removeDrafts(storage, ownedByEnvironment);
    for (const draft of removed) {
      ownedDraftIds.add(draft.id);
      for (const attachment of draft.attachments) {
        await removeOwnedAttachmentFile(storage, attachment.path);
      }
    }
  } catch {}
  try {
    const saved = await loadModelDrafts(storage);
    const filtered = saved.filter(
      (entry) => !entry.id.startsWith(encodedPrefix) && !ownedDraftIds.has(entry.id),
    );
    if (filtered.length !== saved.length) {
      composerSettings.restore(filtered);
      await saveModelDrafts(storage, filtered);
    }
  } catch {}
}

function sessionFor(environmentId: string): DirectSession {
  const session =
    connections.get(environmentId)?.session ??
    (current?.environment.id === environmentId ? current : undefined);
  if (!session) throw new Error("This environment is disconnected.");
  return session;
}

function sessionScope(value: unknown, scope: string): boolean {
  const session = object(value);
  if (session.authenticated !== true) return false;
  const permissions = Array.isArray(session.permissions) ? session.permissions : undefined;
  const scopes = Array.isArray(session.scopes) ? session.scopes : undefined;
  if (permissions) return permissions.includes(scope);
  if (scopes?.includes(scope)) return true;
  // Older servers only expose orchestration scopes; terminal read inherited
  // from terminal operate is the compatibility behavior used by Expo.
  return scope === "terminal:read" && scopes?.includes("terminal:operate") === true;
}

const rowAuthCache = new Map<string, Record<string, unknown>>();
type HomeSearchHit = { id: string; snippet: string; source: string; messageId: string; runs: ReturnType<typeof excerptRuns> };
let retainedHomeSearch = { query: "", hits: [] as HomeSearchHit[] };

async function authorizeRow(id: string, key: string, store: Store) {
  const identity = threadIdentity(id);
  const session = sessionFor(identity.environmentId);
  const token = credentials(store)[identity.environmentId];
  if (!key || !token || key !== session.controlAccessKey()) throw new Error("Reconnect before updating the thread.");
  const cached = rowAuthCache.get(key);
  if (cached) {
    return { session, threadId: identity.threadId, auth: cached };
  }
  const auth = await readJson(`${session.environment.url}/api/auth/session`, { headers: { Authorization: `Bearer ${token}` } });
  if (session !== sessionFor(identity.environmentId)) throw new Error("The connection changed. Try again.");
  rowAuthCache.set(key, auth);
  if (rowAuthCache.size > 32) {
    const oldest = rowAuthCache.keys().next().value;
    if (oldest) rowAuthCache.delete(oldest);
  }
  return { session, threadId: identity.threadId, auth };
}

let nativeEventVersion = 0;

async function awaitReply<T>(operation: Promise<T>, native?: NativeModule | null): Promise<T> {
  if (!native?.available) return operation;
  operation.catch(() => {});
  let active = true;
  let currentReceipt = crypto.randomUUID();
  let currentWaitState: "pending" | "resolved" | "rejected" = "pending";
  // Exact must own pending native work until the watched transport delivers the protocol reply.
  let currentWaiting = native.later({
    op: "connections.wait",
    receipt: currentReceipt,
    wake: true,
    afterVersion: nativeEventVersion,
  });
  let rejectCancelled: ((error: unknown) => void) | undefined;
  const cancelPromise = new Promise<never>((_resolve, reject) => {
    rejectCancelled = reject;
  });
  cancelPromise.catch(() => {});
  const watchWaiter = (receipt: string, waiting: Promise<Record<string, unknown>>) => {
    waiting.then(
      (reply) => {
        if (currentReceipt !== receipt) return;
        currentWaitState = "resolved";
        if (!active) return;
        const replyRecord =
          reply && typeof reply === "object" ? (reply as Record<string, unknown>) : undefined;
        if (replyRecord?.woke !== true) return;
        if (typeof replyRecord.eventVersion === "number") {
          nativeEventVersion = replyRecord.eventVersion;
        }
        if (!nativeCatalogSynced) return;
        syncNativeConnections(native);
        let flush = Promise.resolve();
        for (let step = 0; step < 8; step++) flush = flush.then(() => undefined);
        flush.then(() => {
          if (!active || currentReceipt !== receipt) return;
          currentReceipt = crypto.randomUUID();
          currentWaitState = "pending";
          currentWaiting = native.later({
            op: "connections.wait",
            receipt: currentReceipt,
            wake: true,
            afterVersion: nativeEventVersion,
          });
          watchWaiter(currentReceipt, currentWaiting);
        });
      },
      (error) => {
        if (currentReceipt !== receipt) return;
        currentWaitState = "rejected";
        try {
          native.call({ op: "connections.finish", receipt, cancel: true });
        } catch {}
        if (active) rejectCancelled?.(error);
      },
    );
  };
  watchWaiter(currentReceipt, currentWaiting);
  try {
    return await Promise.race([operation, cancelPromise]);
  } finally {
    active = false;
    if (currentWaitState === "pending") {
      try {
        native.call({ op: "connections.finish", receipt: currentReceipt });
      } catch {}
      await currentWaiting.catch(() => {});
    }
  }
}

function syncNativeConnections(native: NativeModule, reconcile = false) {
  if (!reconcile && !nativeCatalogSynced) return;
  const result = native.call({
    op: "connections.sync",
    reconcile,
    ...(reconcile ? { owner: nativeOwner } : {}),
    connections: [...connections].map(([id, connection]) => ({
      id,
      generation: connection.generation,
      origin: connection.origin,
      token: connection.token,
    })),
  });
  if (typeof result.networkOnline === "boolean") nativeNetworkOnline = result.networkOnline;
  if (typeof result.eventVersion === "number") nativeEventVersion = result.eventVersion;
  if (reconcile && typeof result.owner === "string" && result.owner) nativeOwner = result.owner;
  const events = Array.isArray(result.events) ? result.events : [];
  for (const value of events) {
    const event = object(value);
    const id = string(event.id);
    const connection = connections.get(id);
    if (!connection || event.generation !== connection.generation) continue;
    const { session, generation } = connection;
    const eventAttempt = typeof event.attempt === "number" ? event.attempt : undefined;
    try {
      if (event.type === "open") {
        connection.attempt = eventAttempt;
        connection.open = true;
        const attempt = eventAttempt;
        session.open({
          get readyState() {
            return connection.open ? 1 : 3;
          },
          bufferedAmount: 0,
          send(data) {
            if (typeof data !== "string") throw new Error("T3 sends JSON text frames.");
            native.call({
              op: "connections.send",
              id,
              generation,
              ...(attempt !== undefined ? { attempt } : {}),
              data,
            });
          },
          close() {
            connection.open = false;
            native.call({
              op: "connections.close",
              id,
              generation,
              ...(attempt !== undefined ? { attempt } : {}),
              recoverable: session.closeRecoverable,
              reason: session.closeReason,
              failureKind: session.closeFailureKind,
            });
          },
        });
      } else if (event.type === "message") {
        if (
          eventAttempt !== undefined &&
          connection.attempt !== undefined &&
          eventAttempt !== connection.attempt
        )
          continue;
        session.receive(string(event.data));
      } else if (event.type === "connecting") {
        if (
          eventAttempt !== undefined &&
          connection.attempt !== undefined &&
          eventAttempt < connection.attempt
        )
          continue;
        const retryAttempt = typeof event.retryAttempt === "number" ? event.retryAttempt : 0;
        const preserveError = event.clearError === true ? "" : session.environment.error;
        session.environment.retryAttempt = retryAttempt;
        session.environment.status = retryAttempt > 0 || preserveError ? "Reconnecting" : "Connecting";
        session.environment.phase = retryAttempt > 0 || preserveError ? "reconnecting" : "connecting";
        session.environment.error = preserveError;
      } else if (event.type === "close" || event.type === "error") {
        if (
          eventAttempt !== undefined &&
          connection.attempt !== undefined &&
          eventAttempt < connection.attempt
        )
          continue;
        connection.open = false;
        const reason = string(event.reason) || "Disconnected";
        const recoverable = event.recoverable === true;
        const failureKind = string(event.failureKind);
        const detail = string(event.detail);
        const retryAttempt = typeof event.retryAttempt === "number" ? event.retryAttempt : 0;
        const liveLoss = event.liveLoss === true;
        const statusText =
          failureKind === "offline"
            ? "You are offline"
            : recoverable
              ? "Reconnecting"
              : reason;
        session.disconnected(reason, statusText, {
          recoverable,
          retryAttempt,
          failureKind,
          detail,
          ...(liveLoss && recoverable ? { error: "" } : {}),
        });
      }
    } catch (error) {
      connection.open = false;
      session.disconnected(
        error instanceof Error ? error.message : "The server sent an invalid response.",
        undefined,
        { recoverable: false, failureKind: "server" },
      );
      const attempt = eventAttempt ?? connection.attempt;
      native.call({
        op: "connections.close",
        id,
        generation,
        ...(attempt !== undefined ? { attempt } : {}),
        recoverable: false,
      });
    }
  }
}

function reconcileModelDrafts() {
  for (const { id } of composerSettings.snapshot()) {
    if (isDraftKey(id)) continue;
    const identity = catalogThreadIdentity(id);
    if (!identity) continue;
    const session =
      connections.get(identity.environmentId)?.session ??
      (current?.environment.id === identity.environmentId ? current : undefined);
    const live = session?.liveSettings(identity.threadId);
    if (composerSettings.reconcile(id, live, live != null)) modelDraftRevision++;
  }
}

function nativeCatalog(
  environments: Environment[],
  tokens: Record<string, string>,
  activeThread: ReturnType<typeof threadIdentity> | undefined,
  now: number,
  native: NativeModule,
): Result<"loadCatalog"> {
  const cachedShells = shellCacheByEnvironment;
  const enabled = environments.filter(
    (environment) => environment.enabled && tokens[environment.id],
  );
  for (const [id, connection] of connections) {
    const environment = enabled.find((entry) => entry.id === id);
    if (!environment || connection.origin !== environment.url || connection.token !== tokens[id]) {
      connection.open = false;
      connection.session.disconnected("Disconnected");
      connections.delete(id);
      seenShellRevisions.delete(id);
      savedShellRevisions.delete(id);
      delete shellCacheByEnvironment[id];
    }
  }
  for (const environment of enabled) {
    if (!connections.has(environment.id)) {
      const session = new DirectSession(environment);
      const cached = cachedShells[environment.id];
      if (cached) session.hydrateCachedShell(cached);
      connections.set(environment.id, {
        origin: environment.url,
        token: tokens[environment.id]!,
        generation: ++nextGeneration,
        session,
        open: false,
      });
    } else {
      const session = connections.get(environment.id)!.session;
      if (!session.hasShellSnapshot()) {
        const cached = cachedShells[environment.id];
        if (cached) session.hydrateCachedShell(cached);
      }
    }
    const session = connections.get(environment.id)!.session;
    session.environment.label = environment.label;
  }
  nativeCatalogSynced = true;
  syncNativeConnections(native, true);
  for (const environment of enabled) {
    const entry = connections.get(environment.id);
    if (!entry) continue;
    try {
      entry.session.select(activeThread?.environmentId === environment.id ? activeThread.threadId : "");
    } catch {
      // A socket may have closed concurrently while switching threads; the next close event recovers it.
      entry.open = false;
    }
  }
  reconcileModelDrafts();
  const activeSessions = [...connections.values()].map(({ session }) => session);
  const projectedEnvironments = environments.map((environment) => {
    if (!environment.enabled)
      return normalizeEnvironment({ ...environment, status: "Off", phase: "available", error: "" });
    if (!tokens[environment.id])
      return normalizeEnvironment({
        ...environment,
        status: "Pairing required",
        phase: "error",
        error: "Pairing required",
        failureKind: "auth",
      });
    const connection = connections.get(environment.id)!;
    const ready = connection.session.configLoaded() || connection.session.shellReady();
    const retryAttempt = connection.session.environment.retryAttempt;
    return {
      ...connection.session.environment,
      ...(connection.open && !ready
        ? {
            status: retryAttempt > 0 ? "Reconnecting" : "Connecting",
            phase: retryAttempt > 0 ? "reconnecting" : "connecting",
          }
        : {}),
    };
  });
  return {
    networkOffline: !nativeNetworkOnline,
    hasLoadedShellSnapshot: activeSessions.some((session) => session.hasShellSnapshot()),
    hasSyncingEnvironment: [...connections.values()].some(
      ({ open, session }) => open && !session.shellReady(),
    ),
    limitProviders: poolLimitReports(
      activeSessions.flatMap((session) => session.subscriptionLimits()),
      now,
    ),
    modelDraftRevision,
    shellCacheRevision: computeShellCacheRevision(activeSessions),
    environments: projectedEnvironments,
    projects: activeSessions.flatMap((session) => session.projectList()),
    threads: rankThreadPins(activeSessions.flatMap((session) => session.threads(now))).sort(
      (left, right) =>
        Number(left.settled) - Number(right.settled) ||
        right.activityAt - left.activityAt ||
        (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
    ),
  };
}

function loadCatalog(
  selectedRaw: string,
  activeThreadId: string,
  environments: Environment[],
  now: number,
  store: Store,
  storage: Storage,
  native?: NativeModule | null,
): Result<"loadCatalog"> | Promise<Result<"loadCatalog">> {
  const selected = selectedRaw.includes("#") ? selectedRaw.slice(0, selectedRaw.indexOf("#")) : selectedRaw;
  const tokens = credentials(store);
  const activeThread = catalogThreadIdentity(activeThreadId);
  if (native?.available) {
    native.watch("connections");
    return nativeCatalog(environments, tokens, activeThread, now, native);
  }
  return loadWebCatalog(selected, activeThread, environments, tokens, now, storage);
}

async function loadWebCatalog(
  selected: string,
  activeThread: ReturnType<typeof threadIdentity> | undefined,
  environments: Environment[],
  tokens: Record<string, string>,
  now: number,
  storage: Storage,
): Promise<Result<"loadCatalog">> {
  const cachedShells = await readShellCacheOnce(storage);
  current?.disconnected("Disconnected");
  current = undefined;
  const environmentId = activeThread?.environmentId || selected;
  const environment = environmentId
    ? environments.find((entry) => entry.id === environmentId && entry.enabled)
    : environments.find((entry) => entry.enabled);
  const webOffline = typeof navigator !== "undefined" && navigator.onLine === false;
  if (!environment) {
    reconcileModelDrafts();
    return {
      networkOffline: webOffline,
      hasLoadedShellSnapshot: false,
      hasSyncingEnvironment: false,
      modelDraftRevision,
      shellCacheRevision: shellCacheDirtyRevision,
      environments: environments.map((entry) => normalizeEnvironment(entry)),
      threads: [],
      projects: [],
      limitProviders: [],
    };
  }
  const token = tokens[environment.id];
  if (!token) {
    reconcileModelDrafts();
    return {
      networkOffline: webOffline,
      hasLoadedShellSnapshot: false,
      hasSyncingEnvironment: false,
      limitProviders: [],
      modelDraftRevision,
      shellCacheRevision: shellCacheDirtyRevision,
      environments: environments.map((entry) =>
        entry.id === environment.id
          ? normalizeEnvironment({
              ...entry,
              status: "Pairing required",
              phase: "error",
              error: "Pairing required",
              failureKind: "auth",
            })
          : normalizeEnvironment(entry),
      ),
      threads: [],
      projects: [],
    };
  }
  const session = new DirectSession(environment);
  const cached = cachedShells[environment.id];
  if (cached) session.hydrateCachedShell(cached);
  current = session;
  if (activeThread?.environmentId === environment.id) session.select(activeThread.threadId);
  const snapshot = (): Result<"loadCatalog"> => {
    reconcileModelDrafts();
    const isSyncing = session.environment.phase === "connected" && !session.shellReady();
    return {
      networkOffline: webOffline,
      hasLoadedShellSnapshot: session.hasShellSnapshot(),
      hasSyncingEnvironment: isSyncing,
      limitProviders: poolLimitReports(session.subscriptionLimits(), now),
      modelDraftRevision,
      shellCacheRevision: computeShellCacheRevision([session]),
      environments: environments.map((entry) =>
        entry.id === environment.id ? { ...session.environment } : normalizeEnvironment(entry),
      ),
      threads: rankThreadPins(session.threads(now)),
      projects: session.projectList(),
    };
  };
  let pendingFrame = "";
  const FRAME_PART_PREFIX = "\u001E";
  try {
    const url = await socketUrl(environment, token);
    return fetch(url, {
      exactStream(event, socket) {
        if (event.type === "open" && socket) {
          pendingFrame = "";
          session.open(socket);
        } else if (event.type === "message") {
          try {
            const raw =
              typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data);
            if (raw.startsWith(FRAME_PART_PREFIX)) {
              pendingFrame += raw.slice(1);
              return snapshot();
            }
            const whole = pendingFrame ? pendingFrame + raw : raw;
            pendingFrame = "";
            if (whole.length <= 128 && whole.includes('"_tag"')) {
              try {
                const parsed = object(JSON.parse(whole));
                if (parsed._tag === "Pong") return snapshot();
                if (parsed._tag === "Ping") {
                  socket?.send?.('{"_tag":"Pong"}');
                  return snapshot();
                }
              } catch {}
            }
            session.receive(whole);
          } catch (error) {
            pendingFrame = "";
            session.disconnected(
              error instanceof Error ? error.message : "The server sent an invalid response.",
              undefined,
              { recoverable: false, failureKind: "server" },
            );
          }
        } else if (event.type === "close" || event.type === "error") {
          pendingFrame = "";
          const reason = event.message || event.reason || "Disconnected";
          const recoverable = session.environment.failureKind !== "mismatch" && session.environment.failureKind !== "unsupported" && session.environment.failureKind !== "auth";
          session.disconnected(reason, recoverable ? "Reconnecting" : reason, {
            recoverable,
            failureKind: webOffline ? "offline" : session.environment.failureKind || "network",
          });
        }
        return snapshot();
      },
    });
  } catch (error) {
    if (error instanceof SocketConnectError) {
      session.disconnected(error.message, error.message, {
        recoverable: error.recoverable,
        failureKind: error.failureKind,
        detail: error.detail,
        phase: error.recoverable
          ? "reconnecting"
          : error.failureKind === "unsupported"
            ? "unsupported"
            : "error",
      });
    } else {
      const message =
        error instanceof Error ? error.message : "Could not connect to the environment.";
      session.disconnected(message, message, {
        recoverable: true,
        failureKind: webOffline ? "offline" : "network",
      });
    }
    return snapshot();
  }
}

function allSessions(): DirectSession[] {
  return [...[...connections.values()].map(({ session }) => session), ...(current ? [current] : [])];
}

const newTask = newTaskSources({
  sessionFor,
  sessions: allSessions,
  sync: syncNativeConnections,
  awaitReply,
  composerSettings,
});

/** A thread's settings come from its shell; a new thread draft's from its project. */
function settingsTarget(id: string, environmentId: string, projectId: string) {
  if (isDraftKey(id)) return { threadId: id, session: newTask.draftHost(id, environmentId, projectId) };
  const identity = threadIdentity(id);
  return { threadId: identity.threadId, session: sessionFor(identity.environmentId) };
}

type PreparedSend = Result<"prepareSend">;
type DispatchMode = "auto" | "queue" | "steer";

function contractDraft(draft: Draft) {
  return {
    ...draft,
    pendingSend: draft.pendingSend
      ? { ...draft.pendingSend, dispatchMode: draft.pendingSend.dispatchMode || "auto" }
      : null,
  };
}

function parsedDraft(draft: Parameters<Sources["prepareSend"]>[0][0]) {
  return {
    ...draft,
    attachments: draft.attachments.map(parseDraftAttachment),
    task: draft.task ? parseTaskStamp(draft.task) : null,
    pendingSend: draft.pendingSend
      ? { ...draft.pendingSend, dispatchMode: draft.pendingSend.dispatchMode || "auto", launch: parseLaunch(draft.pendingSend.launch) }
      : null,
  };
}

/** A new thread draft's send: the launch plan, saved before anything goes on the wire. */
function prepareLaunch(
  draft: Parameters<Sources["prepareSend"]>[0][0],
  view: Parameters<Sources["prepareSend"]>[0][2],
): PreparedSend {
  const refused = (error: string): PreparedSend => ({ id: draft.id, revision: draft.revision, pending: null, error });
  try {
    if (view.key !== draft.id || view.phase !== "ready") throw new Error("This draft is still loading.");
    if (view.sendBlockedReason) throw new Error(view.sendBlockedReason);
    const session = sessionFor(view.environmentId);
    const items = draft.attachments.map(parseDraftAttachment);
    if (!draft.text.trim() && !items.length) throw new Error("Write a message or add an attachment first.");
    if (items.some((item) => item.state !== "uploaded"))
      throw new Error("Wait for attachments to upload, or retry or remove failed attachments.");
    validateAttachments(items, session.attachments.metadata().maxFileBytes, true);
    const host = newTask.draftHost(draft.id, view.environmentId, view.projectId);
    const picked = composerSettings.resolve(draft.id, draft.id, host) ?? host.settings(draft.id).selection;
    const validated = host.validateSettings(draft.id, picked);
    if (!validated.ok || !validated.selection)
      throw new Error(validated.error || "Configure an available model in T3 Code before creating a thread.");
    const threadUuid = crypto.randomUUID();
    const planned = planLaunch(
      {
        text: draft.text.trim(),
        attachments: items,
        mode: view.mode === "worktree" ? "worktree" : "local",
        branch: view.branch || null,
        worktreePath: view.worktreePath || null,
        startFromOrigin: view.startFromOrigin,
        currentCheckoutBranch: view.currentBranch || null,
        projectId: view.projectId,
        projectTitle: view.projectLabel,
        runtimeMode: validated.selection.runtimeMode,
      },
      {
        threadId: scopedThreadId(view.environmentId, threadUuid),
        branchHex8: crypto.randomUUID().replace(/-/g, "").slice(0, 8),
      },
    );
    if (!planned.ok) throw new Error(planned.error);
    return {
      id: draft.id,
      revision: draft.revision,
      pending: {
        commandId: crypto.randomUUID(),
        messageId: crypto.randomUUID(),
        revision: draft.revision + 1,
        text: draft.text.trim(),
        context: pruneComposerContext(draft.text.trim(), bindComposerAttachmentContext(draft.context, items)),
        freshContext: draft.freshContext,
        dispatchMode: "auto",
        attachments: items.map(storedReference),
        paths: items.map((item) => item.path),
        selection: JSON.stringify({ ...validated.selection, threadId: threadUuid }),
        approval: "",
        state: "prepared",
        error: "",
        launch: planned.plan,
      },
      error: "",
    };
  } catch (error) {
    return refused(error instanceof Error ? error.message : "The thread could not be prepared.");
  }
}

const { draftHost: _draftHost, rememberStickyModel, refreshAfterCheckout: _refresh, ...newTaskReads } = newTask;

const addProject = addProjectSources({
  sessionFor,
  sync: syncNativeConnections,
  awaitReply,
  scopes: async (environmentId, store) => {
    const session = sessionFor(environmentId);
    const token = credentials(store)[environmentId];
    if (!token)
      return { operate: false, sourceControlWrite: false, filesystemRead: false, error: "Reconnect to add projects." };
    const response = await readJson(`${session.environment.url}/api/auth/session`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    return {
      operate: sessionScope(response, "orchestration:operate"),
      sourceControlWrite: sessionScope(response, "source-control:write"),
      filesystemRead: sessionScope(response, "filesystem:read"),
      error: null,
    };
  },
});

const pullPages = new WeakMap<DirectSession, PullPages>();

function projectPull(value: unknown, environmentId: string, hostOverride?: string) {
  const raw = object(value);
  const summary = pullRequestSummary(raw);
  const projectId = string(raw.projectId);
  if (!summary.repository || !projectId || summary.number < 1) return [];
  const host = hostOverride ?? string(raw.host);
  return [{ row: pullRow(raw), environmentId, host, routeKey:pullRouteKey(environmentId,projectId,host,summary.repository),
    projectId, number:summary.number, title:summary.title, url:providerLink(summary.url), state:summary.state, isDraft:raw.isDraft === true,
    repository:summary.repository, baseBranch:summary.baseBranch, headBranch:summary.branch, updatedAt:summary.updatedAt, createdAt:string(raw.createdAt), author:summary.author,
    body:string(raw.body) || string(raw.description), additions:Number(raw.additions ?? raw.addedLines ?? 0),
    deletions:Number(raw.deletions ?? raw.deletedLines ?? 0), changedFiles:Number(raw.changedFiles ?? raw.changedFileCount ?? 0) }];
}

async function readPullRequestData<T>(id: string, store: Store, native: NativeModule | null | undefined, read: (session: DirectSession, token: string, auth: Record<string, unknown>) => Promise<T>): Promise<T> {
  const session = sessionFor(id);
  const key = session.controlAccessKey();
  const token = credentials(store)[id];
  const assertCurrent = () => {
    if (!key || !token || key !== session.controlAccessKey() || session !== sessionFor(id) || token !== credentials(store)[id])
      throw new Error("The environment connection changed. Reopen pull requests.");
  };
  assertCurrent();
  const auth = await readJson(`${session.environment.url}/api/auth/session`, { headers: { Authorization: `Bearer ${token}` } });
  assertCurrent();
  if (!sessionScope(auth, "orchestration:read")) throw new Error("This connection cannot read pull requests.");
  const result = await awaitReply(read(session, token, auth), native);
  assertCurrent();
  return result;
}

const filePages = new WeakMap<DirectSession, ChangedFilePages>();

const sources: Sources = {
  writePullDiscussion: async ([matches,key,visit,thread,access,operation,body,resolved],store,_storage,native) => {
    const receipt = {key,visit,operation,body,error:""};
    try {
      const row = matches[0];
      if (matches.length !== 1 || !row || !thread || !access || key !== `${row.routeKey}:${row.number}:${thread}`) throw new Error("Reopen the discussion before making changes.");
      if (operation !== "resolve" && (operation !== "reply" || !body.trim() || body.length > 65536)) throw new Error("Enter a reply of up to 65,536 characters.");
      const ref = {projectId:row.projectId,repository:row.repository,number:row.number,host:row.host,threadId:thread};
      const denied = "This connection cannot change this discussion.";
      await readPullRequestData(row.environmentId,store,native,async (session,_token,auth) => {
        if (session.controlAccessKey() !== access || !sessionScope(auth,"source-control:write")) throw new Error(denied);
        const [detail,activity] = await Promise.all([session.pullRequestDetail(row.projectId,row.repository,row.number,row.host,false),session.pullRequestActivity(row.projectId,row.repository,row.number,row.host,false)]);
        if (["projectId","repository","number","host"].some(field => detail[field] !== undefined && detail[field] !== row[field as keyof typeof row])) throw new Error(denied);
        const grants = discussionGrants(detail,true), threads = discussionSeeds(activity).filter(item=>item.id===thread);
        if (threads.length !== 1 || (operation === "reply" ? !grants.canReply : !grants.canResolve || !threads[0]!.resolutionAllowed)) throw new Error(denied);
        if (operation === "resolve" && threads[0]!.resolved === resolved) throw new Error("The discussion status changed. Check its current status.");
        await readPullRequestData(row.environmentId,store,native,async (current,_currentToken,fresh) => {
          if (current !== session || current.controlAccessKey() !== access || !sessionScope(fresh,"source-control:write")) throw new Error(denied);
          await current.changePullDiscussion(ref, operation === "reply" ? {body} : {resolved});
        });
      });
      return receipt;
    } catch (error) {return {...receipt,error:error instanceof Error ? error.message : "The provider could not complete this action."};}
  },
  mergeDiscussionPosts: ([seeds,extra]) => seeds.length === 1 ? discussionPage(seeds[0]!,extra) : [],
  nextDiscussionPosts: async ([matches,key,thread,cursor],store,_storage,native) => {
    const empty={key,cursor,next:"",posts:[],hidden:0,error:""};
    try {
      const row=matches[0];
      if (matches.length !== 1 || !row || !thread || !cursor || key !== `${row.routeKey}:${row.number}:${thread}`) throw new Error("Reopen the discussion to load replies.");
      const page=await readPullRequestData(row.environmentId,store,native,session=>session.pullThreadComments(row.projectId,row.repository,row.number,row.host,thread,cursor));
      if (!Array.isArray(page.comments) || !(page.nextCursor === null || typeof page.nextCursor === "string")) throw new Error("The environment returned an invalid replies page.");
      return {...empty,next:string(page.nextCursor),posts:discussionPosts(page.comments),hidden:Number.isSafeInteger(page.hiddenCount) && Number(page.hiddenCount)>0 ? Number(page.hiddenCount) : 0};
    } catch(error) {return {...empty,error:error instanceof Error ? error.message : "More replies could not be loaded."};}
  },
  localPullTimeline: ([events,kind,bots,resolved,newest]) => activityTimeline(events,kind,bots,resolved,newest),
  pullFilePickerRows: ([files,folded]) => filePickerRows(files,folded),
  pullDiffRows: ([files,collapsed]) => pullDiffRows(files,collapsed),
  readPullPrefs: async (_args,_store,storage) => {
    try { return {ready:true,items:await readPullPreferences(storage.fs),error:""}; }
    catch { return {ready:true,items:[],error:"Saved pull request filters could not be read."}; }
  },
  writePullPrefs: async ([entry],_store,storage) => {
    try { await writePullPreference(storage.fs,entry); return {ok:true,error:""}; }
    catch { return {ok:false,error:"Pull request filters could not be saved."}; }
  },
  pullControlMenu: ([state,involvement,draft,review,checks,sort,projects,environments,scope,project,count]) => pullControlMenu(state,involvement,draft,review,checks,sort,projects,environments,scope,project,count),
  pullFacets: ([items,labels,author]) => pullFacets(items,labels,author),
  facetSearchRows: ([selected,loaded,hosted,query]) => facetSearchRows(selected,loaded,hosted,query),
  loadFacetOptions: async ([ids,kind,query,project],store,_storage,native) => {
    const scope = project ? threadIdentity(project) : null;
    const replies = await Promise.all(ids.filter(id=>!scope || id===scope.environmentId).map(async id=>{
      try {
        const page = await readPullRequestData(id,store,native,session=>session.pullFilterOptions(kind,query,scope?.threadId));
        return {rows:hostFacetChoices(kind,page),failed:false};
      } catch { return {rows:[],failed:true}; }
    }));
    return {kind,query,rows:replies.flatMap(reply=>reply.rows),failed:replies.some(reply=>reply.failed)};
  },
  orderPulls: ([items,sort]) => orderPulls(items,sort),
  decodePairingScan: ([value, route]) => {
    try {
      if (value.length > 8192 || !/^(https?|wss?|t3code(?:-[a-z0-9]+)*):\/\//i.test(value.trim()))
        throw new Error();
      const { origin, credential } = parsePairingAddress(value, "");
      return { route, address: origin, code: credential, error: "" };
    } catch {
      return { route, address: "", code: "", error: "Invalid pairing QR code. Scan the code from t3 pair or desktop Connections settings." };
    }
  },
  loadEnvironmentDetails: async ([environmentId, status, phase, errorText, retryAttempt, failureKind, detail], store, storage, _native) => {
    const emptyDiagnosis = { visible: false, headline: "", hops: [], steps: [], facts: "", copyText: "" };
    const emptyPermissions = { ready: false, authenticated: false, rows: [], error: "" };
    if (!environmentId) return { environmentId: "", diagnosis: emptyDiagnosis, permissions: emptyPermissions };
    const token = credentials(store)[environmentId] ?? "";
    const environments = await loadEnvironments(storage);
    const saved = environments.find((entry) => entry.id === environmentId);
    if (!saved) return { environmentId, diagnosis: emptyDiagnosis, permissions: emptyPermissions };
    const env = normalizeEnvironment({
      ...saved,
      status,
      phase,
      error: errorText,
      retryAttempt,
      failureKind,
      detail,
    });
    const diagnosis = connectionDiagnosis(env);
    if (!env.enabled || env.phase !== "connected") {
      return { environmentId, diagnosis, permissions: emptyPermissions };
    }
    if (!token) {
      return {
        environmentId,
        diagnosis,
        permissions: { ready: true, authenticated: false, rows: [], error: "Pairing required." },
      };
    }
    try {
      const session = await readJson(`${env.url}/api/auth/session`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      return { environmentId, diagnosis, permissions: environmentPermissions(session) };
    } catch (error) {
      return {
        environmentId,
        diagnosis,
        permissions: {
          ready: true,
          authenticated: false,
          rows: [],
          error: error instanceof Error ? error.message : "Could not check permissions for this environment.",
        },
      };
    }
  },
  searchMessages: async ([environmentId, query, project], _store, _storage, native) => {
    const reply = { query, hits: [], unavailable: false };
    if (!needsServerMessageSearch(query)) return reply;
    try {
      const scope = project && !project.startsWith("repo:") ? threadIdentity(project) : null;
      if (scope && scope.environmentId !== environmentId) return reply;
      const session = sessionFor(environmentId);
      const key = session.controlAccessKey();
      const hits = await awaitReply(session.searchThreadMessages(query, scope?.threadId ?? ""), native);
      return session === sessionFor(environmentId) && key === session.controlAccessKey()
        ? { ...reply, hits: hits.map(hit => ({ ...hit, runs: excerptRuns(hit.snippet, query) })) } : reply;
    } catch {
      return { ...reply, unavailable: true };
    }
  },
  loadHomeList: ([
    environments,
    projects,
    threads,
    drafts,
    hits,
    selectedEnvironment,
    selectedProject,
    query,
    showWorking,
    showSettled,
    showSnoozed,
    workingShelfEnabled,
    settledLimit,
    selectedId,
    projectGroupingOrNow,
    maybeNow,
  ]) => {
    const projectGrouping = typeof projectGroupingOrNow === "string" ? projectGroupingOrNow : "repository";
    const now = typeof projectGroupingOrNow === "number" ? projectGroupingOrNow : maybeNow;
    const trimmed = query.trim();
    if (!trimmed) {
      retainedHomeSearch = { query: "", hits: [] };
    } else if (hits.length > 0) {
      retainedHomeSearch = { query: trimmed, hits };
    }
    const effectiveHits = trimmed
      ? hits.length > 0
        ? hits
        : retainedHomeSearch.query === trimmed
          ? retainedHomeSearch.hits
          : []
      : [];
    const projected = projectHomeList({
      environments,
      projects,
      threads,
      drafts,
      hits: effectiveHits,
      selectedEnvironment,
      selectedProject,
      query,
      showWorking,
      showSettled,
      showSnoozed,
      workingShelfEnabled,
      settledLimit,
      selectedId,
      now,
      projectGrouping,
    });
    const byId = new Map(threads.map((thread) => [thread.id, thread]));
    const hitsById = new Map(effectiveHits.map((hit) => [hit.id, hit]));
    const resolve = (ids: readonly string[]) =>
      ids.flatMap((id) => {
        const thread = byId.get(id);
        return thread ? [thread] : [];
      });
    return {
      ...projected,
      searchRows: projected.searchRows.flatMap((row) => {
        const thread = byId.get(row.id);
        const hit = hitsById.get(row.id);
        return thread
          ? [
              {
                ...row,
                excerptSource: hit?.source ?? "",
                excerptRuns: hit?.runs ?? [],
                thread,
              },
            ]
          : [];
      }),
      activeThreads: resolve(projected.activeIds),
      workingThreads: resolve(projected.workingIds),
      snoozedThreads: resolve(projected.snoozedIds),
      settledThreads: resolve(projected.settledIds),
    };
  },
  ...composerSources({sessionFor, sessions: allSessions, composerSettings, awaitReply}),
  ...composerImportSources({ sessionFor, awaitReply, readableEnvironmentIds: (environmentId) => sessionFor(environmentId).readableComposerEnvironmentIds() }),
  ...mediaSources({ sessionFor, sync: syncNativeConnections, awaitReply }),
  ...newTaskReads,
  ...addProject,
  restoreModelSettings: async (_args, _store, storage) => {
    composerSettings.restore(await loadModelDrafts(storage));
    return { ok: true, error: "" };
  },
  persistModelSettings: async (_args, _store, storage) => {
    await saveModelDrafts(storage, composerSettings.snapshot());
    return { ok: true, error: "" };
  },
  loadSettings: ([id, environmentId, projectId], _store, _storage, native) => {
    if (!id)
      return {
        groups: [],
        options: [],
        selectedModelId: "",
        appliedModelId: "",
        runtimeMode: "",
        runtimeLabel: "",
        runtimeChoices: [],
        saveLabel: "Done",
        error: "",
      };
    native?.watch("connections");
    if (native?.available) syncNativeConnections(native);
    const target = settingsTarget(id, environmentId, projectId);
    return composerSettings.project(id, target.threadId, target.session);
  },
  loadComposerModel: ([id, _revision, _model, environmentId, projectId], _store, _storage, native) => {
    if (!id) return { provider: "", label: "", summary: "" };
    native?.watch("connections");
    if (native?.available) syncNativeConnections(native);
    try {
      const target = settingsTarget(id, environmentId, projectId);
      return composerSettings.summary(id, target.threadId, target.session);
    } catch {
      return { provider: "", label: "", summary: "" };
    }
  },
  beginSettings: ([id, environmentId, projectId]) => {
    const target = settingsTarget(id, environmentId, projectId);
    return composerSettings.begin(id, target.threadId, target.session);
  },
  setModelFavorite: async ([id, modelId, favorite, environmentId], _store, _storage, native) => {
    try {
      const identity = isDraftKey(id) ? { environmentId, threadId: id } : threadIdentity(id);
      return await awaitReply(
        sessionFor(identity.environmentId).setModelFavorite(identity.threadId, modelId, favorite),
        native,
      );
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "The favorite could not be updated.",
      };
    }
  },
  changeSettings: ([id, kind, option, value, environmentId, projectId]) => {
    const target = settingsTarget(id, environmentId, projectId);
    return composerSettings.change(
      id,
      target.threadId,
      target.session,
      kind === "model"
        ? { type: "model", id: option }
        : kind === "runtime"
          ? { type: "runtime", id: value }
          : { type: "option", id: option, value },
    );
  },
  closeSettings: async ([id, save, environmentId, projectId], _store, storage) => {
    const target = settingsTarget(id, environmentId, projectId);
    const result = composerSettings.close(id, target.threadId, target.session, save);
    if (result.ok && save && isDraftKey(id)) await rememberStickyModel(storage, id).catch(() => {});
    return result;
  },
  loadDrafts: async (_args, _store, storage) => {
    const drafts = await loadDrafts(storage);
    const contractDrafts = (values: typeof drafts) => values.map(contractDraft);
    const referenced = new Set(
      drafts.flatMap((draft) => [
        ...draft.attachments.map((item) => item.path),
        ...(draft.pendingSend?.paths ?? []),
      ]),
    );
    try {
      if (attachmentFilesCleaned) return contractDrafts(restoreDrafts(drafts));
      attachmentFilesCleaned = true;
      await cleanPreviewDirectories(storage);
      const directories = await storage.fs.readdir(ATTACHMENT_DIRECTORY);
      for (const directory of directories) {
        if (!/^[A-Za-z0-9_-]+$/.test(directory)) continue;
        for (const name of await storage.fs.readdir(`${ATTACHMENT_DIRECTORY}${directory}`)) {
          const path = `${ATTACHMENT_DIRECTORY}${directory}/${name}`;
          if (ownedAttachmentPath(path) && !referenced.has(path))
            await storage.fs.rm(path).catch(() => {});
        }
      }
    } catch {}
    return contractDrafts(restoreDrafts(drafts));
  },
  saveDraft: async ([draft], _store, storage) => {
    const result = {
      id: draft.id,
      revision: draft.revision,
      commandId: draft.pendingSend?.commandId ?? "",
    };
    try {
      const saved = await saveDraft(storage, draft);
      return {
        id: saved.id,
        revision: saved.revision,
        commandId: saved.pendingSend?.commandId ?? "",
        ok: true,
        error: "",
      };
    } catch (error) {
      return {
        ...result,
        ok: false,
        error: error instanceof Error ? error.message : "The draft could not be saved.",
      };
    }
  },
  loadAttachmentAccess: ([threadId], _store, _storage, native) => {
    native?.watch("connections");
    if (native?.available) syncNativeConnections(native);
    try {
      return {
        threadId,
        ...sessionFor(threadIdentity(threadId).environmentId).attachments.metadata(),
      };
    } catch {
      return {
        threadId,
        accessKey: "",
        origin: "",
        allowed: false,
        uploads: false,
        maxFileBytes: 0,
      };
    }
  },
  attachmentConnections: ([slots], _store, _storage, native) => {
    native?.watch("connections");
    return slots.map((slot) => {
      let valid = false;
      try {
        sessionFor(threadIdentity(slot.threadId).environmentId).attachments.assertAccess(
          slot.accessKey,
          slot.origin,
        );
        valid = true;
      } catch {}
      return { key: `${slot.draftId}:${slot.localId}:${slot.attempt}`, valid };
    });
  },
  insertComposerAttachmentReferences: ([draft, attachments, start, end]) => {
    const items = attachments.map(parseDraftAttachment);
    const result = { id: draft.id, revision: draft.revision, text: draft.text, context: draft.context, cursor: start, attachments, error: "" };
    try {
      return { ...result, ...appendComposerAttachmentReferences(draft.text, draft.context, items, start, end) };
    } catch (error) {
      return { ...result, error: error instanceof Error ? error.message : "The attachment could not be inserted." };
    }
  },
  stagePickedAttachments: async (
    [intent, files, existing, draft, maxFileBytes],
    _store,
    storage,
  ) => ({
    intent,
    ...(await stageAttachments(
      storage,
      files,
      intent.photos,
      maxFileBytes,
      existing.flatMap((entry) => entry.attachments.map(parseDraftAttachment)),
      draft.revision + 1,
    )),
  }),
  mintAttachment: async ([slot], _store, _storage, native) => {
    try {
      const session = sessionFor(threadIdentity(slot.threadId).environmentId);
      const ticket = await awaitReply(
        session.attachments.createUpload(slot.accessKey, parseDraftAttachment(slot.item)),
        native,
      );
      return { slot: { ...slot, ...ticket }, error: "" };
    } catch (error) {
      return {
        slot,
        error: error instanceof Error ? error.message : "The upload could not be started.",
      };
    }
  },
  uploadAttachment: ([slot]) => {
    const idle = { threadId: "", localId: "", attempt: 0, state: "idle", progress: 0, error: "" };
    if (!slot) return idle;
    try {
      sessionFor(threadIdentity(slot.threadId).environmentId).attachments.assertAccess(
        slot.accessKey,
        slot.origin,
      );
      const ticket = { ...slot, path: slot.item.path, mimeType: slot.item.mimeType };
      if (!ownedAttachmentPath(ticket.path))
        throw new Error("This attachment file is no longer available.");
      return fetch(slot.url, {
        method: "POST",
        headers: { "content-type": slot.item.mimeType },
        exactBodyFrom: slot.item.path,
        exactUploadProgress: true,
        exactTimeout: 300000,
        exactStream: (event) => uploadEvent(ticket, event),
      });
    } catch (error) {
      return {
        ...idle,
        threadId: slot.threadId,
        localId: slot.localId,
        attempt: slot.attempt,
        state: "failed",
        error: error instanceof Error ? error.message : "Upload failed.",
      };
    }
  },
  loadQuestionAttachments: ([threadId, controls, saved, edits, answeredKeys]) => {
    const state = questionAttachmentState(threadId, controls, saved.map(parsedDraft), edits.map(parsedDraft), answeredKeys);
    return { ...state, targets: state.targets.map((target) => ({ ...target, draft: contractDraft(target.draft) })), retired: state.retired.map(contractDraft) };
  },
  verifyAttachment: async ([threadId, draftId, accessKey, item], _store, _storage, native) => {
    const result = {
      threadId,
      draftId,
      localId: item.localId,
      attachmentId: item.id,
      attempt: item.attempt,
      accessKey,
    };
    try {
      const session = sessionFor(threadIdentity(threadId).environmentId);
      session.attachments.assertAccess(accessKey);
      await awaitReply(session.attachments.read(item), native);
      return { ...result, state: "ready", error: "" };
    } catch (error) {
      return {
        ...result,
        state:
          error instanceof RpcFailure && error.tag === "AssetAttachmentNotFoundError"
            ? "missing"
            : "error",
        error: error instanceof Error ? error.message : "This attachment could not be checked.",
      };
    }
  },
  cleanupAttachment: async ([item], _store, storage, native) => {
    let deletion: Promise<unknown> | undefined;
    try {
      if (item.attachmentId)
        deletion = awaitReply(
          sessionFor(threadIdentity(item.threadId).environmentId).attachments.remove(
            item.accessKey,
            item.attachmentId,
          ),
          native,
        );
    } catch {}
    if (deletion) await deletion.catch(() => {});
    await removeOwnedAttachmentFile(storage, item.path);
    return { ok: true, error: "" };
  },
  cleanupStagedAttachments: async ([items], _store, storage) => {
    for (const item of items) await removeOwnedAttachmentFile(storage, item.path);
    return { ok: true, error: "" };
  },
  observeComposerSend: ([id, routeId, revision]) => ({
    epoch: composerSendScope.observe(id, routeId, revision),
  }),
  prepareSend: ([draft, _scope, view, requestedDispatchMode]) => {
    if (isDraftKey(draft.id)) return prepareLaunch(draft, view);
    try {
      const identity = threadIdentity(draft.id);
      const session = sessionFor(identity.environmentId);
      const items = draft.attachments.map(parseDraftAttachment);
      if (!draft.text.trim() && !items.length)
        throw new Error("Write a message or add an attachment first.");
      if (items.some((item) => item.state !== "uploaded"))
        throw new Error("Wait for attachments to upload, or retry or remove failed attachments.");
      validateAttachments(items, session.attachments.metadata().maxFileBytes, true);
      const selection = composerSettings.resolve(draft.id, identity.threadId, session);
      const commandId = crypto.randomUUID();
      const approval = session.approvalSend(identity.threadId);
      composerSendScope.prepare(commandId, draft.id, draft.revision + 1);
      const dispatchMode: DispatchMode = requestedDispatchMode === "queue" || requestedDispatchMode === "steer" ? requestedDispatchMode : "auto";
      return {
        id: draft.id,
        revision: draft.revision,
        pending: {
          commandId,
          messageId: crypto.randomUUID(),
          revision: draft.revision + 1,
          text: draft.text.trim(),
          context: pruneComposerContext(draft.text.trim(), bindComposerAttachmentContext(draft.context, items)),
          freshContext: draft.freshContext,
          dispatchMode,
          attachments: items.map(storedReference),
          paths: items.map((item) => item.path),
          selection: selection ? JSON.stringify(selection) : "",
          approval: approval ? JSON.stringify(approval) : "",
          state: "prepared",
          error: "",
          launch: null,
        },
        error: "",
      };
    } catch (error) {
      return {
        id: draft.id,
        revision: draft.revision,
        pending: null,
        error: error instanceof Error ? error.message : "The message could not be prepared.",
      };
    }
  },
  sendDraft: async ([id, snapshot], _store, storage, native) => {
    if (snapshot.launch) {
      try {
        const plan = parseLaunch(snapshot.launch)!;
        const selection = parseSendSelection(snapshot.selection);
        if (!selection) throw new Error("The saved message settings are invalid.");
        const reply = await awaitReply(
          sessionFor(threadIdentity(plan.threadId).environmentId).launchThread(
            plan,
            snapshot,
            selection.modelSelection,
          ),
          native,
        );
        if (reply.ok) {
          composerSettings.forget(id);
          await saveModelDrafts(storage, composerSettings.snapshot()).catch(() => {});
        }
        return { id, commandId: snapshot.commandId, ...reply };
      } catch (error) {
        return {
          id,
          commandId: snapshot.commandId,
          state: "unknown",
          ok: false,
          error: error instanceof Error ? error.message : "Delivery could not be confirmed.",
        };
      }
    }
    try {
      const identity = threadIdentity(id);
      const selection = parseSendSelection(snapshot.selection);
      if (snapshot.selection && !selection)
        throw new Error("The saved message settings are invalid.");
      const reply = await awaitReply(
        sessionFor(identity.environmentId).send(
          identity.threadId,
          snapshot.text,
          snapshot.commandId,
          snapshot.messageId,
          selection,
          snapshot.attachments,
          snapshot.state === "unknown",
          {
            approval: parseApprovalSend(snapshot.approval),
            context: snapshot.context,
            freshContext: snapshot.freshContext,
            followUp: snapshot.dispatchMode === "queue" || snapshot.dispatchMode === "steer" ? snapshot.dispatchMode : "auto",
            isCurrent: composerSendScope.take(
              snapshot.commandId,
              id,
              snapshot.revision,
              snapshot.state === "unknown",
            ),
          },
        ),
        native,
      );
      return { id, commandId: snapshot.commandId, ...reply };
    } catch (error) {
      return {
        id,
        commandId: snapshot.commandId,
        state: "unknown",
        ok: false,
        error:
          error instanceof Error
            ? error.message
            : "Delivery could not be confirmed. Retry this message.",
      };
    }
  },
  loadAttachmentPreviews: async ([id, viewKey, refs, _retry, now], _store, _storage, native) => {
    native?.watch("connections");
    native?.watch("connections.preview");
    if (native?.available) syncNativeConnections(native);
    if (!id) {
      for (const connection of connections.values()) connection.session.attachments.clear();
      current?.attachments.clear();
      return { threadId: id, viewKey, previews: [] };
    }
    const scoped = refs.filter((ref) => ref.threadId === id && ref.viewKey === viewKey);
    if (scoped.length === 0) return { threadId: id, viewKey, previews: [] };
    try {
      const identity = threadIdentity(id);
      const attachments = sessionFor(identity.environmentId).attachments;
      const cached = attachments.peekPreviews(identity.threadId, viewKey, scoped, now);
      if (cached) return { ...cached, threadId: id };
      const batch = await awaitReply(
        attachments.previews(identity.threadId, viewKey, scoped, now),
        native,
      );
      return { ...batch, threadId: id };
    } catch {
      return { threadId: id, viewKey, previews: [] };
    }
  },
  prepareAttachmentViewer: async ([threadId, routeId, selected, candidates], _store, storage) => {
    const presentationId = crypto.randomUUID();
    const gallery = freezeGallery(presentationId, selected, candidates);
    const remote = gallery.items.some((item) => !item.localPath);
    const metadata = remote
      ? sessionFor(threadIdentity(threadId).environmentId).attachments.metadata()
      : { accessKey: "", origin: "" };
    if (remote && !metadata.accessKey) throw new Error("This environment is disconnected.");
    if (remote) await storage.fs.mkdir(`${PREVIEW_DIRECTORY}${presentationId}`);
    return {
      viewer: {
        presentationId,
        threadId,
        routeId,
        accessKey: metadata.accessKey,
        origin: metadata.origin,
        ...gallery,
        state: "loading",
        error: "",
      },
    };
  },
  prepareToolImageViewer: async ([threadId, routeId, rowId, selectedIndex], _store, storage) => {
    const identity = threadIdentity(threadId);
    const session = sessionFor(identity.environmentId);
    const source = session.toolImages(identity.threadId, rowId);
    if (!source) throw new Error("This tool image is unavailable.");
    const metadata = session.attachments.metadata();
    if (!metadata.accessKey) throw new Error("This environment is disconnected.");
    const presentationId = crypto.randomUUID();
    const gallery = freezeToolGallery(presentationId, rowId, selectedIndex, source);
    await storage.fs.mkdir(`${PREVIEW_DIRECTORY}${presentationId}`);
    return {
      viewer: {
        presentationId,
        threadId,
        routeId,
        accessKey: metadata.accessKey,
        origin: metadata.origin,
        ...gallery,
        state: "loading",
        error: "",
      },
    };
  },
  loadGallerySelection: ([viewer], _store, _storage, native) => {
    if (!viewer) return { presentationId: "", selectedIndex: -1, valid: true };
    native?.watch("attachment-preview");
    native?.watch("connections");
    let valid = true;
    if (viewer.accessKey) {
      try {
        const metadata = sessionFor(
          threadIdentity(viewer.threadId).environmentId,
        ).attachments.metadata();
        valid = metadata.accessKey === viewer.accessKey && metadata.origin === viewer.origin;
      } catch {
        valid = false;
      }
    }
    const selection = native?.available
      ? object(native.call({ op: "attachments.selection", presentationId: viewer.presentationId }))
      : {};
    const index = selection.selectedIndex;
    return {
      presentationId: viewer.presentationId,
      selectedIndex:
        typeof index === "number" &&
        Number.isInteger(index) &&
        index >= 0 &&
        index < viewer.items.length
          ? index
          : viewer.selectedIndex,
      valid,
    };
  },
  attachmentViewerUrl: async ([work], _store, _storage, native) => {
    try {
      const session = sessionFor(threadIdentity(work.threadId).environmentId);
      const metadata = session.attachments.metadata();
      if (metadata.accessKey !== work.accessKey || metadata.origin !== work.origin)
        throw new Error("The attachment connection changed.");
      if (work.item.directUrl)
        return { work: { ...work, item: { ...work.item, url: work.item.directUrl } } };
      const result = await awaitReply(
        work.item.mediaFile
          ? session.attachments.readMediaFile(work.item.mediaFile, galleryWorkKey(work))
          : work.item.toolImage
            ? session.attachments.readToolImage(work.item.toolImage, galleryWorkKey(work))
            : session.attachments.read(work.item.item, galleryWorkKey(work)),
        native,
      );
      return { work: { ...work, item: { ...work.item, url: result.url } } };
    } catch (error) {
      return {
        work: {
          ...work,
          item: {
            ...work.item,
            state: "error",
            error: error instanceof Error ? error.message : "This attachment could not be opened.",
          },
        },
      };
    }
  },
  downloadAttachment: ([work], _store, storage) => {
    try {
      const metadata = sessionFor(
        threadIdentity(work.threadId).environmentId,
      ).attachments.metadata();
      if (metadata.accessKey !== work.accessKey || metadata.origin !== work.origin)
        throw new Error("The attachment connection changed.");
      if (work.item.url.startsWith("data:")) return writeMediaData(work, storage);
      return galleryDownloads.download(work);
    } catch (error) {
      return {
        work: {
          ...work,
          item: {
            ...work.item,
            state: "error",
            error:
              error instanceof Error ? error.message : "This attachment could not be downloaded.",
          },
        },
      };
    }
  },
  cancelGalleryWork: ([work]) => {
    galleryDownloads.cancel(galleryWorkKey(work));
    try {
      sessionFor(threadIdentity(work.threadId).environmentId).attachments.cancelRead(
        galleryWorkKey(work),
      );
    } catch {}
    return { ok: true, error: "" };
  },
  updateGalleryItem: ([work], _store, _storage, native) => {
    try {
      native?.call({
        op: "attachments.update",
        presentationId: work.presentationId,
        index: work.index,
        path: work.item.state === "ready" ? work.item.path : "",
        state: work.item.state,
      });
      return { work };
    } catch (error) {
      try {
        native?.call({
          op: "attachments.update",
          presentationId: work.presentationId,
          index: work.index,
          path: "",
          state: "error",
        });
      } catch {}
      return {
        work: {
          ...work,
          item: {
            ...work.item,
            state: "error",
            error: error instanceof Error ? error.message : "This file could not be previewed.",
          },
        },
      };
    }
  },
  presentAttachment: ([viewer], _store, _storage, native) => {
    if (!native?.available)
      return {
        viewer: { ...viewer, state: "error", error: "Native file preview is unavailable." },
      };
    return native
      .later({
        op: "attachments.preview",
        presentationId: viewer.presentationId,
        items: viewer.items.map((item) => ({
          path: item.state === "ready" ? item.path : "",
          name: item.item.name,
          state: item.state,
          sourceId: item.sourceId,
        })),
        selectedIndex: viewer.selectedIndex,
        imageGallery: viewer.imageGallery,
      })
      .then(() => ({ viewer: { ...viewer, state: "dismissed" } }))
      .catch((error: unknown) => ({
        viewer: {
          ...viewer,
          state: "error",
          error: error instanceof Error ? error.message : "This file could not be previewed.",
        },
      }));
  },
  dismissAttachment: ([presentationId], _store, _storage, native) => {
    native?.call({ op: "attachments.dismiss", presentationId });
    return { ok: true, error: "" };
  },
  regroupNavigation: ([nav, split]) => regroupNavigation(nav, split),
  deviceTraits: (_args, _store, _storage, native) => {
    if (!native?.available) return { kind: "web", rail: false, split: false, overlay: false, railEdge: "none" };
    native.watch("device");
    try {
      const raw = object(native.call({ op: "device" }));
      return {
        kind: string(raw.kind) || "phone",
        rail: raw.rail === true,
        split: raw.split === true,
        overlay: raw.overlay === true,
        railEdge: string(raw.railEdge) || "none",
      };
    } catch {
      return { kind: "phone", rail: false, split: false, overlay: false, railEdge: "none" };
    }
  },
  loadEnvironmentState: async (_args, _store, storage) => {
    const items = await readEnvironments(storage);
    return { loaded: true, items };
  },
  loadShellCache: (_args, _store, storage) => {
    if (shellCacheLoaded && shellCacheStorage === storage) {
      return { loaded: true, revision: shellCacheLoadedRevision };
    }
    return readShellCacheOnce(storage).then(() => ({
      loaded: true,
      revision: shellCacheLoadedRevision,
    }));
  },
  saveShellCache: async ([targetRevision], _store, storage) => {
    await flushShellCacheToDisk(storage, allSessions());
    return { ok: true, revision: targetRevision };
  },
  finishPinUndo: async ([id, receipt, now], _store, _storage, native) => {
    try {
      const identity = threadIdentity(id);
      await awaitReply(sessionFor(identity.environmentId).finishPinUndo(identity.threadId, receipt, now), native);
      return { ok: true, error: "" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "Could not restore snooze." };
    }
  },
  changeRowSettlement: async ([id, key, settle, receipt, now], store, _storage, native) => {
    try {
      const { session, threadId, auth } = await authorizeRow(id, key, store);
      const undo = await awaitReply(session.changeSettlement(threadId, key, settle, receipt, now, auth), native);
      return { ok: true, error: "", undo };
    } catch (error) { return { ok: false, error: error instanceof Error ? error.message : "Could not change thread settlement.", undo: "" }; }
  },
  updateRowTitle: async ([id, key, original, value, regenerate], store, _storage, native) => {
    try {
      const { session, threadId, auth } = await authorizeRow(id, key, store);
      await awaitReply(session.updateRowTitle(threadId, key, original, value, regenerate, auth), native);
      return { ok: true, error: "" };
    } catch (error) { return { ok: false, error: error instanceof Error ? error.message : "Could not update thread title." }; }
  },
  setRowAutoSettle: async ([id, key, enabled], store, _storage, native) => {
    try {
      const { session, threadId, auth } = await authorizeRow(id, key, store);
      await awaitReply(session.setRowAutoSettle(threadId, key, enabled, auth), native);
      return { ok: true, error: "" };
    } catch (error) { return { ok: false, error: error instanceof Error ? error.message : "The auto-settle setting could not be changed." }; }
  },
  loadRowSnooze: ([id, key, opened]) => {
    try {
      const identity = threadIdentity(id);
      return sessionFor(identity.environmentId).snoozeMenu(identity.threadId, key, opened);
    } catch { return { available: false, sleeping: false, choices: [] }; }
  },
  customSnoozeStart: ([opened]) => ({ field: localSnoozeField(opened + 3_600_000), amounts: Array.from({ length: 99 }, (_, index) => String(index + 1)) }),
  setCustomSnooze: async ([id, key, mode, field, amount, unit, now], store, _storage, native) => {
    const wake = customSnoozeDeadline(mode, field, amount, unit, now);
    if (!wake) return { ok: false, undo: "", error: mode === "date" ? "Choose a date and time in the future." : "Enter a positive duration." };
    try {
      const { session, threadId, auth } = await authorizeRow(id, key, store);
      const undo = await awaitReply(session.changeSnooze(threadId, key, "custom", now, now, auth, wake), native);
      return { ok: true, undo, error: "" };
    } catch (error) { return { ok: false, undo: "", error: error instanceof Error ? error.message : "Could not snooze thread." }; }
  },
  setRowSnooze: async ([id, key, choice, opened, now], store, _storage, native) => {
    try {
      const {session, threadId, auth} = await authorizeRow(id, key, store);
      const undo = await awaitReply(session.changeSnooze(threadId, key, choice, opened, now, auth), native);
      return { ok: true, undo, error: "" };
    } catch (error) { return { ok: false, undo: "", error: error instanceof Error ? error.message : "Could not update snooze." }; }
  },
  undoRowSnooze: async ([id, key, receipt, now], store, _storage, native) => {
    try {
      const {session, threadId, auth} = await authorizeRow(id, key, store);
      await awaitReply(session.undoThreadSnooze(threadId, key, receipt, now, auth), native);
      return { ok: true, error: "" };
    } catch (error) { return { ok: false, error: error instanceof Error ? error.message : "Could not undo snooze." }; }
  },
  setThreadPin: async ([id, key, pin, receipt], store, _storage, native) => {
    try {
      const {session, threadId, auth} = await authorizeRow(id, key, store);
      const orderKey = pin ? newPinKey(allSessions().flatMap(item => item.pinKeys())) : undefined;
      const undo = await awaitReply(session.setThreadPinned(threadId, key, pin, auth, orderKey, receipt), native);
      return { ok: true, error: "", undo };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "Could not change the thread pin.", undo: "" };
    }
  },
  archiveRowThread: async ([id, key], store, _storage, native) => {
    try {
      const { session, threadId, auth } = await authorizeRow(id, key, store);
      await awaitReply(session.archiveThread(threadId, key, auth), native);
      return { ok: true, error: "" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "Could not archive thread." };
    }
  },
  deleteRowThread: async ([id, key], store, _storage, native) => {
    try {
      const { session, threadId, auth } = await authorizeRow(id, key, store);
      await awaitReply(session.deleteThread(threadId, key, auth), native);
      return { ok: true, error: "" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "Could not delete thread." };
    }
  },
  markRowThreadUnread: async ([id, key], store, _storage, native) => {
    try {
      const { session, threadId, auth } = await authorizeRow(id, key, store);
      await awaitReply(session.markThreadUnread(threadId, key, auth), native);
      return { ok: true, error: "" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "Could not mark thread unread." };
    }
  },
  reorderRowThread: async ([id, key, direction, orderedIds, threads], store, _storage, native) => {
    try {
      const { session, threadId, auth } = await authorizeRow(id, key, store);
      const index = orderedIds.indexOf(id);
      if (index < 0) return { ok: true, error: "" };
      const targetIndex = direction === "up" ? index - 1 : index + 1;
      if (targetIndex < 0 || targetIndex >= orderedIds.length) return { ok: true, error: "" };
      const byId = new Map(threads.map((row) => [row.id, row]));
      const currentRow = byId.get(id);
      if (!currentRow) return { ok: false, error: "This thread is no longer available." };
      const isPinned = currentRow.pinRank >= 0;
      const listKind = isPinned ? "pinned" : "active";
      const beforeId = direction === "up" ? orderedIds[targetIndex - 1] : orderedIds[targetIndex];
      const afterId = direction === "up" ? orderedIds[targetIndex] : orderedIds[targetIndex + 1];
      const keyOf = (tid: string | undefined) => {
        if (!tid) return null;
        const neighbor = threadIdentity(tid);
        if (neighbor.environmentId === session.environment.id) {
          const live = session.orderKeyFor(neighbor.threadId, listKind);
          if (live) return live;
        }
        const row = byId.get(tid);
        if (!row) return null;
        return !isPinned && row.activeOrderKey ? row.activeOrderKey : null;
      };
      const orderKey = betweenOrderKey(keyOf(beforeId), keyOf(afterId));
      await awaitReply(
        session.reorderThread(threadId, key, listKind, orderKey, auth),
        native,
      );
      return { ok: true, error: "" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "Could not reorder thread." };
    }
  },
  loadControlAccess: async ([environmentId, key, _retry, forDraft], store) => {
    if (!environmentId || (!key && !forDraft)) return { key, allowed: false, error: "" };
    try {
      const session = sessionFor(environmentId);
      const token = credentials(store)[environmentId];
      const accessKey = forDraft ? session.controlAccessKey() : key;
      if (!token || !accessKey || accessKey !== session.controlAccessKey())
        return { key, allowed: false, error: "Reconnect to respond." };
      session.installControlAccess(accessKey, {});
      const response = await readJson(`${session.environment.url}/api/auth/session`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      rowAuthCache.set(accessKey, response);
      const allowed = session.installControlAccess(accessKey, response);
      return {
        key,
        allowed,
        error: allowed ? "" : "This connection does not have permission to control turns.",
      };
    } catch (error) {
      return {
        key,
        allowed: false,
        error: error instanceof Error ? error.message : "Could not check your permission.",
      };
    }
  },
  submitControl: async (
    [threadId, accessKey, kind, targetId, key, value, drafts, attachmentTargets],
    _store,
    _storage,
    native,
  ) => {
    try {
      const identity = threadIdentity(threadId);
      if (
        kind !== "stop" &&
        key !== controlKey(identity.environmentId, identity.threadId, targetId)
      )
        throw new Error("This request belongs to a different thread.");
      const attachmentsByQuestionId = Object.fromEntries(
        attachmentTargets
          .filter((target) => target.draft.attachments.length)
          .map((target) => {
            if (target.key !== key) throw new Error("These attachments belong to another request.");
            const attachments = target.draft.attachments.map(parseDraftAttachment);
            if (attachments.some((item) => item.state !== "uploaded"))
              throw new Error("Wait for uploads to finish, or retry failed uploads.");
            return [target.questionId, attachments.map(storedReference)];
          }),
      );
      const reply = await awaitReply(
        sessionFor(identity.environmentId).control(
          identity.threadId,
          accessKey,
          kind,
          targetId,
          value,
          drafts,
          crypto.randomUUID(),
          { attachmentsByQuestionId },
        ),
        native,
      );
      return { ...reply, key, threadId, drafts };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "The response could not be sent.",
        key,
        threadId,
        drafts,
      };
    }
  },
  stopControl: ([threadId, accessKey, runId, key], store, storage, native) =>
    sources.submitControl(
      [threadId, accessKey, "stop", runId, key, "", [], []],
      store,
      storage,
      native,
    ),
  loadForceStopAccess: ([threadId, accessKey, allowed, _catalog]) => {
    try {
      const identity = threadIdentity(threadId);
      const session = sessionFor(identity.environmentId);
      return {
        threadId,
        accessKey,
        allowed: allowed && accessKey === session.controlAccessKey() && session.canForceStop(),
        pending: session.forceStopPending(identity.threadId),
      };
    } catch {
      return { threadId, accessKey, allowed: false, pending: false };
    }
  },
  forceStopControl: async ([target], _store, _storage, native) => {
    try {
      const identity = threadIdentity(target.threadId);
      const result = await awaitReply(
        sessionFor(identity.environmentId).forceStop(
          identity.threadId,
          target.accessKey,
          target.runId,
        ),
        native,
      );
      return { target, ok: true, error: "", ...result };
    } catch (error) {
      return {
        target,
        ok: false,
        error: error instanceof Error ? error.message : "Could not force stop the agent.",
        outcome: "",
        sharedWithThreadIds: [],
      };
    }
  },
  loadCatalog: ([selected, activeThreadId, environments, now], store, storage, native) =>
    loadCatalog(selected, activeThreadId, environments, now, store, storage, native),

  loadUsage: async ([environments, environmentFilter, days, refresh, now], store, _storage, native) => {
    const tokens = credentials(store);
    const selected = environments.filter(
      (env) => env.enabled && (environmentFilter === "" || env.id === environmentFilter),
    );
    if (!selected.length) {
      return emptyMergedUsage(
        environments.length > 0 ? "Enable an environment in Settings to see usage." : "",
      );
    }
    const connected = selected.filter((env) => env.status === "Connected" && Boolean(tokens[env.id]));
    if (!connected.length) {
      return emptyMergedUsage("Waiting for connection…");
    }
    const window = usageWindow(
      days === 1 || days === 7 || days === 90 ? days : 30,
      new Date(now),
      Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    );
    const entries = await Promise.all(
      connected.map(async ({ id, label }) => {
        try {
          const session = sessionFor(id);
          const generation = session.controlAccessKey();
          const auth = await readJson(`${session.environment.url}/api/auth/session`, {
            headers: { Authorization: `Bearer ${tokens[id]}` },
          });
          if (!sessionScope(auth, "diagnostics:read")) {
            return {
              environmentId: id,
              label,
              error: "This connection does not have permission to read usage.",
            };
          }
          if (!generation || generation !== session.controlAccessKey() || session !== sessionFor(id)) {
            return {
              environmentId: id,
              label,
              error: "The environment connection changed. Refresh usage.",
            };
          }
          const summary = await awaitReply(session.readUsageRaw(window, refresh > 0), native);
          if (generation !== session.controlAccessKey() || session !== sessionFor(id)) {
            return {
              environmentId: id,
              label,
              error: "The environment connection changed. Refresh usage.",
            };
          }
          return { environmentId: id, label, summary };
        } catch (error) {
          return {
            environmentId: id,
            label,
            error: error instanceof Error ? error.message : "This environment could not report usage.",
          };
        }
      }),
    );
    let nativeChart = false;
    if (entries.some((entry) => !entry.error)) {
      try {
        nativeChart = Boolean(native?.available);
      } catch {
        nativeChart = false;
      }
    }
    return mergeEnvironmentUsage(entries, window, nativeChart);
  },

  loadLimitPools: ([environmentFilter, _refresh, _catalog, now]) => {
    const active = allSessions().filter(
      (session) => environmentFilter === "" || session.environment.id === environmentFilter,
    );
    return poolLimitReports(
      active.flatMap((session) => session.subscriptionLimits()),
      now,
    );
  },

  refreshUsageLimits: async ([environments, environmentFilter], _store, _storage, native) => {
    const targets = environments.filter(
      (env) => env.enabled && env.status === "Connected" && (environmentFilter === "" || env.id === environmentFilter),
    );
    if (!targets.length) return { ok: true, error: "" };
    const failures: string[] = [];
    await Promise.all(
      targets.map(async (env) => {
        try {
          await awaitReply(sessionFor(env.id).refreshUsageLimits(), native);
        } catch (error) {
          failures.push(
            targets.length > 1
              ? `${env.label}: ${error instanceof Error ? error.message : "Refresh failed"}`
              : error instanceof Error
                ? error.message
                : "Could not refresh subscription limits.",
          );
        }
      }),
    );
    return { ok: failures.length === 0, error: failures.join("\n") };
  },

  answerUsageAccess: async ([environmentId, instanceId, driver, allow], _store, _storage, native) => {
    try {
      await awaitReply(
        sessionFor(environmentId).grantUsageAccess(instanceId, driver, allow ? "allowed" : "denied"),
        native,
      );
      return { ok: true, error: "" };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "Could not save usage access.",
      };
    }
  },

  loadArchivedThreads: async ([environmentIds, query, sortOrder, _revision], _store, _storage, native) => {
    if (!environmentIds.length) {
      return { groups: [], totalCount: 0, error: "" };
    }
    const errors: string[] = [];
    const results = await Promise.all(
      environmentIds.map(async (envId) => {
        try {
          return await awaitReply(sessionFor(envId).listArchivedThreads(), native);
        } catch (error) {
          errors.push(error instanceof Error ? error.message : "Could not load archived threads.");
          return [];
        }
      }),
    );
    const needle = query.trim().toLowerCase();
    const filtered = results.flat().filter((row) => {
      if (!needle) return true;
      return (
        row.title.toLowerCase().includes(needle) ||
        row.projectTitle.toLowerCase().includes(needle) ||
        row.branch.toLowerCase().includes(needle) ||
        row.environmentLabel.toLowerCase().includes(needle)
      );
    });
    filtered.sort((left, right) => {
      const diff =
        sortOrder === "oldest"
          ? left.archivedAt - right.archivedAt
          : right.archivedAt - left.archivedAt;
      return diff || left.id.localeCompare(right.id);
    });
    const byProject = new Map<
      string,
      {
        key: string;
        projectId: string;
        projectTitle: string;
        projectIconKind: string;
        projectIconValue: string;
        projectIconColor: string;
        projectFavicon: string;
        environmentId: string;
        environmentLabel: string;
        machineSymbol: string;
        threads: typeof filtered;
      }
    >();
    for (const row of filtered) {
      const key = `${row.environmentId}:${row.projectId}`;
      const existing = byProject.get(key);
      if (existing) {
        existing.threads.push(row);
      } else {
        byProject.set(key, {
          key,
          projectId: row.projectId,
          projectTitle: row.projectTitle,
          projectIconKind: row.projectIconKind,
          projectIconValue: row.projectIconValue,
          projectIconColor: row.projectIconColor,
          projectFavicon: row.projectFavicon,
          environmentId: row.environmentId,
          environmentLabel: row.environmentLabel,
          machineSymbol: row.machineSymbol,
          threads: [row],
        });
      }
    }
    return {
      groups: [...byProject.values()],
      totalCount: filtered.length,
      error: errors.join("\n"),
    };
  },

  unarchiveRowThread: async ([id, key], store, _storage, native) => {
    try {
      const { session, threadId, auth } = await authorizeRow(id, key, store);
      await awaitReply(session.unarchiveThread(threadId, key, auth), native);
      return { ok: true, error: "" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "Could not unarchive thread." };
    }
  },

  loadSettingsOverview: ([environmentFilter, _revision, _catalog]) => {
    const active = allSessions().filter(
      (session) => environmentFilter === "" || session.environment.id === environmentFilter,
    );
    const servers = active.map((session) => session.serverOverview());
    const providers = servers.flatMap((server) => server.providers);
    return {
      servers,
      providers,
      cachedEnvironments: Object.keys(shellCacheByEnvironment).length,
      cachedShellSizeBytes: JSON.stringify(shellCacheByEnvironment).length,
    };
  },

  updateEnvironmentSetting: async ([environmentId, field, value], _store, _storage, native) => {
    try {
      const session = sessionFor(environmentId);
      let patch: Record<string, unknown> = {};
      if (field === "pullRequestRouting") patch = { pullRequestRouting: value };
      else if (field === "defaultRuntimeMode") patch = { defaultRuntimeMode: value };
      else if (field === "defaultWorkspaceMode") patch = { defaultWorkspaceMode: value };
      else if (field === "linkedEnvironmentsEnabled") patch = { linkedEnvironmentsEnabled: value === "true" };
      else if (field === "ghqCloneLayout") patch = { ghqCloneLayout: value === "true" };
      else if (field === "worktreeBranchPrefix") patch = { worktrees: { branchPrefix: value }, worktreeBranchPrefix: value };
      else return { ok: false, error: "Unsupported setting." };
      await awaitReply(session.updateServerSettings(patch), native);
      return { ok: true, error: "" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "Could not update setting." };
    }
  },

  clearClientCache: async (_args, _store, storage) => {
    try {
      shellCacheByEnvironment = {};
      seenShellRevisions.clear();
      savedShellRevisions.clear();
      await writeShellCacheFile(storage);
      return { ok: true, error: "" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "Could not clear cached data." };
    }
  },

  loadGitStatus: async ([id, _revision, draftEnvironmentId, draftCwd], _store, _storage, native) => {
    const empty = {
      cwd: "",
      isRepo: false,
      canWrite: false,
      refName: "",
      isDefaultRef: false,
      hasWorkingTreeChanges: false,
      hasUpstream: false,
      hasPrimaryRemote: false,
      aheadCount: 0,
      behindCount: 0,
      aheadOfDefaultCount: 0,
      branchBaseRef: "",
      branchInsertions: 0,
      branchDeletions: 0,
      workingFiles: [],
      pullRequest: null,
      unavailableReason: id ? "Git status is unavailable." : "",
    };
    if (!id) return empty;
    try {
      const status = isDraftKey(id)
        ? await awaitReply(sessionFor(draftEnvironmentId).refreshStatusAt(draftCwd), native)
        : await awaitReply(
            sessionFor(threadIdentity(id).environmentId).refreshGitStatus(threadIdentity(id).threadId),
            native,
          );
      return {
        cwd: status.cwd,
        isRepo: status.isRepo,
        canWrite: status.canWrite,
        refName: status.refName ?? "",
        isDefaultRef: status.isDefaultRef,
        hasWorkingTreeChanges: status.hasWorkingTreeChanges,
        hasUpstream: status.hasUpstream,
        hasPrimaryRemote: status.hasPrimaryRemote,
        aheadCount: status.aheadCount,
        behindCount: status.behindCount,
        aheadOfDefaultCount: status.aheadOfDefaultCount,
        branchBaseRef: status.branchChanges?.baseRef ?? "",
        branchInsertions: status.branchChanges?.insertions ?? 0,
        branchDeletions: status.branchChanges?.deletions ?? 0,
        workingFiles: status.workingTree.files,
        pullRequest: status.pullRequest
          ? {
              number: status.pullRequest.number,
              title: status.pullRequest.title,
              url: status.pullRequest.url,
              baseBranch: status.pullRequest.baseBranch,
              headBranch: status.pullRequest.headBranch,
              state: status.pullRequest.state,
              isDraft: status.pullRequest.isDraft,
              updatedAt: status.pullRequest.updatedAt,
            }
          : null,
        unavailableReason: status.unavailableReason,
      };
    } catch (error) {
      return { ...empty, unavailableReason: error instanceof Error ? error.message : empty.unavailableReason };
    }
  },
  loadGitRefs: async ([id], _store, _storage, native) => {
    const empty = { isRepo: false, hasPrimaryRemote: false, refs: [] };
    if (!id) return empty;
    try {
      const identity = threadIdentity(id);
      const result = await awaitReply(
        sessionFor(identity.environmentId).listGitRefs(identity.threadId, {
          includeMatchingRemoteRefs: true,
          refKind: "all",
          limit: 100,
          refresh: true,
        }),
        native,
      );
      const rawRefs = Array.isArray(result.refs) ? result.refs : [];
      return {
        isRepo: result.isRepo === true,
        hasPrimaryRemote: result.hasPrimaryRemote === true,
        refs: rawRefs.map((entry: unknown) => {
          const ref = object(entry);
          return {
            name: string(ref.name),
            isRemote: ref.isRemote === true,
            remoteName: string(ref.remoteName),
            upstreamRef: string(ref.upstreamRef),
            current: ref.current === true,
            isDefault: ref.isDefault === true,
            worktreePath: string(ref.worktreePath),
          };
        }),
      };
    } catch {
      return empty;
    }
  },
  switchGitRef: async ([id, refName], _store, _storage, native) => {
    try {
      const identity = threadIdentity(id);
      const session = sessionFor(identity.environmentId);
      const result = await awaitReply(session.switchGitRef(identity.threadId, refName), native);
      const branch = string(object(result).refName) || refName.replace(/^origin\//, "");
      await awaitReply(session.updateThreadMetadata(identity.threadId, { branch }), native).catch(() => {});
      return { ok: true, error: "" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "The branch could not be switched." };
    }
  },
  createGitBranch: async ([id, refName], _store, _storage, native) => {
    try {
      const identity = threadIdentity(id);
      const session = sessionFor(identity.environmentId);
      const result = await awaitReply(session.createGitRef(identity.threadId, refName, true), native);
      const branch = object(result);
      await awaitReply(
        session.updateThreadMetadata(identity.threadId, {
          branch: string(branch.refName) || refName,
        }),
        native,
      );
      return { ok: true, error: "" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "The branch could not be created." };
    }
  },
  createGitWorktree: async ([id, baseBranch, newBranch], _store, _storage, native) => {
    try {
      const identity = threadIdentity(id);
      const session = sessionFor(identity.environmentId);
      const result = await awaitReply(
        session.createGitWorktree(identity.threadId, baseBranch, newBranch),
        native,
      );
      const worktree = object(result.worktree);
      const worktreePath = string(worktree.path);
      const worktreeRef = string(worktree.refName) || newBranch;
      if (worktreePath) {
        await awaitReply(
          session.updateThreadMetadata(identity.threadId, {
            branch: worktreeRef,
            worktreePath,
          }),
          native,
        );
      }
      return { ok: true, error: "" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "The worktree could not be created." };
    }
  },
  loadGitOperation: ([id], _store, _storage, native) => {
    const empty = { status: "idle", actionId: "", action: "", label: "", error: "" };
    if (!id) return empty;
    try {
      const identity = threadIdentity(id);
      const operation = sessionFor(identity.environmentId).gitOperationState(identity.threadId);
      return {
        status: operation.status,
        actionId: operation.status === "idle" ? "" : operation.actionId,
        action: operation.status === "idle" ? "" : operation.action,
        label:
          operation.status === "running"
            ? operation.message
            : operation.status === "succeeded"
              ? "Source control action completed"
              : operation.status === "failed"
                ? "Source control action failed"
                : "",
        error: operation.status === "failed" ? operation.error : "",
      };
    } catch {
      return empty;
    }
  },
  pullGit: async ([id, draftEnvironmentId, draftCwd], _store, _storage, native) => {
    try {
      if (isDraftKey(id)) await awaitReply(sessionFor(draftEnvironmentId).pullAt(draftCwd), native);
      else {
        const identity = threadIdentity(id);
        await awaitReply(sessionFor(identity.environmentId).pullGit(identity.threadId), native);
      }
      return { ok: true, error: "" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "Pull failed." };
    }
  },
  runGitAction: async ([id, action, message, featureBranch, filePaths], _store, _storage, native) => {
    const actionId = crypto.randomUUID();
    try {
      const identity = threadIdentity(id);
      const result = await awaitReply(
        sessionFor(identity.environmentId).runGitAction(identity.threadId, {
          actionId,
          action: action as "commit" | "push" | "create_pr" | "commit_push" | "commit_push_pr",
          ...(message ? { commitMessage: message } : {}),
          ...(featureBranch ? { featureBranch: true } : {}),
          ...(filePaths.length ? { filePaths } : {}),
        }),
        native,
      );
      const branch = object(result.branch);
      const commit = object(result.commit);
      const push = object(result.push);
      const pr = object(result.pr);
      const toast = object(result.toast);
      return {
        ok: true,
        error: "",
        actionId,
        action,
        result: {
          branchStatus: string(branch.status),
          branchName: string(branch.name),
          commitStatus: string(commit.status),
          commitSha: string(commit.commitSha),
          commitSubject: string(commit.subject),
          pushStatus: string(push.status),
          pushBranch: string(push.branch),
          prStatus: string(pr.status),
          prUrl: string(pr.url),
          prNumber: Number(pr.number ?? 0),
          toastTitle: string(toast.title),
          toastDescription: string(toast.description),
        },
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "Git action failed.",
        actionId,
        action,
        result: {
          branchStatus: "",
          branchName: "",
          commitStatus: "",
          commitSha: "",
          commitSubject: "",
          pushStatus: "",
          pushBranch: "",
          prStatus: "",
          prUrl: "",
          prNumber: 0,
          toastTitle: "",
          toastDescription: "",
        },
      };
    }
  },
  loadPullRequests: async ([ids, state, involvement, search, index, project, labels, author], store, _storage, native) => {
    const scope = project ? threadIdentity(project) : null;
    const responses = await Promise.all(ids.filter(id=>!scope || scope.environmentId===id).map(async environmentId => {
      try {
        const {page, hasMore, moreError, statsByKey} = await readPullRequestData(environmentId, store, native, async session => {
          const pages = pullPages.get(session) ?? new PullPages();
          pullPages.set(session, pages);
          const result = await pages.read(JSON.stringify([session.controlAccessKey(), state, involvement, search, project, labels, author]), index, request => session.listPullRequests(state, involvement, search, request, scope?.threadId,labels,author));
          const statsByKey = new Map<string, { additions: number; deletions: number }>();
          const rawEntries = Array.isArray(result.page.entries) ? result.page.entries : [];
          const refsNeedingStats = rawEntries
            .map((entry: unknown) => object(entry))
            .filter((raw) => Number(raw.additions ?? 0) === 0 && Number(raw.deletions ?? 0) === 0 && string(raw.projectId) && string(raw.repository) && Number(raw.number) > 0)
            .map((raw) => ({
              projectId: string(raw.projectId),
              ...(string(raw.host) ? { host: string(raw.host) } : {}),
              repository: string(raw.repository),
              number: Number(raw.number),
            }));
          if (refsNeedingStats.length > 0) {
            try {
              const statResult = await session.listPullRequestStats(refsNeedingStats);
              for (const rawStat of Array.isArray(statResult.stats) ? statResult.stats : []) {
                const stat = object(rawStat);
                const key = `${string(stat.projectId)}:${string(stat.host)}:${string(stat.repository)}:${Number(stat.number)}`;
                statsByKey.set(key, {
                  additions: Number(stat.additions ?? 0),
                  deletions: Number(stat.deletions ?? 0),
                });
              }
            } catch {}
          }
          return { ...result, statsByKey };
        });
        const matches = pullListPredicate(page, state, involvement, search,labels,author);
        const items = (Array.isArray(page.entries) ? page.entries : []).flatMap((entry: unknown) => {
            const raw = object(entry);
            const statKey = `${string(raw.projectId)}:${string(raw.host)}:${string(raw.repository)}:${Number(raw.number)}`;
            const stat = statsByKey.get(statKey);
            const enriched = stat ? { ...raw, additions: stat.additions, deletions: stat.deletions } : raw;
            return (!scope || raw.projectId === scope.threadId) && matches(enriched) ? projectPull(enriched, environmentId) : [];
        });
        const errors = (Array.isArray(page.errors) ? page.errors : []).map((failure: unknown) => {
          const raw = object(failure);
          return [string(raw.projectTitle), string(raw.message) || "Pull requests could not be loaded."].filter(Boolean).join(": ");
        });
        return {items, errors, hasMore, moreError};
      } catch (error) {
        return {items: [], errors: [error instanceof Error ? error.message : "Pull requests could not be loaded."], hasMore:false, moreError:""};
      }
    }));
    const items = responses.flatMap(result => result.items).sort((left, right) =>
      (Date.parse(right.updatedAt) || 0) - (Date.parse(left.updatedAt) || 0) || left.routeKey.localeCompare(right.routeKey) || right.number - left.number);
    return {ready: true, error: responses.flatMap(result => result.errors).join("\n"), items, hasMore:responses.some(result => result.hasMore), moreError:responses.map(result => result.moreError).filter(Boolean).join("\n")};
  },
  postPullRequestComment: async ([matches, body], store, _storage, native) => {
    const ref = matches[0];
    if (!ref || !body.trim()) return { ok: false, error: "Write a comment before posting." };
    try {
      await readPullRequestData(ref.environmentId, store, native, async (session, _token, auth) => {
        if (!sessionScope(auth, "source-control:write")) throw new Error("This connection cannot comment on pull requests.");
        return session.commentPullRequest(ref.projectId, ref.repository, ref.number, body.trim(), ref.host);
      });
      return { ok: true, error: "" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "Could not post comment." };
    }
  },
  submitPullRequestReview: async ([matches, verdict, body], store, _storage, native) => {
    const ref = matches[0];
    if (!ref) return { ok: false, error: "Pull request unavailable." };
    const normalized = verdict === "approve" || verdict === "request-changes" ? verdict : "comment";
    if (normalized !== "approve" && !body.trim()) {
      return { ok: false, error: "Add a review comment before submitting." };
    }
    try {
      await readPullRequestData(ref.environmentId, store, native, async (session, _token, auth) => {
        if (!sessionScope(auth, "source-control:write")) throw new Error("This connection cannot submit reviews.");
        return session.submitPullRequestReview(ref.projectId, ref.repository, ref.number, normalized, body.trim(), ref.host);
      });
      return { ok: true, error: "" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "Could not submit review." };
    }
  },
  runPullRequestAction: async ([matches, action, mergeMethod], store, _storage, native) => {
    const ref = matches[0];
    if (!ref) return { ok: false, error: "Pull request unavailable." };
    const validAction = ["merge", "ready", "draft", "close", "reopen", "delete-branch", "update-branch"].includes(action)
      ? (action as "merge" | "ready" | "draft" | "close" | "reopen" | "delete-branch" | "update-branch")
      : null;
    if (!validAction) return { ok: false, error: "Unsupported pull request action." };
    const method = mergeMethod === "squash" || mergeMethod === "rebase" || mergeMethod === "merge" ? mergeMethod : undefined;
    try {
      await readPullRequestData(ref.environmentId, store, native, async (session, _token, auth) => {
        if (!sessionScope(auth, "source-control:write")) throw new Error("This connection cannot change pull requests.");
        return session.runPullRequestAction(ref.projectId, ref.repository, ref.number, validAction, ref.host, method);
      });
      return { ok: true, error: "" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "Pull request action failed." };
    }
  },
  parsePullLink: ([key, number]) => {
    const ref = decodePullRoute(key, number);
    return ref ? [ref] : [];
  },
  loadPullRequestDetail: async ([matches], store, _storage, native) => {
    const empty = { ready: true, error: "", description: [], discussionAccess:"", writable: false, ...discussionGrants({},false), author: "", counts:pullCounts({}), key:"", additions: 0, deletions: 0, changedFiles: 0, checksState: "", viewedKey: "", items: [] };
    if (matches.length !== 1) return empty;
    const row = matches[0];
    try {
      const {value,discussionAccess,writable} = await readPullRequestData(row.environmentId, store, native, async (session,_token,auth) => ({value:await session.pullRequestDetail(row.projectId, row.repository, row.number, row.host),discussionAccess:session.controlAccessKey(),writable:sessionScope(auth,"source-control:write")}));
      const authorValue = object(value.author);
      const checks = object(value.checks);
      const items = projectPull(value, row.environmentId, row.host);
      if (["projectId","repository","number","host"].some(field => value[field] !== undefined && value[field] !== row[field as keyof typeof row])) throw new Error("The environment returned a different pull request.");
      return {
        items,
        ready: true,
        error: "",
        description: markdownBlocks(string(value.body) || string(value.description), `${row.routeKey}:${row.number}`),
        discussionAccess, writable, ...discussionGrants(value,writable),
        author: string(authorValue.login) || string(authorValue.name) || string(value.author),
        additions: Number(value.additions ?? 0),
        deletions: Number(value.deletions ?? 0),
        changedFiles: Number(value.changedFiles ?? value.changedFileCount ?? 0),
        checksState: string(value.checksState) || string(checks.state),
        counts:pullCounts(value), key:`${row.routeKey}:${row.number}`,
        viewedKey: ["host", "environment"].includes(string(object(value.capabilities).viewedFiles)) ? `${row.routeKey}:${row.number}` : "",
      };
    } catch (error) {
      return { ...empty, error: error instanceof Error ? error.message : "Pull request detail could not be loaded." };
    }
  },
  loadViewedFiles: async ([matches, key], store, _storage, native) => {
    const empty = { key: "", access: "", paths: [], complete: false, writable: false };
    if (matches.length !== 1) return empty;
    const row = matches[0];
    if (key !== `${row.routeKey}:${row.number}`) return empty;
    try {
      return await readPullRequestData(row.environmentId, store, native, async (session, _token, auth) => {
        const result = await session.pullFilesViewed(row.projectId, row.repository, row.number, row.host);
        if (!Array.isArray(result.files)) return empty;
        return { key, access:session.controlAccessKey(), writable:sessionScope(auth,"source-control:write"), paths: result.files.filter(file => file && file.state === "viewed" && typeof file.path === "string").map(file => file.path), complete: result.truncated === false };
      });
    } catch { return empty; }
  },
  changeViewedFile: async ([matches, key, access, path, viewed], store, _storage, native) => {
    try {
      const row = matches[0];
      if (matches.length !== 1 || !row || key !== `${row.routeKey}:${row.number}` || !access || !path) throw new Error("Reopen the file to change its viewed state.");
      await readPullRequestData(row.environmentId,store,native,async (session,_token,auth) => {
        if (session.controlAccessKey() !== access || !sessionScope(auth,"source-control:write")) throw new Error("This connection cannot change viewed files.");
        await session.setPullFileViewed(row.projectId,row.repository,row.number,row.host,path,viewed);
      });
      return {key,path,viewed,error:""};
    } catch (error) { return {key,path,viewed,error:error instanceof Error ? error.message : "Could not update the viewed file."}; }
  },
  loadPullFiles: async ([matches, revision, commit], store, _storage, native) => {
    const empty = { key:"", files: [], truncated: false, nextCursor: "", error: "" };
    if (matches.length !== 1) return empty;
    const row = matches[0];
    const key = `${row.routeKey}:${row.number}:${commit}`;
    if (commit && !/^[0-9a-f]{7,64}$/i.test(commit)) return {...empty,key,error:"This link does not identify a commit."};
    try {
      const result = await readPullRequestData(row.environmentId, store, native, (session, token) => {
        const pages = filePages.get(session) ?? new ChangedFilePages();
        filePages.set(session, pages);
        return pages.read(JSON.stringify([session.controlAccessKey(),row.routeKey,row.number,commit]), revision, cursor => readJson(`${session.environment.url}/api/pull-requests/diff`, {
          method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ projectId: row.projectId, repository: row.repository, number: row.number, ...(row.host ? {host: row.host} : {}), ...(commit ? {commit} : {}), ...(cursor ? {cursor} : {}) }),
        }));
      });
      return {...result,key};
    } catch (error) {
      return { ...empty, key, error: error instanceof Error ? error.message : "Changed files could not be loaded." };
    }
  },
  loadPullRequestActivity: async ([matches], store, _storage, native) => {
    const empty = { key:"", ready:true, error:"", events:[], discussions:[], truncated:false };
    if (matches.length !== 1) return empty;
    const row = matches[0];
    try {
      const activity = await readPullRequestData(row.environmentId, store, native, session => session.pullRequestActivity(row.projectId, row.repository, row.number, row.host));
      return {key:`${row.routeKey}:${row.number}`, ready:true, error:"", events:activityEvents(activity), discussions:discussionSeeds(activity), truncated:activity.commentsTruncated === true || activity.reviewThreadsTruncated === true};
    } catch (error) {
      return { ...empty, error: error instanceof Error ? error.message : "Pull request activity could not be loaded." };
    }
  },
  loadTerminalAccess: async ([threadId], store) => {
    if (!threadId) return { canRead: false, canOperate: false, error: "" };
    try {
      const identity = threadIdentity(threadId);
      const session = sessionFor(identity.environmentId);
      const token = credentials(store)[identity.environmentId];
      if (!token) return { canRead: false, canOperate: false, error: "Reconnect to use terminal." };
      const response = await readJson(`${session.environment.url}/api/auth/session`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      return {
        canRead: sessionScope(response, "terminal:read"),
        canOperate: sessionScope(response, "terminal:operate"),
        error: "",
      };
    } catch (error) {
      return {
        canRead: false,
        canOperate: false,
        error: error instanceof Error ? error.message : "Could not check terminal access.",
      };
    }
  },
  loadTerminalMenu: ([id, currentTerminalId, canRead, canOperate], _store, _storage, native) => {
    if (!id)
      return {
        sessions: [],
        scripts: [],
        workspaceRoot: "",
        canOpen: false,
        canRead: false,
        canOperate: false,
      };
    if (canRead !== true && canOperate !== true)
      return {
        sessions: [],
        scripts: [],
        workspaceRoot: "",
        canOpen: false,
        canRead: false,
        canOperate: false,
      };
    native?.watch("connections");
    if (native?.available) syncNativeConnections(native);
    try {
      const identity = threadIdentity(id);
      const session = sessionFor(identity.environmentId);
      const current = currentTerminalId ? session.terminal(identity.threadId, currentTerminalId) : null;
      const sessions = session
        .terminalSessions(identity.threadId)
        .filter((terminal) =>
          terminal.status === "running" || terminal.status === "starting" || terminal.terminalId === currentTerminalId,
        )
        .concat(current && !session.terminalSessions(identity.threadId).some((terminal) => terminal.terminalId === current.terminalId) ? [current] : [])
        .map((terminal) => ({
          terminalId: terminal.terminalId,
          cwd: terminal.cwd,
          status: terminal.status,
          hasRunningSubprocess: terminal.hasRunningSubprocess,
          displayLabel: terminal.label || terminal.terminalId,
          updatedAt: terminal.updatedAt,
        }));
      const scripts = session.terminalProjectScripts(identity.threadId).map((script) => ({
        id: script.id,
        label: script.label,
        command: script.command,
        icon: script.icon,
      }));
      const workspaceRoot = session.terminalWorkspace(identity.threadId)?.cwd ?? "";
      return {
        sessions,
        scripts,
        workspaceRoot,
        canOpen: session.terminalWorkspace(identity.threadId) !== null && canOperate === true,
        canRead: canRead === true,
        canOperate: canOperate === true,
      };
    } catch {
      return {
        sessions: [],
        scripts: [],
        workspaceRoot: "",
        canOpen: false,
        canRead: false,
        canOperate: false,
      };
    }
  },
  loadTerminal: ([id, terminalId, canRead, canOperate], _store, _storage, native) => {
    const empty = {
      threadId: id,
      terminalId,
      cwd: "",
      status: "error",
      output: "",
      error: "",
      hasRunningSubprocess: false,
      displayLabel: terminalId,
      updatedAt: "",
    };
    if (!id || !terminalId) return empty;
    if (canRead !== true && canOperate !== true)
      return { ...empty, error: "This connection does not have permission to view terminals." };
    native?.watch("connections");
    if (native?.available) syncNativeConnections(native);
    try {
      const identity = threadIdentity(id);
      const session = sessionFor(identity.environmentId);
      const workspace = session.terminalWorkspace(identity.threadId);
      const terminal =
        canOperate === true
          ? session.attachTerminal(
              identity.threadId,
              terminalId,
              workspace ? { cwd: workspace.cwd, worktreePath: workspace.worktreePath } : undefined,
            )
          : session.observeTerminal(identity.threadId, terminalId);
      return {
        threadId: id,
        terminalId,
        cwd: terminal.cwd,
        status: terminal.status,
        output: terminal.output,
        error: terminal.error,
        hasRunningSubprocess: terminal.hasRunningSubprocess,
        displayLabel: terminal.label || terminalId,
        updatedAt: terminal.updatedAt,
      };
    } catch (error) {
      return { ...empty, error: error instanceof Error ? error.message : "The terminal could not be opened." };
    }
  },
  writeTerminal: async ([id, terminalId, data], _store, _storage, native) => {
    try {
      const identity = threadIdentity(id);
      return await awaitReply(sessionFor(identity.environmentId).writeTerminal(identity.threadId, terminalId, data), native);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "Could not write to terminal." };
    }
  },
  clearTerminal: async ([id, terminalId], _store, _storage, native) => {
    try {
      const identity = threadIdentity(id);
      return await awaitReply(sessionFor(identity.environmentId).clearTerminal(identity.threadId, terminalId), native);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "Could not clear terminal." };
    }
  },
  closeTerminalSession: async ([id, terminalId], _store, _storage, native) => {
    try {
      const identity = threadIdentity(id);
      return await awaitReply(sessionFor(identity.environmentId).closeTerminal(identity.threadId, terminalId), native);
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "Could not close terminal." };
    }
  },
  loadTerminalHost: ([id]) => {
    if (!id) return { os: "unknown" };
    try {
      const identity = threadIdentity(id);
      const os = sessionFor(identity.environmentId).serverOverview().os.toLowerCase();
      if (os.includes("darwin") || os.includes("mac")) return { os: "mac" };
      if (os.includes("win")) return { os: "windows" };
      if (os) return { os: "linux" };
    } catch {}
    return { os: "unknown" };
  },
  runTerminalScript: async ([id, scriptId], _store, _storage, native) => {
    try {
      const identity = threadIdentity(id);
      return await awaitReply(
        sessionFor(identity.environmentId).runTerminalScript(identity.threadId, scriptId),
        native,
      );
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "Could not start project script.",
        terminalId: "",
      };
    }
  },

  updateEnvironment: ([id, label, url], store, storage, native) =>
    sources.command(
      ["update-environment", id, JSON.stringify({ label, url })],
      store,
      storage,
      native,
    ),
  visitThread: async ([id, visitedAt, opened], _store, _storage, native) => {
    try {
      const identity = threadIdentity(id);
      return await awaitReply(
        sessionFor(identity.environmentId).visit(
          identity.threadId,
          visitedAt,
          opened,
          crypto.randomUUID(),
        ),
        native,
      );
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "The thread visit could not be saved.",
      };
    }
  },
  loadEarlierThread: async ([id], store) => {
    try {
      const identity = threadIdentity(id);
      const token = credentials(store)[identity.environmentId];
      const session = sessionFor(identity.environmentId);
      if (!token) throw new Error("Pair this environment to load earlier messages.");
      const origin = session.environment.url;
      return await session.loadEarlier(identity.threadId, async (relativePath) => {
        const response = await fetch(new URL(relativePath, origin), {
          headers: { Authorization: `Bearer ${token}`, "x-t3-orchestration-protocol": "2" },
        });
        if (!response.ok)
          throw new Error(`Earlier messages could not be loaded (${response.status}).`);
        return response.json();
      });
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "Earlier messages could not be loaded.",
      };
    }
  },
  loadToolPanels: async ([id, viewKey, wanted, _clock, now], _store, _storage, native) => {
    if (!id) {
      for (const connection of connections.values()) connection.session.clearToolPanels();
      current?.clearToolPanels();
      return { viewKey, panels: [] };
    }
    native?.watch("connections");
    if (native?.available) syncNativeConnections(native);
    if (wanted.length === 0) return { viewKey, panels: [] };
    try {
      const identity = threadIdentity(id);
      return await awaitReply(
        sessionFor(identity.environmentId).toolPanels(identity.threadId, viewKey, wanted, now),
        native,
      );
    } catch (error) {
      return {
        viewKey,
        panels: wanted.map((request) => ({
          ...request,
          state: "error",
          input: "",
          output: "",
          blocks: [],
          images: [],
          truncated: false,
          error: error instanceof Error ? error.message : "Could not load this activity.",
        })),
      };
    }
  },
  loadThreadStatus: ([id, _catalog, stopping, _revision, now], _store, _storage, native) => {
    if (!native?.available && current) {
      const active = catalogThreadIdentity(id);
      current.select(active?.environmentId === current.environment.id ? active.threadId : "");
    }
    if (!id) return [];
    try {
      const identity = threadIdentity(id);
      const status = sessionFor(identity.environmentId).threadStatus(
        identity.threadId,
        now,
        stopping,
      );
      return status
        ? [
            {
              kind: status.kind,
              label: status.label,
              symbol: status.symbol,
              indicator: status.indicator,
              action: status.action,
              actionLabel: status.actionLabel ?? "",
              actionPendingLabel: status.actionPendingLabel ?? "",
              ticking: status.ticking,
            },
          ]
        : [];
    } catch {
      return [];
    }
  },
  updateThreadLifecycle: async ([id, accessKey, action, now], _store, _storage, native) => {
    try {
      const identity = threadIdentity(id);
      return await awaitReply(
        sessionFor(identity.environmentId).lifecycle(
          identity.threadId,
          accessKey,
          action,
          crypto.randomUUID(),
          now,
        ),
        native,
      );
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "Could not update thread.",
      };
    }
  },
  loadCodeHighlights: ([id, viewKey, _revision, refs], _store, _storage, native) => {
    const empty = { threadId: id, viewKey, highlights: [] };
    if (!id || refs.length === 0) return empty;
    try {
      const identity = threadIdentity(id);
      const inputs = sessionFor(identity.environmentId)
        .markdownBlocks(
          identity.threadId,
          viewKey,
          refs.filter((ref) => ref.threadId === id && ref.viewKey === viewKey),
          "code",
        )
        .filter((block) => !block.pending);
      if (!inputs.length || !native?.available) return empty;
      return codeHighlights
        .load(inputs, (code, language) =>
          native.later({ op: "markdown.highlight", code, language }),
        )
        .then((highlights) => ({ threadId: id, viewKey, highlights }));
    } catch {
      return empty;
    }
  },
  loadTableLayouts: ([id, viewKey, _revision, refs], _store, _storage, native) => {
    const empty = { threadId: id, viewKey, layouts: [] };
    if (!id || refs.length === 0) return empty;
    try {
      const identity = threadIdentity(id);
      const inputs = sessionFor(identity.environmentId).markdownBlocks(
        identity.threadId,
        viewKey,
        refs.filter((ref) => ref.threadId === id && ref.viewKey === viewKey),
        "table",
      );
      if (!inputs.length || !native?.available) return empty;
      return tableLayouts
        .load(inputs, (block) =>
          native.later({ op: "markdown.measureTable", columns: block.columns, cells: block.cells }),
        )
        .then((layouts) => ({ threadId: id, viewKey, layouts }));
    } catch {
      return empty;
    }
  },
  resolveMarkdownLink: async ([originThreadId, href, originRoute, draftEnvironmentId, draftCwd], _store, _storage, native) => {
    const result = {
      originThreadId,
      originRoute,
      kind: "",
      threadId: "",
      path: "",
      line: 0,
      column: 0,
      error: "",
    };
    try {
      const origin = isDraftKey(originThreadId)
        ? { environmentId: draftEnvironmentId || "", threadId: originThreadId }
        : threadIdentity(originThreadId);
      if (!origin.environmentId) throw new Error("This draft has no connected environment.");
      const link = parseThreadLink(href);
      if (link) {
        const sessions = new Map([...connections].map(([id, entry]) => [id, entry.session]));
        if (current) sessions.set(current.environment.id, current);
        const target = resolveThreadLink(
          link,
          origin.environmentId,
          [...sessions.values()].flatMap((session) => session.threadRefs()),
        );
        if (sessions.get(target.environmentId)?.environment.status !== "Connected")
          throw new Error("This environment is disconnected.");
        return {
          ...result,
          kind: "thread",
          threadId: scopedThreadId(target.environmentId, target.threadId),
        };
      }
      const file = parseFileLink(href);
      if (!file) throw new Error("This link cannot be opened.");
      if (isDraftKey(originThreadId))
        return { ...result, kind: "file", threadId: originThreadId, ...file, path: file.path };
      const path = await awaitReply(
        sessionFor(origin.environmentId).fileLinkPath(origin.threadId, file.path),
        native,
      );
      return { ...result, kind: "file", threadId: originThreadId, ...file, path };
    } catch (error) {
      return {
        ...result,
        error: error instanceof Error ? error.message : "This link could not be opened.",
      };
    }
  },
  loadLinkedFile: async ([id, path, line, column, draftEnvironmentId, draftCwd], _store, _storage, native) => {
    if (!id || !path) return { path, targetLine: "0", error: "", lines: [] };
    try {
      const inspection = isDraftKey(id)
        ? await awaitReply(sessionFor(draftEnvironmentId).inspectAt(draftCwd, "file", path), native)
        : await awaitReply(sessionFor(threadIdentity(id).environmentId).inspect(threadIdentity(id).threadId, "file", path), native);
      const rows = inspection.body.split("\n");
      const language = fileLanguage(path);
      let runs = codeRuns(inspection.body, {});
      if (language && native?.available) {
        try {
          const highlighted = await codeHighlights.load(
            [{ id: path, body: inspection.body, language, pending: false }],
            (code, language) => native.later({ op: "markdown.highlight", code, language }),
          );
          runs = highlighted[0]?.runs ?? runs;
        } catch {
          // Plain source remains usable when the native highlighter is unavailable.
        }
      }
      const runsByLine = fileLineRuns(inspection.body, runs);
      const target = Math.max(0, Math.min(rows.length, Number(line) || 0));
      return {
        path,
        targetLine: String(target),
        error: "",
        lines: rows.map((body, index) => {
          const text = body || " ";
          let offset =
            index + 1 === target
              ? Math.min(text.length - 1, Math.max(0, Number(column) - 1 || 0))
              : text.length;
          if (
            offset > 0 &&
            /[\uDC00-\uDFFF]/.test(text[offset]!) &&
            /[\uD800-\uDBFF]/.test(text[offset - 1]!)
          )
            offset--;
          const focus =
            index + 1 === target && Number(column) > 0
              ? String.fromCodePoint(text.codePointAt(offset)!)
              : "";
          return {
            id: String(index + 1),
            number: index + 1,
            text,
            runs: runsByLine[index] ?? [],
            prefix: text.slice(0, offset),
            focus,
            suffix: text.slice(offset + focus.length),
          };
        }),
      };
    } catch (error) {
      return {
        path,
        targetLine: "0",
        lines: [],
        error: error instanceof Error ? error.message : "This file could not be opened.",
      };
    }
  },
  loadTurnReview: async ([id, turn, _retry], _store, _storage, native) => {
    const rawTurn = String(turn ?? "");
    const cumulative = rawTurn.startsWith("all:");
    const parsed = Number(cumulative ? rawTurn.slice(4) : rawTurn);
    const turnCount = Number.isSafeInteger(parsed) ? parsed : 0;
    const empty = { threadId: id, turnKey: rawTurn, turnCount, rows: [], error: "" };
    if (!id) return empty;
    try {
      const identity = threadIdentity(id);
      const diff = await awaitReply(
        sessionFor(identity.environmentId).turnDiff(
          identity.threadId,
          turnCount,
          cumulative ? 0 : turnCount - 1,
        ),
        native,
      );
      return { ...empty, rows: projectTurnDiff(diff) };
    } catch (error) {
      return {
        ...empty,
        error: error instanceof Error ? error.message : "This diff could not be loaded.",
      };
    }
  },
  inspectThread: async ([id, kind, path, draftEnvironmentId, draftCwd], _store, _storage, native) => {
    try {
      if (isDraftKey(id))
        return await awaitReply(sessionFor(draftEnvironmentId).inspectAt(draftCwd, kind, path), native);
      const identity = threadIdentity(id);
      return await awaitReply(
        sessionFor(identity.environmentId).inspect(identity.threadId, kind, path),
        native,
      );
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "The workspace could not be inspected.",
        title: kind === "git" ? "Source Control" : "Files",
        body: "",
        items: [],
      };
    }
  },
  forkThread: async ([threadId, rowId, accessKey], _store, _storage, native) => {
    try {
      const identity = threadIdentity(threadId);
      const targetId = crypto.randomUUID();
      const reply = await awaitReply(
        sessionFor(identity.environmentId).fork(
          identity.threadId,
          rowId,
          accessKey,
          crypto.randomUUID(),
          targetId,
        ),
        native,
      );
      return {
        ...reply,
        threadId: reply.ok ? scopedThreadId(identity.environmentId, targetId) : "",
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "The response could not be forked.",
        threadId: "",
      };
    }
  },
  command: async ([operation, id, value], store, storage, _native): Promise<Result<"command">> => {
    try {
      if (operation === "open" || operation === "open-url") {
        const threadId = operation === "open-url" ? threadIdFromUrl(id) : id;
        const identity = threadIdentity(threadId);
        sessionFor(identity.environmentId).select(identity.threadId);
        return { ok: true, error: "" };
      }
      const tokens = operation === "pair" || operation === "remove" ? credentials(store) : {};
      if (operation === "remove") {
        // Exact grants secret store access synchronously before the first await.
        delete tokens[id];
        store.set(SECRET, JSON.stringify(tokens));
      }
      const environments = await loadEnvironments(storage);
      if (operation === "pair") {
        const paired = await pair(id, value, environments);
        store.set(SECRET, JSON.stringify({ ...tokens, [paired.environment.id]: paired.token }));
        await saveEnvironments(
          storage,
          environments
            .filter((entry) => entry.id !== paired.environment.id)
            .concat(paired.environment),
        );
      } else if (operation === "reconnect") {
        const environment = environments.find((entry) => entry.id === id);
        if (!environment) throw new Error("This environment is no longer available.");
        if (!environment.enabled) {
          await saveEnvironments(
            storage,
            environments.map((entry) => (entry.id === id ? { ...entry, enabled: true } : entry)),
          );
        }
        const connection = connections.get(id);
        if (connection) {
          connection.open = false;
          connection.attempt = undefined;
          connection.generation = ++nextGeneration;
          connection.session.disconnected("Reconnecting", "Reconnecting", {
            phase: "reconnecting",
            error: "",
            recoverable: true,
            retryAttempt: 0,
            failureKind: "",
            detail: "",
          });
        }
      } else if (operation === "update-environment") {
        const environment = environments.find((entry) => entry.id === id);
        if (!environment) throw new Error("This environment is no longer available.");
        const input: unknown = JSON.parse(value);
        const fields = object(input);
        const label = string(fields.label).trim();
        if (!label) throw new Error("Enter an environment name.");
        const url = normalizeEnvironmentUrl(string(fields.url));
        await saveEnvironments(
          storage,
          environments.map((entry) =>
            entry.id === id
              ? {
                  ...entry,
                  label,
                  url,
                  machineSymbol:
                    connections.get(id)?.session.environment.machineSymbol ??
                    (current?.environment.id === id
                      ? current.environment.machineSymbol
                      : entry.machineSymbol),
                }
              : entry,
          ),
        );
      } else if (operation === "toggle") {
        await saveEnvironments(
          storage,
          environments.map((entry) =>
            entry.id === id ? { ...entry, enabled: value === "true" } : entry,
          ),
        );
      } else if (operation === "remove") {
        await saveEnvironments(
          storage,
          environments.filter((entry) => entry.id !== id),
        );
        await cleanupRemovedEnvironmentData(storage, id);
      } else {
        return { ok: false, error: "The requested change is not available." };
      }
      return { ok: true, error: "" };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "The requested change failed.",
      };
    }
  },
};

export const answer: Answer = (source, args, store, storage, native) =>
  sources[source](args, store, storage, native);

import { AttachmentSession, RpcFailure } from "./attachment-session";
import { captureApprovalSend, type ApprovalSend, type ControlOptions } from "./approval-send";
import { FILE_LIMIT, validateAttachments, type StoredAttachment } from "./attachments";
import type { Result, StreamSocket } from "./app.contract.d.ts";
type SessionSocket = Pick<StreamSocket, "readyState" | "bufferedAmount" | "send" | "close">;
import { visitMetadata } from "./visit-metadata";
import { needsServerMessageSearch } from "./search-excerpt";
import { usageChart, usageTotals, type usageWindow } from "./usage";
import { limitReports } from "./limit-pools";
import { pullSearch } from "./pull-search";
import type { PullPageRequest } from "./pull-pages";
import { parseProjectClones, PROJECT_CLONES_SUBSCRIPTION, type CloneSnapshot, type RpcSession } from "./project-rpc";
import { defaultModelSelection, isDraftKey, launchWorkspaceStrategy, type LaunchPlan } from "./new-task";
import { resolveMediaTarget, viewedImageBlock, type MediaRef } from "./media-preview";
import {
  backgroundWorkHoldsCompletion,
  projectThreadStatus,
  threadIsCompacting,
  threadLifecycleStatus,
  listWakeTime,
  threadWorkStartedAt,
} from "./thread-status";
import { ThreadHistory, type HistorySummary, type TimelineRow } from "./thread-history";
import {
  answersFor,
  controlAccess,
  controlKey,
  emptyControls,
  type QuestionDraft,
} from "./thread-controls";
import {
  summarized,
  toolBody,
  toolNeedsDetail,
  toolRevision,
  toolSummary,
  type ToolBatch,
  type ToolPanel,
  type ToolRequest,
} from "./tool-activity";
import {
  appendTerminalOutput,
  EMPTY_TERMINAL_OUTPUT,
  terminalOutputPlainText,
  type TerminalOutputState,
} from "./terminal-output";
import {
  decodeSelection,
  projectThreadSettings,
  stageThreadSettings,
  validateThreadSettings,
  type ModelSelection,
  type SettingsChange,
  type SettingsResult,
  type ThreadSettingsSelection,
} from "./thread-settings";
import {
  buildComposerPathItems,
  type ComposerCommandItem,
  type ComposerModel,
  type ComposerSkill,
  type ComposerSlashCommand,
} from "./composer-commands";
import {
  type ComposerQueueOperation,
  type ComposerQueueState,
} from "./composer-queue";

import { canDeferThread, snoozeChoices, snoozeDeadline } from "./snooze";

export type Catalog = Omit<Result<"loadCatalog">, "modelDraftRevision">;
export type Environment = Catalog["environments"][number];
export type EnvironmentInput = Pick<
  Environment,
  "id" | "label" | "url" | "enabled" | "status" | "machineSymbol"
> &
  Partial<Environment>;
type Thread = Catalog["threads"][number];

export function normalizeEnvironment(input: EnvironmentInput): Environment {
  const status = input.status || (input.enabled ? "Disconnected" : "Off");
  const inferredPhase = !input.enabled
    ? "available"
    : status === "Connected"
      ? "connected"
      : status === "Connecting"
        ? "connecting"
        : status === "Reconnecting"
          ? "reconnecting"
          : status === "You are offline" || status === "Offline"
            ? "offline"
            : status === "Disconnected"
              ? "available"
              : "error";
  return {
    id: input.id,
    label: input.label,
    url: input.url,
    enabled: input.enabled,
    status,
    machineSymbol: input.machineSymbol || "server.rack",
    phase: input.phase || inferredPhase,
    error: input.error ?? (inferredPhase === "error" ? status : ""),
    retryAttempt: input.retryAttempt ?? 0,
    failureKind: input.failureKind ?? "",
    detail: input.detail ?? "",
    cached: input.cached ?? false,
  };
}
type ListThread = Thread & { pinKey: string | null; createdAtMillis: number };

export function newPinKey(keys: string[]): string | undefined {
  const first = keys.reduce<string | undefined>((best, key) => best === undefined || key < best ? key : best, undefined);
  if (!first) return "n";
  if (!/^[a-z]+$/.test(first) || first.endsWith("a")) return undefined;
  const leading = first.match(/^a*/)?.[0] ?? "";
  const digit = first.charCodeAt(leading.length) - 97;
  if (digit === 1) return leading + (first.length > leading.length + 1 ? "b" : "an");
  return leading + String.fromCharCode(97 + Math.ceil(digit / 2));
}

export function rankThreadPins(rows: ListThread[]): Thread[] {
  const ordered = rows.filter(row => row.pinRank >= 0).sort((left, right) => {
    if (left.pinKey !== right.pinKey) {
      if (left.pinKey === null) return 1;
      if (right.pinKey === null) return -1;
      return left.pinKey < right.pinKey ? -1 : 1;
    }
    const age = left.pinKey === null ? right.createdAtMillis - left.createdAtMillis : 0;
    return age || threadIdentity(left.id).threadId.localeCompare(threadIdentity(right.id).threadId) || left.environmentId.localeCompare(right.environmentId);
  });
  const ranks = new Map(ordered.map((row, index) => [row.id, index]));
  return rows.map(({ pinKey, createdAtMillis, ...row }) => ({ ...row, pinRank: ranks.get(row.id) ?? -1 }));
}
type Reply = Result<"command">;
type ObjectValue = Record<string, unknown>;
let sessionSerial = 0;
interface ExpandedTool {
  threadId: string;
  viewKey: string;
  request: ToolRequest;
  source: ObjectValue;
  panel: ToolPanel;
  requestId: string;
  stream: boolean;
  terminal: TerminalOutputState;
  imageLoad?: { images: ToolPanel["images"]; promise: Promise<void> };
  first: Promise<void>;
  resolve: () => void;
}
export interface Inspection {
  ok: boolean;
  error: string;
  title: string;
  body: string;
  items: { id: string; label: string; detail: string; kind: string }[];
}

/** A server terminal session projected for the Exact view. */
export interface TerminalSession {
  threadId: string;
  terminalId: string;
  cwd: string;
  worktreePath: string;
  status: "starting" | "running" | "exited" | "error" | "closed";
  hasRunningSubprocess: boolean;
  label: string;
  displayLabel: string;
  updatedAt: string;
  output: string;
  error: string;
}

function terminalLabel(terminalId: string, label: string): string {
  const trimmed = label.trim();
  if (trimmed) return trimmed;
  const number = /^term(?:inal)?-(\d+)(?:-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})?$/i.exec(terminalId)?.[1];
  return number ? `Terminal ${number}` : terminalId;
}

export interface ProjectScript {
  id: string;
  label: string;
  command: string;
  icon: string;
  runOnWorktreeCreate: boolean;
  runOnSettle: boolean;
  stopOnSettle: boolean;
}

function projectScriptLabel(script: ObjectValue, fallback: string): string {
  const name = string(script.name) || string(script.label) || string(script.id) || fallback;
  const roles = [
    script.runOnWorktreeCreate === true ? "setup" : "",
    script.runOnSettle === true ? "on settle" : "",
  ].filter(Boolean);
  return roles.length > 0 ? `${name} (${roles.join(", ")})` : name;
}

const inspectionEntryCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

function sortInspectionItems(
  items: Inspection["items"],
): Inspection["items"] {
  return items.toSorted((left, right) => {
    if (left.kind !== right.kind) return left.kind === "directory" ? -1 : 1;
    return inspectionEntryCollator.compare(left.label, right.label);
  });
}
export interface ForceStopResult {
  outcome: "killed" | "released" | "releasing" | "shared";
  sharedWithThreadIds: string[];
}

/** A compact, UI-facing projection of the server's VCS status response. */
export interface PullRequestSummary {
  number: number;
  title: string;
  url: string;
  baseBranch: string;
  headBranch: string;
  state: "open" | "closed" | "merged";
  isDraft: boolean;
  updatedAt: string;
}

export interface MobilePullRequestSummary {
  id: string;
  number: number;
  title: string;
  url: string;
  state: "open" | "closed" | "merged";
  repository: string;
  branch: string;
  baseBranch: string;
  author: string;
  updatedAt: string;
}

export interface PullRequestListItem extends PullRequestSummary {
  threadId: string;
  projectId: string;
}

export interface GitStatus {
  cwd: string;
  isRepo: boolean;
  canWrite: boolean;
  refName: string | null;
  isDefaultRef: boolean;
  hasWorkingTreeChanges: boolean;
  hasUpstream: boolean;
  hasPrimaryRemote: boolean;
  aheadCount: number;
  behindCount: number;
  aheadOfDefaultCount: number;
  branchChanges: { baseRef: string; insertions: number; deletions: number } | null;
  workingTree: { files: { path: string; insertions: number; deletions: number }[] };
  pr: PullRequestSummary | null;
  pullRequest: PullRequestSummary | null;
  unavailableReason: string;
}

export type GitAction =
  | "commit"
  | "push"
  | "create_pr"
  | "commit_push"
  | "commit_push_pr";

export type GitOperationState =
  | { status: "idle" }
  | {
      status: "running";
      actionId: string;
      action: GitAction;
      phase: "branch" | "commit" | "push" | "pr" | "";
      message: string;
    }
  | { status: "succeeded"; actionId: string; action: GitAction; result: ObjectValue }
  | { status: "failed"; actionId: string; action: GitAction; error: string };

export interface GitActionInput {
  actionId: string;
  action: GitAction;
  commitMessage?: string;
  featureBranch?: boolean;
  filePaths?: string[];
  projectId?: string;
}

export function object(value: unknown): ObjectValue {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as ObjectValue)
    : {};
}

function records(value: unknown): ObjectValue[] {
  return Array.isArray(value) ? value.map(object) : [];
}

function messageContext(value: string | undefined): ObjectValue | undefined {
  if (!value?.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error("The saved message context is invalid.");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("The saved message context is invalid.");
  return parsed as ObjectValue;
}

export function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function addressParts(address: string): {
  origin: string;
  credential: string;
  hadPairingParams: boolean;
} {
  let input = address.trim();
  if (!input) throw new Error("Enter your server address or pairing URL.");
  if (!input.includes("://")) {
    const local = /^(localhost|\d{1,3}(?:\.\d{1,3}){3}|\[[\da-f:]+\])(?::|\/|$)/i.test(input);
    input = `${local ? "http" : "https"}://${input}`;
  }
  let url = new URL(input);
  let hadPairingParams = false;
  if (/^t3code(?:-[a-z0-9]+)*:$/i.test(url.protocol)) {
    hadPairingParams = true;
    const nested = url.searchParams.get("pairingUrl");
    if (nested) {
      const inner = addressParts(nested);
      return { ...inner, hadPairingParams: true };
    }
  }
  const hashToken = new URLSearchParams(url.hash.slice(1)).get("token") || "";
  const queryToken = url.searchParams.get("token") || "";
  const credential = hashToken || queryToken || "";
  const host = url.searchParams.get("host");
  if (credential || host || url.searchParams.has("pairingUrl")) hadPairingParams = true;
  if (host) {
    let targetHost = host.trim();
    if (!targetHost.includes("://")) {
      const local = /^(localhost|\d{1,3}(?:\.\d{1,3}){3}|\[[\da-f:]+\])(?::|\/|$)/i.test(targetHost);
      targetHost = `${local ? "http" : "https"}://${targetHost}`;
    }
    url = new URL(targetHost);
  }
  if (url.protocol === "ws:") url.protocol = "http:";
  else if (url.protocol === "wss:") url.protocol = "https:";
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error("Use an HTTP or HTTPS server address.");
  if (url.username || url.password)
    throw new Error("Use a pairing code instead of credentials in the address.");
  return { origin: url.origin, credential, hadPairingParams };
}

export function parsePairingAddress(
  address: string,
  code: string,
): { origin: string; credential: string } {
  const parsed = addressParts(address);
  const credential = code.trim() || parsed.credential;
  if (!credential) throw new Error("Enter the pairing code from T3 Code on your computer.");
  return { origin: parsed.origin, credential };
}

export function splitPairingInput(value: string): {
  address: string;
  code: string;
  split: boolean;
} {
  try {
    const parsed = addressParts(value);
    if (parsed.credential) {
      return { address: parsed.origin, code: parsed.credential, split: true };
    }
  } catch {}
  return { address: value, code: "", split: false };
}

export function normalizeEnvironmentUrl(address: string): string {
  return addressParts(address).origin;
}

function machineSymbol(config: ObjectValue): string {
  const kind =
    string(object(config.settings).environmentIcon) ||
    string(object(object(config.environment).platform).machine);
  switch (kind) {
    case "cloud":
      return "cloud";
    case "linux":
      return "terminal";
    case "desktop":
      return "desktopcomputer";
    case "laptop":
      return "laptopcomputer";
    case "mac-mini":
      return "macmini";
    case "mac-studio":
      return "macstudio";
    default:
      return "server.rack";
  }
}

export function scopedThreadId(environmentId: string, threadId: string): string {
  return `${encodeURIComponent(environmentId)}:${encodeURIComponent(threadId)}`;
}

export function threadIdentity(id: string): { environmentId: string; threadId: string } {
  const separator = id.indexOf(":");
  if (separator < 1) throw new Error("This thread is not associated with a connected environment.");
  return {
    environmentId: decodeURIComponent(id.slice(0, separator)),
    threadId: decodeURIComponent(id.slice(separator + 1)),
  };
}

export function catalogThreadIdentity(id: string): ReturnType<typeof threadIdentity> | undefined {
  try {
    const identity = threadIdentity(id);
    return identity.threadId ? identity : undefined;
  } catch {
    return undefined;
  }
}

export function threadIdFromUrl(url: string): string {
  const path = new URL(url, "https://t3.invalid").pathname;
  const match = /^\/threads\/([^/]+)$/.exec(path);
  if (!match) throw new Error("This address is not associated with a thread.");
  const id = decodeURIComponent(match[1]!);
  threadIdentity(id);
  return id;
}

export class HttpStatusError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class SocketConnectError extends Error {
  readonly recoverable: boolean;
  readonly failureKind: string;
  readonly detail: string;
  constructor(message: string, options: { recoverable: boolean; failureKind: string; detail: string }) {
    super(message);
    this.recoverable = options.recoverable;
    this.failureKind = options.failureKind;
    this.detail = options.detail;
  }
}

export async function readJson(url: string, options: RequestInit = {}): Promise<ObjectValue> {
  const response = await fetch(url, { ...options, exactTimeout: 10000 });
  const text = await response.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpStatusError(
      response.status,
      `The server returned HTTP ${response.status} instead of a T3 Code response.`,
    );
  }
  if (!response.ok)
    throw new HttpStatusError(
      response.status,
      string(object(body).message) ||
        string(object(body).error) ||
        `The server returned HTTP ${response.status}.`,
    );
  return object(body);
}

export async function pair(
  address: string,
  code: string,
  existingEnvironments: readonly Environment[] = [],
): Promise<{ environment: Environment; token: string }> {
  const { origin, credential } = parsePairingAddress(address, code);
  const descriptor = await readJson(`${origin}/.well-known/t3/environment`);
  const id = string(descriptor.environmentId);
  if (!id) throw new Error("This address did not return a T3 Code environment.");
  if (descriptor.orchestrationProtocolVersion !== 2)
    throw new Error(
      "This server uses an unsupported T3 Code protocol. Update the client and server before pairing.",
    );
  const saved = existingEnvironments.find((entry) => entry.id === id);
  if (saved && saved.url !== origin) {
    throw new Error(
      `That address claims to be ${saved.label || saved.id}, which is already saved. Update its URL in Environments settings instead.`,
    );
  }
  const access = await readJson(`${origin}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: credential,
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      client_label: "T3 Code Exact iOS",
      client_device_type: "mobile",
      client_os: "iOS",
    }).toString(),
  });
  const token = string(access.access_token);
  if (!token) throw new Error("The server did not return an access token.");
  return {
    environment: normalizeEnvironment({
      id,
      label: saved?.label.trim() || string(descriptor.label) || "T3 Code",
      url: origin,
      enabled: true,
      status: "Connecting",
      phase: "connecting",
      machineSymbol: machineSymbol({ environment: descriptor }),
    }),
    token,
  };
}

export async function socketUrl(environment: Environment, token: string): Promise<string> {
  try {
    const descriptor = await readJson(`${environment.url}/.well-known/t3/environment`, {
      cache: "no-store",
    });
    const reportedId = string(descriptor.environmentId);
    if (reportedId && reportedId !== environment.id) {
      throw new SocketConnectError("This address belongs to a different environment.", {
        recoverable: false,
        failureKind: "mismatch",
        detail: `environmentId mismatch expected=${environment.id} got=${reportedId}`,
      });
    }
    if (
      typeof descriptor.orchestrationProtocolVersion === "number" &&
      descriptor.orchestrationProtocolVersion !== 2
    ) {
      throw new SocketConnectError(
        "This server uses an unsupported T3 Code protocol. Update the client and server before connecting.",
        {
          recoverable: false,
          failureKind: "unsupported",
          detail: `orchestrationProtocolVersion=${descriptor.orchestrationProtocolVersion}`,
        },
      );
    }
  } catch (error) {
    if (error instanceof SocketConnectError) throw error;
    if (error instanceof HttpStatusError) {
      if (error.status !== 404) {
        const unsupported = error.status === 426;
        const retryable = !unsupported && (error.status === 408 || error.status === 429 || error.status >= 500);
        throw new SocketConnectError(
          unsupported
            ? "This server uses an unsupported T3 Code protocol. Update the client and server before connecting."
            : error.message,
          {
            recoverable: retryable,
            failureKind: unsupported ? "unsupported" : retryable ? "server" : "unsupported",
            detail: `descriptor HTTP ${error.status}`,
          },
        );
      }
    } else {
      throw new SocketConnectError(
        error instanceof Error ? error.message : "Could not reach the environment.",
        { recoverable: true, failureKind: "network", detail: "descriptor network failure" },
      );
    }
  }

  let ticket: ObjectValue;
  try {
    ticket = await readJson(`${environment.url}/api/auth/websocket-ticket/rpc`, {
      method: "POST",
      cache: "no-store",
      headers: { authorization: `Bearer ${token}` },
    });
  } catch (error) {
    if (error instanceof HttpStatusError && error.status === 404) {
      try {
        ticket = await readJson(`${environment.url}/api/auth/websocket-ticket`, {
          method: "POST",
          cache: "no-store",
          headers: { authorization: `Bearer ${token}` },
        });
      } catch (fallbackError) {
        const status = fallbackError instanceof HttpStatusError ? fallbackError.status : 0;
        const authFailure = status === 401 || status === 403;
        const unsupported = status === 426;
        throw new SocketConnectError(
          authFailure
            ? "Pairing required"
            : unsupported
              ? "This server uses an unsupported T3 Code protocol. Update the client and server before connecting."
              : fallbackError instanceof Error
                ? fallbackError.message
                : "Could not connect to the environment.",
          {
            recoverable: !authFailure && !unsupported && (status === 0 || status === 408 || status === 429 || status >= 500),
            failureKind: authFailure ? "auth" : unsupported ? "unsupported" : status ? "server" : "network",
            detail: status ? `ticket fallback HTTP ${status}` : "ticket fallback network failure",
          },
        );
      }
    } else {
      const status = error instanceof HttpStatusError ? error.status : 0;
      const authFailure = status === 401 || status === 403;
      const unsupported = status === 426;
      throw new SocketConnectError(
        authFailure
          ? "Pairing required"
          : unsupported
            ? "This server uses an unsupported T3 Code protocol. Update the client and server before connecting."
            : error instanceof Error
              ? error.message
              : "Could not connect to the environment.",
        {
          recoverable: !authFailure && !unsupported && (status === 0 || status === 408 || status === 429 || status >= 500),
          failureKind: authFailure ? "auth" : unsupported ? "unsupported" : status ? "server" : "network",
          detail: status ? `ticket HTTP ${status}` : "ticket network failure",
        },
      );
    }
  }
  const value = string(ticket.ticket);
  if (!value) throw new Error("The server did not return a connection ticket.");
  const url = new URL("/ws", environment.url);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("wsTicket", value);
  url.searchParams.set("orchestrationProtocol", "2");
  url.searchParams.set("frameParts", "1");
  url.searchParams.set("clientCapabilities", "settings-secret-references");
  url.searchParams.set("clientSurface", "mobile");
  url.searchParams.set("clientDeviceType", "phone");
  url.searchParams.set("clientOs", "ios");
  url.searchParams.set("connectionMethod", "direct");
  return url.toString();
}

export interface DiagnosisHop {
  id: string;
  label: string;
  result: "ok" | "failed" | "unchecked";
}

export interface EnvironmentDiagnosis {
  visible: boolean;
  headline: string;
  hops: DiagnosisHop[];
  steps: string[];
  facts: string;
  copyText: string;
}

export function connectionDiagnosis(environment: Environment): EnvironmentDiagnosis {
  if (
    !environment.enabled ||
    environment.phase === "connected" ||
    environment.phase === "unsupported" ||
    (!environment.error && environment.phase !== "offline" && environment.phase !== "error" && environment.retryAttempt === 0)
  ) {
    return { visible: false, headline: "", hops: [], steps: [], facts: "", copyText: "" };
  }
  const kind = environment.failureKind || (environment.phase === "offline" ? "offline" : "network");
  const host = environment.label || environment.url;
  const hops: DiagnosisHop[] =
    kind === "offline"
      ? [
          { id: "network", label: "Device network", result: "failed" },
          { id: "server", label: host, result: "unchecked" },
          { id: "auth", label: "Pairing & session", result: "unchecked" },
        ]
      : kind === "auth"
        ? [
            { id: "network", label: "Device network", result: "ok" },
            { id: "server", label: host, result: "ok" },
            { id: "auth", label: "Pairing & session", result: "failed" },
          ]
        : kind === "mismatch"
          ? [
              { id: "network", label: "Device network", result: "ok" },
              { id: "server", label: host, result: "failed" },
              { id: "auth", label: "Pairing & session", result: "unchecked" },
            ]
          : [
              { id: "network", label: "Device network", result: "ok" },
              { id: "server", label: host, result: "failed" },
              { id: "auth", label: "Pairing & session", result: "unchecked" },
            ];
  const steps =
    kind === "offline"
      ? [
          "Check Wi-Fi, cellular data, or Airplane Mode on this device.",
          "Cached threads remain viewable until your connection returns.",
        ]
      : kind === "auth"
        ? [
            `Run t3 pair on ${host} or open Connections settings in T3 Code.`,
            "Add this environment again with a fresh pairing code.",
          ]
        : kind === "mismatch"
          ? [
              `Verify the URL saved for ${host} points to the right machine and port.`,
              "Remove and re-pair the environment if the server was reset.",
            ]
          : kind === "timeout"
            ? [
                `Make sure ${host} is awake and T3 Code is still running.`,
                "Verify both devices are on the same local network or tailnet, then retry.",
              ]
            : [
                `Confirm T3 Code is running on ${host} and reachable at ${environment.url}.`,
                "Check firewall, VPN, or Tailscale status on both devices, then retry.",
              ];
  const headline =
    environment.error ||
    (kind === "offline"
      ? "You are offline"
      : kind === "auth"
        ? "Pairing required"
        : `Could not connect to ${host}`);
  const factLines = [
    `Host: ${environment.url}`,
    `Phase: ${environment.phase}`,
    ...(environment.retryAttempt > 0 ? [`Attempt: ${environment.retryAttempt}`] : []),
    ...(environment.detail ? [`Detail: ${environment.detail}`] : []),
  ];
  const facts = factLines.join("\n");
  const mark = { ok: "✓", failed: "✕", unchecked: "–" } as const;
  const copyText = [
    `${host} — ${headline}`,
    ...hops.map((hop) => `${mark[hop.result]} ${hop.label}`),
    "",
    ...factLines,
  ].join("\n");
  return { visible: true, headline, hops, steps, facts, copyText };
}

export interface EnvironmentPermissionRow {
  id: string;
  label: string;
  granted: boolean;
}

export function environmentPermissions(session: unknown): {
  ready: boolean;
  authenticated: boolean;
  rows: EnvironmentPermissionRow[];
  error: string;
} {
  const payload = object(session);
  if (payload.authenticated !== true) {
    return {
      ready: true,
      authenticated: false,
      rows: [],
      error: "This connection is not authenticated. Re-pair to restore access.",
    };
  }
  const permissions = Array.isArray(payload.permissions) ? payload.permissions : null;
  const scopes = Array.isArray(payload.scopes) ? payload.scopes : [];
  const has = (scope: string) => {
    if (permissions) return permissions.includes(scope);
    if (scopes.includes(scope)) return true;
    return scope === "terminal:read" && scopes.includes("terminal:operate");
  };
  return {
    ready: true,
    authenticated: true,
    rows: [
      { id: "orchestration:read", label: "Read threads and projects", granted: has("orchestration:read") },
      { id: "orchestration:operate", label: "Send messages and control runs", granted: has("orchestration:operate") },
      { id: "filesystem:read", label: "Browse files and diffs", granted: has("filesystem:read") },
      { id: "source-control:write", label: "Commit, push, and manage branches", granted: has("source-control:write") },
      { id: "terminal:read", label: "View terminals", granted: has("terminal:read") },
      { id: "terminal:operate", label: "Run terminal commands", granted: has("terminal:operate") },
      { id: "diagnostics:read", label: "View usage and diagnostics", granted: has("diagnostics:read") },
    ],
    error: "",
  };
}

const ERROR_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatErrorTime(createdAt: string): string {
  if (!createdAt) return "";
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return "";
  const hours = date.getHours();
  const hour12 = hours % 12 || 12;
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${ERROR_MONTHS[date.getMonth()] ?? ""} ${date.getDate()} at ${hour12}:${minutes} ${hours >= 12 ? "PM" : "AM"}`;
}

function errorDetails(thread: ObjectValue): { message: string; time: string } {
  const message = string(thread.lastError) || string(object(thread.runtime).lastError);
  if (!message) return { message: "", time: "" };
  const createdAt =
    string(thread.latestRunCompletedAt) ||
    string(thread.latestRunStartedAt) ||
    string(thread.updatedAt);
  return { message, time: formatErrorTime(createdAt) };
}

function listedThread(thread: ObjectValue): boolean {
  const lineage = object(thread.lineage);
  return (
    !thread.deletedAt &&
    !thread.archivedAt &&
    lineage.relationshipToParent !== "subagent" &&
    lineage.sideChat !== true
  );
}

function status(thread: ObjectValue, now = 0): string {
  const request = string(object(thread.pendingRuntimeRequest).kind);
  const subagentRequest = string(thread.pendingSubagentRequest);
  if (request === "user_input" || subagentRequest === "user_input") return "Input";
  if ((request && request !== "auth_refresh") || subagentRequest !== "") return "Approval";
  if (Number(thread.pendingGuestMessageCount) > 0) return "Request";
  const state = string(thread.activityRunStatus) || string(thread.status);
  if (state === "running" && thread.blockedOnThreadWait === true) return "Waiting";
  if (
    ["preparing", "starting", "running", "waiting", "queued"].includes(state) ||
    thread.remoteWorking === true
  ) {
    return object(thread.goal).status === "active" ? "Goal" : "Working";
  }
  if (backgroundWorkHoldsCompletion(thread)) return "Waiting";
  if (state === "idle" && (thread.latestRunId || thread.activeProviderThreadId)) return "Waiting";
  if (state === "failed") {
    if (thread.lastErrorClass === "usage_limit") return "Limited";
    const failedAt = timestamp(
      thread.latestRunCompletedAt === undefined ? thread.updatedAt : thread.latestRunCompletedAt,
    );
    const visitedAt = timestamp(thread.lastVisitedAt);
    if (!thread.lastVisitedAt || Number.isNaN(Date.parse(string(thread.lastVisitedAt))) || !visitedAt || failedAt > visitedAt) {
      return "Failed";
    }
  }
  if (now > 0) {
    const lifecycle = threadLifecycleStatus(thread, now);
    if (lifecycle?.state === "woke") return "Woke";
  }
  const latestRunStatus = string(thread.latestRunStatus);
  if (
    latestRunStatus === "interrupted" ||
    latestRunStatus === "cancelled" ||
    state === "interrupted" ||
    state === "cancelled"
  ) {
    return "";
  }
  const completed = thread.latestRunId
    ? timestamp(
        thread.latestRunCompletedAt === undefined ? thread.updatedAt : thread.latestRunCompletedAt,
      )
    : 0;
  return completed > 0 &&
    Boolean(thread.lastVisitedAt) &&
    (Number.isNaN(Date.parse(string(thread.lastVisitedAt))) ||
      completed > timestamp(thread.lastVisitedAt))
    ? "Done"
    : "";
}

function working(thread: ObjectValue): boolean {
  const request = string(object(thread.pendingRuntimeRequest).kind);
  if ((request && request !== "auth_refresh") || thread.pendingSubagentRequest != null)
    return false;
  if (thread.remoteWorking === true) return true;
  const background = backgroundWorkHoldsCompletion(thread);
  if (!thread.latestRunId && !thread.activeProviderThreadId && !background) return false;
  const active = ["preparing", "queued", "starting", "running", "waiting"];
  const runtime = background ? "idle" : string(thread.activityRunStatus) || string(thread.status);
  if (runtime !== "idle" && !active.includes(runtime)) return false;
  const runSettled =
    Boolean(thread.latestRunId) &&
    !active.includes(string(thread.status)) &&
    thread.activeRunId !== thread.latestRunId;
  return !(
    thread.interactionMode === "plan" &&
    thread.hasActionableProposedPlan === true &&
    runSettled
  );
}

function failure(exit: ObjectValue): string {
  for (const cause of records(exit.cause)) {
    const detail = object(cause.error ?? cause.defect);
    if (string(detail.message)) return string(detail.message);
    if (detail._tag === "OrchestrationV2ForceStopThreadError")
      return detail.reason === "superseded"
        ? "A new turn started, so nothing was force stopped."
        : "Failed to force stop the agent.";
  }
  return "The server could not complete this request.";
}

const iconColors = [
  "gray",
  "red",
  "orange",
  "amber",
  "yellow",
  "lime",
  "green",
  "emerald",
  "teal",
  "cyan",
  "sky",
  "blue",
  "indigo",
  "violet",
  "purple",
  "fuchsia",
  "pink",
  "rose",
];
const iconHex = [
  "#6a7282",
  "#fb2c36",
  "#ff6900",
  "#fe9a00",
  "#efb100",
  "#9ae600",
  "#00c950",
  "#00bc7d",
  "#00bba7",
  "#00b8db",
  "#00a6f4",
  "#2b7fff",
  "#615fff",
  "#8e51ff",
  "#ad46ff",
  "#e12afb",
  "#f6339a",
  "#ff2056",
];

function repositoryKey(project: ObjectValue): string {
  const identity = object(project.repositoryIdentity);
  return string(object(identity.origin).canonicalKey) || string(identity.canonicalKey);
}

function projectIcon(project: ObjectValue, faviconUrl = "") {
  const title = string(project.title).normalize("NFKC").trim();
  const words = title.match(/[\p{L}\p{N}]+/gu) ?? [];
  const glyphs = Array.from(words[0] ?? "");
  const first = glyphs[0] ?? "P";
  const second =
    glyphs.slice(1).find((glyph) => /\p{N}/u.test(glyph)) ??
    (words.length > 1 ? Array.from(words.at(-1) ?? "")[0] : glyphs.at(-1)) ??
    first;
  const initials = words.length
    ? Array.from(`${first}${second}`.toUpperCase()).slice(0, 2).join("")
    : "PR";
  let colorIndex = 0;
  for (const glyph of title.toLocaleLowerCase("en-US") || "project")
    colorIndex = (colorIndex * 31 + (glyph.codePointAt(0) ?? 0)) % iconColors.length;
  const override = object(project.projectIcon);
  const color = iconHex[iconColors.indexOf(string(override.color))] || iconHex[colorIndex] || "#2b7fff";
  if (override.kind === "lucide") {
    return {
      projectIconKind: "symbol",
      projectIcon:
        override.name === "message-square-dashed" ? "symbol:sf/text.bubble" : "symbol:sf/folder",
      projectInitials: initials,
      projectIconColor: color,
    };
  }
  if (override.kind === "emoji" && string(override.emoji)) {
    return {
      projectIconKind: "emoji",
      projectIcon: string(override.emoji),
      projectInitials: initials,
      projectIconColor: color,
    };
  }
  if (override.kind === "monogram") {
    return {
      projectIconKind: "monogram",
      projectIcon: "",
      projectInitials: string(override.text) || initials,
      projectIconColor: color,
    };
  }
  if (faviconUrl) {
    return {
      projectIconKind: "favicon",
      projectIcon: faviconUrl,
      projectInitials: initials,
      projectIconColor: color,
    };
  }
  return {
    projectIconKind: "monogram",
    projectIcon: "",
    projectInitials: initials,
    projectIconColor: color,
  };
}

function threadPullBadge(thread: ObjectValue, environmentId: string) {
  const rawLinks = records(thread.pullRequests).filter((link) => link.source !== "stack-dismissed");
  const fallback = [object(thread.branchPullRequest), object(thread.linkedPullRequest)].filter(
    (link) => typeof link.number === "number" && Number.isSafeInteger(link.number) && link.number > 0,
  );
  const candidates = rawLinks.length > 0 ? rawLinks : fallback;
  if (candidates.length === 0) {
    return { prBadgeNumber: 0, prBadgeState: "", prBadgeUrl: "", prBadgeProjectId: "", prBadgeCount: 0 };
  }
  const changedAt = (link: ObjectValue) =>
    timestamp(object(link.snapshot).updatedAt) || timestamp(link.linkedAt);
  const sorted = [...candidates].sort((left, right) => changedAt(right) - changedAt(left));
  const primary = sorted[0]!;
  const snap = object(primary.snapshot);
  const isDraft = primary.isDraft === true || snap.isDraft === true;
  const rawState = (string(snap.state) || string(primary.state) || "open").toLowerCase();
  const state =
    rawState === "merged"
      ? "merged"
      : rawState === "closed"
        ? "closed"
        : isDraft
          ? "draft"
          : "open";
  const number = typeof primary.number === "number" ? primary.number : 0;
  return {
    prBadgeNumber: number,
    prBadgeState: number > 0 ? state : "",
    prBadgeUrl: string(primary.url) || string(snap.url),
    prBadgeProjectId: scopedThreadId(environmentId, string(thread.projectId)),
    prBadgeCount: candidates.length,
  };
}

function timestamp(value: unknown): number {
  const parsed = Date.parse(string(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

function activity(thread: ObjectValue, settled: boolean): number {
  if (settled && timestamp(thread.settledAt)) return timestamp(thread.settledAt);
  return (
    Math.max(
      ...[
        thread.latestUserMessageAt,
        thread.latestRunRequestedAt,
        thread.latestRunStartedAt,
        thread.latestRunCompletedAt,
      ].map(timestamp),
    ) || timestamp(thread.updatedAt)
  );
}

function threadSearchFields(thread: ObjectValue) {
  const terms = [string(thread.branch).toLowerCase()].filter(Boolean);
  const references = new Set<string>();
  const links = records(thread.pullRequests);
  const visible = links.filter(link => link.source !== "stack-dismissed");
  const changedAt = (link: ObjectValue) => timestamp(object(link.snapshot).updatedAt) || timestamp(link.linkedAt);
  for (const link of visible.sort((left, right) => changedAt(right) - changedAt(left)).slice(0, 3)) {
    const title = string(object(link.snapshot).title).trim().toLowerCase();
    if (title) terms.push(title);
  }
  for (const link of [...visible, object(thread.branchPullRequest), ...(links.length ? [] : [object(thread.linkedPullRequest)])]) {
    if (typeof link.number !== "number" || !Number.isSafeInteger(link.number) || link.number < 1) continue;
    references.add(`#${link.number}`);
    references.add(String(link.number));
    const repository = string(link.repository).trim().toLowerCase();
    const url = string(link.url).trim().toLowerCase();
    if (repository) references.add(`${repository}#${link.number}`);
    if (url) references.add(url);
  }
  return { searchTerms: terms, searchReferences: [...references] };
}

function relativeTime(at: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (!at || seconds < 60) return "<1m";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

function switchingThread(value: ObjectValue) {
  return {
    id: string(value.id),
    activeProviderThreadId: string(value.activeProviderThreadId),
    instanceId: string(object(value.modelSelection).instanceId),
    historyOrigin: string(value.historyOrigin),
  };
}

function switchingRun(value: ObjectValue) {
  return {
    id: string(value.id),
    status: string(value.status),
    providerThreadId: string(value.providerThreadId),
  };
}

function switchingProviderThread(value: ObjectValue) {
  return {
    id: string(value.id),
    appThreadId: string(value.appThreadId),
    instanceId: string(value.providerInstanceId),
    sessionId: string(value.providerSessionId),
    hasNativeThread: value.nativeThreadRef != null,
  };
}

function switchingSession(value: ObjectValue) {
  return {
    id: string(value.id),
    status: string(value.status),
    canHandoff:
      object(object(value.capabilities).sessions).supportsProviderSwitchingViaHandoff === true,
  };
}

function switchingProjection(value: ObjectValue) {
  return {
    thread: switchingThread(object(value.thread)),
    runs: records(value.runs).map(switchingRun),
    providerThreads: records(value.providerThreads).map(switchingProviderThread),
    providerSessions: records(value.providerSessions).map(switchingSession),
  };
}

function supportsProviderHandoff(projection: ReturnType<typeof switchingProjection>): boolean {
  const activeRun = projection.runs.findLast((run) =>
    ["preparing", "starting", "running", "waiting"].includes(run.status),
  );
  const providerThreadId = activeRun?.providerThreadId || projection.thread.activeProviderThreadId;
  const attached =
    projection.providerThreads.find((thread) => thread.id === providerThreadId) ??
    projection.providerThreads.find(
      (thread) => thread.appThreadId === projection.thread.id && thread.sessionId,
    );
  const session = attached?.sessionId
    ? projection.providerSessions.find((session) => session.id === attached.sessionId)
    : projection.providerSessions.findLast(
        (session) => session.status !== "stopped" && session.status !== "error",
      );
  if (session) return session.canHandoff;
  if (activeRun) return false;
  if (projection.thread.historyOrigin === "v1_import" || projection.runs.length === 0) return true;
  return projection.providerThreads.some(
    (thread) =>
      thread.id === projection.thread.activeProviderThreadId &&
      thread.appThreadId === projection.thread.id &&
      thread.instanceId === projection.thread.instanceId &&
      thread.hasNativeThread,
  );
}

function upsertSwitchingRecord<T extends { id: string }>(rows: T[], value: T): T[] {
  const index = rows.findIndex((row) => row.id === value.id);
  return index < 0 ? [...rows, value] : rows.map((row, at) => (at === index ? value : row));
}

/** Normalize an untrusted refreshStatus payload before it reaches the view. */
export function normalizeGitStatus(value: unknown): GitStatus {
  const raw = object(value);
  const branchChanges = object(raw.branchChanges);
  const tree = object(raw.workingTree);
  const files = records(tree.files).map((file) => ({
    path: string(file.path),
    insertions: Number(file.insertions ?? 0),
    deletions: Number(file.deletions ?? 0),
  }));
  const ref = string(raw.refName) || string(raw.branch) || string(raw.currentRef);
  const pr = normalizePullRequestSummary(raw.pr ?? raw.pullRequest);
  return {
    cwd: string(raw.cwd),
    isRepo: raw.isRepo === true,
    canWrite: raw.canWrite !== false && raw.readOnly !== true,
    refName: ref || null,
    isDefaultRef: raw.isDefaultRef === true || raw.isDefaultBranch === true,
    hasWorkingTreeChanges: raw.hasWorkingTreeChanges === true || files.length > 0,
    hasUpstream: raw.hasUpstream === true,
    hasPrimaryRemote: raw.hasPrimaryRemote === true,
    aheadCount: Number(raw.aheadCount ?? 0),
    behindCount: Number(raw.behindCount ?? 0),
    aheadOfDefaultCount: Number(raw.aheadOfDefaultCount ?? 0),
    branchChanges:
      Object.keys(branchChanges).length > 0
        ? {
            baseRef: string(branchChanges.baseRef),
            insertions: Number(branchChanges.insertions ?? 0),
            deletions: Number(branchChanges.deletions ?? 0),
          }
        : null,
    workingTree: { files },
    pr,
    pullRequest: pr,
    unavailableReason: raw.isRepo === true ? "" : "Not a git repository",
  };
}

function normalizePullRequestSummary(value: unknown): PullRequestSummary | null {
  if (value == null) return null;
  const raw = object(value);
  const number = Number(raw.number);
  if (!Number.isSafeInteger(number) || number < 1 || !string(raw.url)) return null;
  const state = string(raw.state);
  return {
    number,
    title: string(raw.title) || `Pull request #${number}`,
    url: string(raw.url),
    baseBranch: string(raw.baseBranch) || string(raw.baseRef),
    headBranch: string(raw.headBranch) || string(raw.headRef),
    state: state === "closed" || state === "merged" ? state : "open",
    isDraft: raw.isDraft === true,
    updatedAt: string(raw.updatedAt),
  };
}

export function pullRequestSummary(value: unknown): MobilePullRequestSummary {
  const raw = object(value);
  const number = Number(raw.number);
  const repository = string(raw.repository) || string(raw.repositoryFullName) || string(raw.repo);
  const baseBranch = string(raw.baseBranch) || string(raw.baseRef);
  const branch = string(raw.headBranch) || string(raw.headRef) || string(raw.branch);
  const author = string(object(raw.author).login) || string(raw.author);
  const state = string(raw.state);
  return {
    id: string(raw.id) || `${repository}:${number}`,
    number: Number.isSafeInteger(number) ? number : 0,
    title: string(raw.title),
    url: string(raw.url),
    state: state === "closed" || state === "merged" ? state : "open",
    repository,
    branch,
    baseBranch,
    author,
    updatedAt: string(raw.updatedAt),
  };
}

export type GitQuickAction =
  | { kind: "run_action"; action: GitAction; disabled: boolean; hint: string }
  | { kind: "run_pull"; action?: undefined; disabled: boolean; hint: string }
  | { kind: "open_pr"; action?: undefined; disabled: boolean; hint: string; url: string }
  | { kind: "show_hint"; action?: undefined; disabled: true; hint: string };

export function gitQuickAction(
  status: GitStatus,
  busy: boolean,
  canWrite: boolean,
): GitQuickAction {
  if (!status.isRepo)
    return { kind: "show_hint", disabled: true, hint: "This workspace is not a git repository." };
  if (busy) return { kind: "show_hint", disabled: true, hint: "A Git action is already running." };
  const hasOpenPr = status.pullRequest?.state === "open";
  if (!status.refName)
    return {
      kind: "show_hint",
      disabled: true,
      hint: "Create and checkout a branch before pushing or opening a pull request.",
    };
  const writeDisabled = !canWrite;
  const writeHint = writeDisabled ? "This connection cannot change source control." : "";
  const ahead = status.aheadCount > 0;
  const behind = status.behindCount > 0;
  if (status.hasWorkingTreeChanges) {
    if (behind || (!status.hasUpstream && !status.hasPrimaryRemote))
      return { kind: "run_action", action: "commit", disabled: writeDisabled, hint: writeHint || "Commit changes" };
    if (hasOpenPr || status.isDefaultRef)
      return { kind: "run_action", action: "commit_push", disabled: writeDisabled, hint: writeHint || "Commit and push changes" };
    return {
      kind: "run_action",
      action: "commit_push_pr",
      disabled: writeDisabled,
      hint: writeHint || "Commit, push, and create a pull request",
    };
  }
  if (!status.hasUpstream) {
    if (!status.hasPrimaryRemote)
      return hasOpenPr && !ahead
        ? { kind: "open_pr", disabled: false, hint: "View pull request", url: status.pullRequest!.url }
        : { kind: "show_hint", disabled: true, hint: 'Add an "origin" remote before pushing or creating a pull request.' };
    if (!ahead)
      return hasOpenPr
        ? { kind: "open_pr", disabled: false, hint: "View pull request", url: status.pullRequest!.url }
        : { kind: "show_hint", disabled: true, hint: "No local commits to push." };
    if (hasOpenPr || status.isDefaultRef)
      return {
        kind: "run_action",
        action: status.isDefaultRef ? "commit_push" : "push",
        disabled: writeDisabled,
        hint: writeHint || "Push changes",
      };
    return { kind: "run_action", action: "create_pr", disabled: writeDisabled, hint: writeHint || "Push and create a pull request" };
  }
  if (ahead && behind)
    return { kind: "show_hint", disabled: true, hint: "Branch has diverged. Rebase or merge before syncing." };
  if (behind) return { kind: "run_pull", disabled: writeDisabled, hint: writeHint || "Pull latest changes" };
  if (ahead)
    return hasOpenPr || status.isDefaultRef
      ? {
          kind: "run_action",
          action: status.isDefaultRef ? "commit_push" : "push",
          disabled: writeDisabled,
          hint: writeHint || "Push changes",
        }
      : { kind: "run_action", action: "create_pr", disabled: writeDisabled, hint: writeHint || "Push and create a pull request" };
  if (hasOpenPr)
    return { kind: "open_pr", disabled: false, hint: "View pull request", url: status.pullRequest!.url };
  return { kind: "show_hint", disabled: true, hint: "Branch is up to date. No action needed." };
}

export interface ReducedGitOperation {
  status: "running" | "succeeded" | "failed";
  operation: GitAction;
  label: string;
  error: string | null;
  result?: ObjectValue;
}

export function reduceGitOperation(
  previous: ReducedGitOperation | undefined,
  event: {
    type: "start" | "progress" | "success" | "error";
    operation?: GitAction;
    label?: string;
    result?: ObjectValue;
    error?: string;
  },
): ReducedGitOperation {
  if (event.type === "start")
    return {
      status: "running",
      operation: event.operation ?? previous?.operation ?? "commit",
      label: event.label ?? "Running source control action",
      error: null,
    };
  const operation = event.operation ?? previous?.operation ?? "commit";
  if (event.type === "progress")
    return { status: "running", operation, label: event.label ?? previous?.label ?? "Running source control action", error: null };
  if (event.type === "success")
    return { status: "succeeded", operation, label: previous?.label ?? "Completed source control action", error: null, result: event.result ?? {} };
  return { status: "failed", operation, label: previous?.label ?? "Source control action failed", error: event.error ?? "Git action failed." };
}

export interface ListRefsWireOptions {
  query?: string;
  cursor?: number;
  includeMatchingRemoteRefs?: boolean;
  refKind?: "all" | "local" | "remote";
  refresh?: boolean;
  limit?: number;
}

export interface TaskProject {
  id: string;
  title: string;
  workspaceRoot: string;
  isScratch: boolean;
  repositoryKey: string;
  defaultModelSelection: unknown;
}

export interface ComposerProviderCatalog {
  instanceId: string;
  driver: string;
  slashCommands: ComposerSlashCommand[];
  skills: ComposerSkill[];
  models: ComposerModel[];
}

export interface ComposerCatalogTarget {
  /** Unscoped thread id for an existing thread, or a draft id for a new task. */
  threadId: string;
  cwd?: string;
  instanceId?: string;
}

export class DirectSession {
  readonly environment: Environment;
  private readonly serial = ++sessionSerial;
  private controlEpoch = 0;
  private controlGrant = false;
  private controlOperations = new Map<
    string,
    { pending: boolean; error: string; threadId: string; runId: string; result: string }
  >();
  private forceStops = new Map<string, { accessKey: string }>();
  private pinWrites = new Set<string>();
  private titleWrites = new Set<string>();
  private autoSettleWrites = new Set<string>();
  private snoozeUndo?: { receipt: string; id: string; key: string; wake: number; observedAt?: string };
  private settleWrites = new Set<string>();
  private settleUndo?: { receipt: string; id: string; key: string; pinned: boolean; orderKey: string; snoozedUntil: string; observedAt?: string };
  private pinUndo?: { receipt: string; id: string; key: string; orderKey: string; snoozedUntil: string };
  private snoozeRestore?: { receipt: string; id: string; key: string; snoozedUntil: string };
  private tools = new Map<string, ExpandedTool>();
  private socket: SessionSocket | undefined;
  private nextId = 0;
  private shellRequest = "";
  private terminalMetadataRequest = "";
  private configRequest = "";
  private threadRequest = "";
  private selected = "";
  private projects = new Map<string, ObjectValue>();
  private config: ObjectValue = {};
  private configReady = false;
  private faviconRequests = new Map<string, string>();
  private favicons = new Map<string, { revision: string; url: string }>();
  private shells = new Map<string, ObjectValue>();
  private terminals = new Map<string, TerminalSession>();
  private terminalOutputStates = new Map<string, TerminalOutputState>();
  private terminalRequests = new Map<string, { threadId: string; terminalId: string }>();
  private terminalRequestIds = new Map<string, string>();
  private shellLive = false;
  private clonesRequest = "";
  /** The `subscribeProjectClones` list: null until its first event, [] once the stream fails. */
  private clones: CloneSnapshot[] | null = null;
  private transcripts = new Map<string, ThreadHistory>();
  private switchingSnapshots = new Map<string, ReturnType<typeof switchingProjection>>();
  private switching: ReturnType<typeof switchingProjection> | undefined;
  private replies = new Map<string, (reply: Reply) => void>();
  private gitStatusByThread = new Map<string, GitStatus>();
  private gitOperations = new Map<
    string,
    { threadId: string; actionId: string; action: GitAction }
  >();
  private gitOperationStateByThread = new Map<string, GitOperationState>();
  private queries = new Map<
    string,
    { resolve: (value: ObjectValue) => void; reject: (error: Error) => void }
  >();

  readonly attachments = new AttachmentSession({
    metadata: () => {
      const capabilities = object(object(this.config.environment).capabilities);
      const files = object(capabilities.fileAttachments);
      return {
        accessKey: this.controlAccessKey(),
        origin: this.environment.url,
        allowed: this.hasControlAccess(),
        uploads: capabilities.attachmentUploads === true,
        maxFileBytes:
          typeof files.maxUploadBytes === "number" ? Math.min(FILE_LIMIT, files.maxUploadBytes) : 0,
      };
    },
    query: (tag, payload) => {
      if (this.queries.size >= 32)
        throw new Error("Too many requests are pending. Wait for them to finish.");
      const id = this.request(tag, payload);
      const promise = new Promise<ObjectValue>((resolve, reject) =>
        this.queries.set(id, { resolve, reject }),
      );
      return { id, promise };
    },
    cancel: (id) => {
      if (this.socket?.readyState === 1)
        this.socket.send(JSON.stringify({ _tag: "Interrupt", requestId: id }));
      this.queries.get(id)?.reject(new Error("This attachment request was cancelled."));
      this.queries.delete(id);
    },
    resolve: (threadId, viewKey, demand) => {
      if (threadId !== this.selected || viewKey !== this.toolViewKey(threadId)) return;
      return this.transcripts
        .get(threadId)
        ?.feed()
        .find((row) => row.message?.id === demand.messageId)
        ?.message?.attachments.find((item) => item.id === demand.attachmentId);
    },
  });

  closeRecoverable = false;
  closeReason = "";
  closeFailureKind = "";
  private hasCachedShell = false;
  private shellCacheRevision = 0;
  private workingExitGrace = new Map<string, { exitedAt: number; returnAt: number }>();
  private previouslyWorking = new Set<string>();
  private projectIconCache = new Map<
    string,
    { project: ObjectValue; faviconUrl: string; icon: ReturnType<typeof projectIcon> }
  >();
  private providerLookupCache:
    | {
        providersRef: unknown;
        settingsRef: unknown;
        map: Map<string, { driver: string; models: Map<string, string> }>;
      }
    | undefined;
  private threadStaticCache = new Map<
    string,
    {
      thread: ObjectValue;
      project: ObjectValue;
      faviconUrl: string;
      providersRef: unknown;
      settingsRef: unknown;
      scratchRoot: string;
      listed: boolean;
      settled: boolean;
      rawWorking: boolean;
      activityAt: number;
      unsettledAt: number;
      createdAtMillis: number;
      sendAt: number;
      settledAt: number;
      baseStatus: string;
      hasSnooze: boolean;
      wakeAt: number;
      limitResetAt: number;
      workStarted: string | null;
      statusStartedWorkingAt: number;
      statusStartedWaitingAt: number;
      provider: string;
      handoffProviders: string[];
      model: string;
      modelRevision: string;
      error: { message: string; time: string };
      search: { searchTerms: string[]; searchReferences: string[] };
      icon: ReturnType<typeof projectIcon>;
      prBadge: ReturnType<typeof threadPullBadge>;
      visit: ReturnType<typeof visitMetadata>;
      isScratch: boolean;
      scopedId: string;
      scopedProjectId: string;
      projectTitle: string;
      branch: string;
      title: string;
      pinRank: number;
      pinKey: string | null;
      activeOrderKey: string;
      canMarkUnread: boolean;
      followsAutoSettle: boolean;
      regeneratingTitle: boolean;
      defaultToolViewKey: string;
    }
  >();

  constructor(environment: EnvironmentInput) {
    this.environment = normalizeEnvironment({
      ...environment,
      status: environment.enabled ? "Connecting" : "Off",
      phase: environment.enabled ? "connecting" : "available",
      error: "",
      retryAttempt: 0,
      failureKind: "",
      detail: "",
    });
  }

  hydrateCachedShell(snapshot: { projects?: unknown[]; threads?: unknown[] }) {
    if (this.shellLive) return;
    const projects = records(snapshot.projects);
    const threads = records(snapshot.threads);
    if (projects.length === 0 && threads.length === 0) return;
    this.projects = new Map(projects.map((project) => [string(project.id), project]));
    this.shells = new Map(threads.map((thread) => [string(thread.id), thread]));
    this.hasCachedShell = true;
    this.environment.cached = true;
  }

  exportCachedShell(): { revision: number; projects: ObjectValue[]; threads: ObjectValue[] } | null {
    if (!this.shellLive && !this.hasCachedShell) return null;
    return {
      revision: this.shellCacheRevision,
      projects: [...this.projects.values()],
      threads: [...this.shells.values()],
    };
  }

  hasShellSnapshot(): boolean {
    return this.shellLive || this.hasCachedShell;
  }

  shellCacheRevisionValue(): number {
    return this.shellCacheRevision;
  }

  private request(tag: string, payload: unknown): string {
    if (!this.socket || this.socket.readyState !== 1)
      throw new Error("This environment is disconnected. Reconnect before sending.");
    const id = String(++this.nextId);
    this.socket.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    return id;
  }

  private query(tag: string, payload: unknown): Promise<ObjectValue> {
    if (this.queries.size >= 32)
      throw new Error("Too many requests are pending. Wait for them to finish.");
    const id = this.request(tag, payload);
    return new Promise((resolve, reject) => this.queries.set(id, { resolve, reject }));
  }


  private cwdForThread(threadId: string): string {
    const shell = this.shells.get(threadId);
    if (!shell) throw new Error("This thread is no longer available.");
    const cwd =
      string(shell.worktreePath) ||
      string(this.projects.get(string(shell.projectId))?.workspaceRoot);
    if (!cwd) throw new Error("This thread has no available workspace.");
    return cwd;
  }

  async searchThreadMessages(raw: string, projectId: string) {
    const query = raw.trim().slice(0, 200).trim();
    if (!needsServerMessageSearch(query)) return [];
    const result = await this.query("orchestration.searchThreads", {
      query, limit: 50,
    });
    const seen = new Set<string>();
    return records(result.matches).slice(0, 50).flatMap(match => {
      const id = string(match.threadId);
      const shell = this.shells.get(id);
      const snippet = string(match.snippet).trim().slice(0, 240);
      if (!shell || shell.archivedAt || shell.deletedAt || seen.has(id) || !snippet ||
          match.projectId !== shell.projectId || (projectId && shell.projectId !== projectId) ||
          (match.source !== "user" && match.source !== "assistant")) return [];
      seen.add(id);
      return [{ id: scopedThreadId(this.environment.id, id), snippet, source: match.source, messageId: string(match.messageId) }];
    });
  }

  private composerCatalogProvider(value: unknown, cwd: string): ComposerProviderCatalog {
    const raw = object(value);
    const instanceId = string(raw.instanceId);
    const driver = string(raw.driver);
    const snapshots = records(raw.workspaceSnapshots);
    const snapshot = snapshots.find((entry) => string(entry.cwd) === cwd);
    const commands = records(snapshot?.slashCommands ?? raw.slashCommands)
      .map((entry) => ({ name: string(entry.name), description: string(entry.description) }))
      .filter((entry) => entry.name);
    const skills = records(snapshot?.skills ?? raw.skills)
      .map((entry) => ({
        name: string(entry.name),
        path: string(entry.path),
        description: string(entry.description) || undefined,
        shortDescription: string(entry.shortDescription) || undefined,
        displayName: string(entry.displayName) || undefined,
        scope: string(entry.scope) || undefined,
        enabled: entry.enabled !== false,
        ...(typeof entry.userInvocable === "boolean" ? { userInvocable: entry.userInvocable } : {}),
        ...(typeof entry.userInvocationOnly === "boolean"
          ? { userInvocationOnly: entry.userInvocationOnly }
          : {}),
      }))
      .filter((entry) => entry.name && entry.path);
    const models = records(raw.models)
      .map((entry) => ({
        instanceId,
        slug: string(entry.slug),
        name: string(entry.name) || string(entry.shortName) || string(entry.slug),
        shortName: string(entry.shortName) || undefined,
        provider: driver,
        available: entry.available !== false,
        legacy: entry.isLegacy === true || entry.legacy === true,
        hidden: entry.hidden === true,
      }))
      .filter((entry) => entry.slug);
    return { instanceId, driver, slashCommands: commands, skills, models };
  }

  /**
   * Returns the provider and model catalog used by the composer. Workspace
   * snapshots are selected by cwd, so slash commands and skills are scoped to
   * the same project the draft will send to.
   */
  composerProviderCatalog(target: ComposerCatalogTarget): {
    cwd: string;
    selected: ComposerProviderCatalog | null;
    providers: ComposerProviderCatalog[];
  } {
    const cwd = target.cwd || this.cwdForThread(target.threadId);
    const shell = this.shells.get(target.threadId);
    const selectedInstance =
      target.instanceId || string(object(shell?.modelSelection).instanceId);
    const providers = records(this.config.providers).map((provider) =>
      this.composerCatalogProvider(provider, cwd),
    );
    const selected =
      providers.find((provider) => provider.instanceId === selectedInstance) ??
      (selectedInstance ? null : providers[0] ?? null);
    return { cwd, selected, providers };
  }

  /** Request a fresh cwd-scoped provider catalog before opening the menu. */
  async refreshComposerProviderCatalog(target: ComposerCatalogTarget): Promise<{
    cwd: string;
    selected: ComposerProviderCatalog | null;
    providers: ComposerProviderCatalog[];
  }> {
    const cwd = target.cwd || this.cwdForThread(target.threadId);
    const current = this.composerProviderCatalog({ ...target, cwd });
    const instanceId = target.instanceId || current.selected?.instanceId;
    const result = await this.query("server.refreshProviders", {
      ...(instanceId ? { instanceId } : {}),
      cwd,
      fresh: true,
      workspaceSnapshotsOnDemand: true,
      providerCatalogsOnDemand: true,
    });
    const providers = records(result.providers).map((provider) =>
      this.composerCatalogProvider(provider, cwd),
    );
    const selected =
      providers.find((provider) => provider.instanceId === instanceId) ??
      current.selected ??
      providers[0] ??
      null;
    return { cwd, selected, providers };
  }

  async searchComposerEntries(cwd: string, query: string, limit = 100): Promise<{
    entries: { path: string; kind: string }[];
    truncated: boolean;
  }> {
    const result = await this.query("projects.searchEntries", {
      cwd,
      query,
      limit,
    });
    return {
      entries: records(result.entries)
        .map((entry) => ({ path: string(entry.path), kind: string(entry.kind) || "file" }))
        .filter((entry) => entry.path),
      truncated: result.truncated === true,
    };
  }

  async searchComposerPaths(cwd: string, query: string, limit = 20): Promise<ComposerCommandItem[]> {
    const result = await this.searchComposerEntries(cwd, query, Math.max(limit, 100));
    return buildComposerPathItems(result.entries, query, limit);
  }

  private normalizePullRequest(value: unknown): PullRequestSummary | null {
    return normalizePullRequestSummary(value);
  }

  private normalizeGitStatus(cwd: string, value: ObjectValue): GitStatus {
    return { ...normalizeGitStatus({ ...value, cwd }), cwd };
  }

  gitStatus(threadId: string): GitStatus | null {
    return this.gitStatusByThread.get(threadId) ?? null;
  }

  gitOperationState(threadId: string): GitOperationState {
    return this.gitOperationStateByThread.get(threadId) ?? { status: "idle" };
  }

  subscriptionLimits() {
    return this.configReady && this.environment.status === "Connected"
      ? limitReports(this.environment.id, this.environment.label, this.config.providers, this.config.usageLimitSources)
      : [];
  }

  async readUsageRaw(window: ReturnType<typeof usageWindow>, refresh: boolean): Promise<ObjectValue> {
    return this.query("server.getUsageSummary", {
      ...window,
      ...(refresh ? { awaitRefresh: true } : {}),
    });
  }

  async readUsage(window: ReturnType<typeof usageWindow>, refresh: boolean) {
    const summary = await this.readUsageRaw(window, refresh);
    return { ...usageTotals(summary), chart: usageChart(summary.buckets, window) };
  }

  async refreshUsageLimits(): Promise<void> {
    const result = await this.query("server.refreshProviders", { limitsOnly: true });
    if (Array.isArray(result.providers)) {
      this.config = { ...this.config, providers: result.providers };
    }
    if (Array.isArray(result.usageLimitSources)) {
      this.config = { ...this.config, usageLimitSources: result.usageLimitSources };
    }
  }

  async grantUsageAccess(instanceId: string, driver: string, access: "allowed" | "denied"): Promise<void> {
    const existing = object(object(object(this.config.settings).providerInstances)[instanceId]);
    await this.query("server.updateSettings", {
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        instanceId,
        instance: {
          ...existing,
          driver: string(existing.driver) || driver,
          usageAccess: access,
        },
      },
    });
  }

  async updateServerSettings(patch: ObjectValue): Promise<void> {
    const result = await this.query("server.updateSettings", { patch });
    const nextSettings = object(result.settings);
    this.config = {
      ...this.config,
      settings: Object.keys(nextSettings).length > 0 ? nextSettings : { ...object(this.config.settings), ...patch },
    };
  }

  serverOverview() {
    const settings = object(this.config.settings);
    const envMeta = object(this.config.environment);
    const platform = object(envMeta.platform);
    const providers = records(this.config.providers).map((p) => {
      const auth = object(p.auth);
      return {
        environmentId: this.environment.id,
        environmentLabel: this.environment.label,
        instanceId: string(p.instanceId),
        driver: string(p.driver),
        displayName: string(p.displayName) || string(p.driver),
        enabled: p.enabled === true,
        installed: p.installed === true,
        availability: string(p.availability) || (p.installed === true ? "available" : "unavailable"),
        version: string(p.version),
        plan: string(auth.plan),
        accentColor: string(p.accentColor),
      };
    });
    const autoSettle = object(settings.autoSettle);
    const worktrees = object(settings.worktrees);
    return {
      environmentId: this.environment.id,
      environmentLabel: this.environment.label,
      machineSymbol: this.environment.machineSymbol,
      connected: this.environment.status === "Connected" && this.configReady,
      serverVersion: string(envMeta.version) || string(this.config.version),
      os: string(platform.os),
      defaultRuntimeMode: string(settings.defaultRuntimeMode) || "full-access",
      defaultWorkspaceMode: string(settings.defaultWorkspaceMode) || "worktree",
      pullRequestRouting: string(settings.pullRequestRouting) || "read_and_act",
      linkedEnvironmentsEnabled: settings.linkedEnvironmentsEnabled === true,
      autoSettleMerged: autoSettle.onPullRequestMerged === true || settings.autoSettleMerged === true,
      autoSettleInactiveDays: Number(autoSettle.inactiveDays ?? settings.autoSettleInactiveDays) || 0,
      worktreeStartFromRemote: worktrees.startFromRemote !== false,
      worktreeBranchPrefix: string(worktrees.branchPrefix) || string(settings.worktreeBranchPrefix),
      newProjectsRoot: string(this.config.newProjectsRoot) || string(settings.addProjectBaseDirectory),
      ghqCloneLayout: settings.ghqCloneLayout === true,
      providers,
    };
  }

  async listArchivedThreads(): Promise<
    Array<{
      id: string;
      serverThreadId: string;
      environmentId: string;
      environmentLabel: string;
      machineSymbol: string;
      projectId: string;
      projectTitle: string;
      projectIconKind: string;
      projectIconValue: string;
      projectIconColor: string;
      projectFavicon: string;
      title: string;
      branch: string;
      archivedAt: number;
      updatedAt: number;
      accessKey: string;
    }>
  > {
    let rawThreads: ObjectValue[] = [];
    const projectMap = new Map<string, ObjectValue>(this.projects);
    try {
      const snapshot = await this.query("orchestration.getArchivedShellSnapshot", {});
      for (const proj of records(snapshot.projects)) {
        const pid = string(proj.id);
        if (pid && !projectMap.has(pid)) projectMap.set(pid, proj);
      }
      rawThreads = records(snapshot.threads);
    } catch {
      rawThreads = [...this.shells.values()].filter((row) => Boolean(row.archivedAt) && !row.deletedAt);
    }
    const accessKey = this.controlAccessKey();
    return rawThreads
      .filter((row) => !row.deletedAt && Boolean(row.archivedAt))
      .map((row) => {
        const serverThreadId = string(row.id);
        const projectId = string(row.projectId);
        const proj = projectMap.get(projectId) ?? {};
        const icon = projectIcon(proj);
        const favicon = !proj.projectIcon ? (this.favicons.get(projectId)?.url ?? "") : "";
        return {
          id: scopedThreadId(this.environment.id, serverThreadId),
          serverThreadId,
          environmentId: this.environment.id,
          environmentLabel: this.environment.label,
          machineSymbol: this.environment.machineSymbol,
          projectId: scopedThreadId(this.environment.id, projectId),
          projectTitle: string(proj.title) || "No project",
          projectIconKind: icon.projectIconKind,
          projectIconValue: icon.projectIcon,
          projectIconColor: icon.projectIconColor,
          projectFavicon: favicon,
          title: string(row.title) || "Untitled thread",
          branch: string(row.branch),
          archivedAt: timestamp(row.archivedAt) || timestamp(row.updatedAt),
          updatedAt: timestamp(row.updatedAt) || timestamp(row.createdAt),
          accessKey,
        };
      });
  }

  async refreshStatusAt(cwd: string, localOnly = false): Promise<GitStatus> {
    const result = await this.query("vcs.refreshStatus", { cwd, ...(localOnly ? { localOnly } : {}) });
    return this.normalizeGitStatus(cwd, result);
  }

  async refreshGitStatus(threadId: string, localOnly = false): Promise<GitStatus> {
    const cwd = this.cwdForThread(threadId);
    try {
      const status = await this.refreshStatusAt(cwd, localOnly);
      this.gitStatusByThread.set(threadId, status);
      return status;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Git status could not be loaded.";
      const status: GitStatus = {
        cwd,
        isRepo: false,
        canWrite: false,
        refName: null,
        isDefaultRef: false,
        hasWorkingTreeChanges: false,
        hasUpstream: false,
        hasPrimaryRemote: false,
        aheadCount: 0,
        behindCount: 0,
        aheadOfDefaultCount: 0,
        branchChanges: null,
        workingTree: { files: [] },
        pr: null,
        pullRequest: null,
        unavailableReason: message,
      };
      this.gitStatusByThread.set(threadId, status);
      throw error;
    }
  }

  pullAt(cwd: string): Promise<ObjectValue> {
    return this.query("vcs.pull", { cwd });
  }

  async pullGit(threadId: string): Promise<ObjectValue> {
    const result = await this.pullAt(this.cwdForThread(threadId));
    await this.refreshGitStatus(threadId, true).catch(() => {});
    return result;
  }

  listGitRefs(threadId: string, options: ListRefsWireOptions = {}): Promise<ObjectValue> {
    return this.listRefsAt(this.cwdForThread(threadId), options);
  }

  listRefsAt(cwd: string, options: ListRefsWireOptions = {}): Promise<ObjectValue> {
    return this.query("vcs.listRefs", {
      cwd,
      ...(options.query ? { query: options.query } : {}),
      ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
      ...(options.includeMatchingRemoteRefs === undefined
        ? {}
        : { includeMatchingRemoteRefs: options.includeMatchingRemoteRefs }),
      ...(options.refKind ? { refKind: options.refKind } : {}),
      ...(options.refresh === undefined ? {} : { refresh: options.refresh }),
      ...(options.limit === undefined ? {} : { limit: options.limit }),
    });
  }

  switchRefAt(cwd: string, refName: string): Promise<ObjectValue> {
    return this.query("vcs.switchRef", { cwd, refName });
  }

  async switchGitRef(threadId: string, refName: string): Promise<ObjectValue> {
    const result = await this.switchRefAt(this.cwdForThread(threadId), refName);
    await this.refreshGitStatus(threadId, true).catch(() => {});
    return result;
  }

  async listPullRequests(state = "open", involvement = "all", search = "", page: PullPageRequest = {limit:30}, projectId?: string, labels: string[] = [], author = ""): Promise<ObjectValue> {
    if (!["open", "closed", "merged", "all"].includes(state) || !["all", "reviewing", "authored"].includes(involvement)) throw new Error("Unknown pull request filter.");
    return this.query("pullRequests.list", { state, involvement, ...page, ...pullSearch(search,labels,author), ...(projectId ? {projectId} : {}) });
  }

  async listPullRequestStats(refs: Array<{ projectId: string; host?: string; repository: string; number: number }>): Promise<ObjectValue> {
    if (refs.length === 0) return { stats: [] };
    return this.query("pullRequests.listStats", { refs: refs.slice(0, 100) });
  }

  async commentPullRequest(projectId: string, repository: string, number: number, body: string, host?: string): Promise<ObjectValue> {
    return this.query("pullRequests.comment", {
      ...(host ? { host } : {}),
      projectId,
      repository,
      number,
      body,
    });
  }

  async submitPullRequestReview(
    projectId: string,
    repository: string,
    number: number,
    verdict: "comment" | "approve" | "request-changes",
    body: string,
    host?: string,
    expectedHeadSha?: string,
  ): Promise<ObjectValue> {
    return this.query("pullRequests.submitReview", {
      ...(host ? { host } : {}),
      ...(expectedHeadSha ? { expectedHeadSha } : {}),
      projectId,
      repository,
      number,
      verdict,
      body,
      comments: [],
    });
  }

  async runPullRequestAction(
    projectId: string,
    repository: string,
    number: number,
    action: "merge" | "ready" | "draft" | "close" | "reopen" | "delete-branch" | "update-branch",
    host?: string,
    mergeMethod?: "merge" | "squash" | "rebase",
    expectedHeadSha?: string,
  ): Promise<ObjectValue> {
    return this.query("pullRequests.runAction", {
      ...(host ? { host } : {}),
      ...(mergeMethod ? { mergeMethod } : {}),
      ...(expectedHeadSha ? { expectedHeadSha } : {}),
      projectId,
      repository,
      number,
      action,
    });
  }

  async pullRequestDetail(projectId: string, repository: string, number: number, host?: string, allowStale = true): Promise<ObjectValue> {
    return this.query("pullRequests.detail", {
      ...(host ? { host } : {}),
      projectId,
      repository,
      number,
      allowStale,
    });
  }

  async pullFilterOptions(kind:string, query:string, projectId?:string): Promise<ObjectValue> {
    if (kind !== "labels" && kind !== "authors") throw new Error("Unknown pull request option kind.");
    const text = query.trim().slice(0,100);
    return this.query("pullRequests.filterOptions",{kind,...(text ? {query:text} : {}),...(projectId ? {projectId} : {})});
  }

  async pullFilesViewed(projectId: string, repository: string, number: number, host: string) {
    return this.query("pullRequests.filesViewed", { projectId, repository, number, host });
  }

  async pullThreadComments(projectId:string,repository:string,number:number,host:string,threadId:string,cursor:string) {
    return this.query("pullRequests.threadComments",{projectId,repository,number,host,threadId,cursor});
  }

  async changePullDiscussion(ref: {projectId:string; repository:string; number:number; host:string; threadId:string}, change: {body:string} | {resolved:boolean}) {
    await this.query("body" in change ? "pullRequests.replyToThread" : "pullRequests.setThreadResolution", {...ref,...change});
  }

  async setPullFileViewed(projectId: string, repository: string, number: number, host: string, path: string, viewed: boolean) {
    await this.query("pullRequests.setFilesViewed", {projectId,repository,number,host,files:[{path,viewed}]});
  }

  async pullRequestActivity(
    projectId: string,
    repository: string,
    number: number,
    host?: string,
    allowStale = true,
  ): Promise<ObjectValue> {
    return this.query("pullRequests.activity", {
      ...(host ? { host } : {}),
      projectId,
      repository,
      number,
      allowStale,
    });
  }

  async createGitRef(threadId: string, refName: string, switchRef = true): Promise<ObjectValue> {
    const cwd = this.cwdForThread(threadId);
    const result = await this.query("vcs.createRef", { cwd, refName, switchRef });
    await this.refreshGitStatus(threadId, true).catch(() => {});
    return result;
  }

  async createGitWorktree(threadId: string, baseRef: string, newRefName: string): Promise<ObjectValue> {
    const shell = this.shells.get(threadId);
    const project = this.projects.get(string(shell?.projectId));
    const cwd = string(project?.workspaceRoot) || this.cwdForThread(threadId);
    const result = await this.query("vcs.createWorktree", {
      cwd,
      refName: baseRef,
      newRefName,
      path: null,
    });
    await this.refreshGitStatus(threadId, true).catch(() => {});
    return result;
  }

  async updateThreadMetadata(
    threadId: string,
    patch: {
      branch?: string | null;
      worktreePath?: string | null;
      title?: string;
      linkedPullRequest?: ObjectValue | null;
    },
  ): Promise<Reply> {
    const id = this.request("orchestration.dispatchCommand", {
      type: "thread.metadata.update",
      commandId: crypto.randomUUID(),
      threadId,
      ...patch,
    });
    return new Promise((resolve) => this.replies.set(id, resolve));
  }

  async runGitAction(threadId: string, input: GitActionInput): Promise<ObjectValue> {
    const cwd = this.cwdForThread(threadId);
    const payload = {
      actionId: input.actionId,
      cwd,
      action: input.action,
      ...(input.commitMessage ? { commitMessage: input.commitMessage } : {}),
      ...(input.featureBranch === undefined ? {} : { featureBranch: input.featureBranch }),
      ...(input.filePaths?.length ? { filePaths: [...input.filePaths] } : {}),
      threadId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
    };
    const id = this.request("git.runStackedAction", payload);
    this.gitOperations.set(id, { threadId, actionId: input.actionId, action: input.action });
    this.gitOperationStateByThread.set(threadId, {
      status: "running",
      actionId: input.actionId,
      action: input.action,
      phase: "",
      message: "Starting source control action",
    });
    const query = new Promise<ObjectValue>((resolve, reject) => this.queries.set(id, { resolve, reject }));
    try {
      const value = await query;
      const current = this.gitOperationStateByThread.get(threadId);
      const result = current?.status === "succeeded" ? current.result : value;
      this.gitOperationStateByThread.set(threadId, {
        status: "succeeded",
        actionId: input.actionId,
        action: input.action,
        result,
      });
      await this.refreshGitStatus(threadId, true).catch(() => {});
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : "Git action failed.";
      this.gitOperationStateByThread.set(threadId, {
        status: "failed",
        actionId: input.actionId,
        action: input.action,
        error: message,
      });
      throw error;
    } finally {
      this.gitOperations.delete(id);
    }
  }



  private terminalKey(threadId: string, terminalId: string): string {
    return `${threadId}\u0000${terminalId}`;
  }

  private terminalSummary(value: unknown, previous?: TerminalSession): TerminalSession | null {
    const summary = object(value);
    const threadId = string(summary.threadId) || previous?.threadId || "";
    const terminalId = string(summary.terminalId) || previous?.terminalId || "";
    if (!threadId || !terminalId) return null;
    return {
      threadId,
      terminalId,
      cwd: string(summary.cwd) || previous?.cwd || "",
      worktreePath: string(summary.worktreePath) || previous?.worktreePath || "",
      status: (string(summary.status) || previous?.status || "starting") as TerminalSession["status"],
      hasRunningSubprocess:
        typeof summary.hasRunningSubprocess === "boolean"
          ? summary.hasRunningSubprocess
          : (previous?.hasRunningSubprocess ?? false),
      label: terminalLabel(terminalId, string(summary.label) || previous?.label || ""),
      displayLabel: terminalLabel(
        terminalId,
        string(summary.label) || previous?.displayLabel || previous?.label || "",
      ),
      updatedAt: string(summary.updatedAt) || previous?.updatedAt || "",
      output: previous?.output || "",
      error: previous?.error || "",
    };
  }

  terminalSessions(threadId: string): TerminalSession[] {
    return [...this.terminals.values()]
      .filter((terminal) => terminal.threadId === threadId)
      .sort((left, right) =>
        left.terminalId.localeCompare(right.terminalId, undefined, { numeric: true }),
      )
      .map((terminal) => ({ ...terminal }));
  }

  terminal(threadId: string, terminalId: string): TerminalSession | null {
    const value = this.terminals.get(this.terminalKey(threadId, terminalId));
    return value ? { ...value } : null;
  }

  terminalWorkspace(threadId: string): { cwd: string; worktreePath: string; projectRoot: string } | null {
    const thread = this.shells.get(threadId);
    if (!thread) return null;
    const project = this.projects.get(string(thread.projectId));
    const worktreePath = string(thread.worktreePath);
    const cwd = worktreePath || string(project?.workspaceRoot);
    return cwd ? { cwd, worktreePath, projectRoot: string(project?.workspaceRoot) } : null;
  }

  terminalProjectScripts(threadId: string): ProjectScript[] {
    const thread = this.shells.get(threadId);
    const project = thread ? this.projects.get(string(thread.projectId)) : undefined;
    const projectScripts = records(project?.scripts);
    const settings = object(this.config.settings);
    const projectId = string(project?.id);
    const projectOverride = object(object(settings.projectSettingsOverrides)[projectId]).defaultProjectScripts;
    const defaultScripts = records(settings.defaultProjectScripts);
    // Match Expo's project-script resolution, including the newer folded
    // settings and the legacy per-project override map.
    const scripts =
      projectOverride !== undefined
        ? records(projectOverride)
        : settings.projectSettingsFolded === true
          ? defaultScripts
          : (() => {
              const legacy = object(settings.projectScriptOverrides)[projectId];
              if (legacy === null) return defaultScripts;
              if (legacy !== undefined) return records(legacy);
              return projectScripts.length > 0 ? projectScripts : defaultScripts;
            })();
    return scripts.map((script, index) => ({
      id: string(script.id) || `script-${index + 1}`,
      label: projectScriptLabel(script, `Script ${index + 1}`),
      command: string(script.command),
      icon: string(script.icon) || "play",
      runOnWorktreeCreate: script.runOnWorktreeCreate === true,
      runOnSettle: script.runOnSettle === true,
      stopOnSettle: script.stopOnSettle === true,
    }));
  }

  attachTerminal(
    threadId: string,
    terminalId: string,
    input: { cwd?: string; worktreePath?: string; cols?: number; rows?: number } = {},
  ): TerminalSession {
    const key = this.terminalKey(threadId, terminalId);
    const current = this.terminals.get(key);
    if (!this.terminalRequestIds.has(key) && this.socket?.readyState === 1) {
      const requestId = this.request("terminal.attach", {
        threadId,
        terminalId,
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
        ...(input.cols ? { cols: input.cols } : {}),
        ...(input.rows ? { rows: input.rows } : {}),
        restartIfNotRunning: true,
      });
      this.terminalRequestIds.set(key, requestId);
      this.terminalRequests.set(requestId, { threadId, terminalId });
    }
    const next =
      current && (current.status === "exited" || current.status === "closed" || current.status === "error")
        ? { ...current, status: "starting" as const, error: "" }
        : current ??
      ({
        threadId,
        terminalId,
        cwd: input.cwd ?? this.terminalWorkspace(threadId)?.cwd ?? "",
        worktreePath: input.worktreePath ?? this.terminalWorkspace(threadId)?.worktreePath ?? "",
        status: "starting",
        hasRunningSubprocess: false,
        label: terminalLabel(terminalId, ""),
        displayLabel: terminalLabel(terminalId, ""),
        updatedAt: "",
        output: "",
        error: "",
      } satisfies TerminalSession);
    this.terminals.set(key, next);
    if (!this.terminalOutputStates.has(key)) this.terminalOutputStates.set(key, EMPTY_TERMINAL_OUTPUT);
    return { ...next };
  }

  observeTerminal(threadId: string, terminalId: string): TerminalSession {
    const key = this.terminalKey(threadId, terminalId);
    const current = this.terminals.get(key);
    if (!this.terminalRequestIds.has(key) && this.socket?.readyState === 1) {
      const requestId = this.request("terminal.observe", { threadId, terminalId });
      this.terminalRequestIds.set(key, requestId);
      this.terminalRequests.set(requestId, { threadId, terminalId });
    }
    const next =
      current ??
      ({
        threadId,
        terminalId,
        cwd: "",
        worktreePath: "",
        status: "starting",
        hasRunningSubprocess: false,
        label: terminalLabel(terminalId, ""),
        displayLabel: terminalLabel(terminalId, ""),
        updatedAt: "",
        output: "",
        error: "",
      } satisfies TerminalSession);
    this.terminals.set(key, next);
    if (!this.terminalOutputStates.has(key)) this.terminalOutputStates.set(key, EMPTY_TERMINAL_OUTPUT);
    return { ...next };
  }

  async openTerminal(
    threadId: string,
    terminalId: string,
    cwd: string,
    worktreePath: string,
    cols = 80,
    rows = 24,
    env: Record<string, string> = {},
    stopOnSettle = false,
  ): Promise<Reply> {
    try {
      await this.query("terminal.open", {
        threadId,
        terminalId,
        cwd,
        worktreePath: worktreePath || null,
        cols,
        rows,
        ...(Object.keys(env).length > 0 ? { env } : {}),
        ...(stopOnSettle ? { stopOnSettle: true } : {}),
      });
      this.attachTerminal(threadId, terminalId, { cwd, worktreePath, cols, rows });
      return { ok: true, error: "" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "Could not open terminal." };
    }
  }

  async writeTerminal(threadId: string, terminalId: string, data: string): Promise<Reply> {
    try {
      await this.query("terminal.write", { threadId, terminalId, data });
      return { ok: true, error: "" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "Could not write to terminal." };
    }
  }

  async resizeTerminal(threadId: string, terminalId: string, cols: number, rows: number): Promise<Reply> {
    try {
      await this.query("terminal.resize", { threadId, terminalId, cols, rows });
      return { ok: true, error: "" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "Could not resize terminal." };
    }
  }

  async clearTerminal(threadId: string, terminalId: string): Promise<Reply> {
    try {
      await this.query("terminal.clear", { threadId, terminalId });
      const key = this.terminalKey(threadId, terminalId);
      this.terminalOutputStates.set(key, EMPTY_TERMINAL_OUTPUT);
      const current = this.terminals.get(key);
      if (current) this.terminals.set(key, { ...current, output: "" });
      return { ok: true, error: "" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "Could not clear terminal." };
    }
  }

  async closeTerminal(threadId: string, terminalId: string): Promise<Reply> {
    try {
      await this.query("terminal.close", { threadId, terminalId, deleteHistory: true });
      const key = this.terminalKey(threadId, terminalId);
      this.terminals.delete(key);
      this.terminalOutputStates.delete(key);
      return { ok: true, error: "" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : "Could not close terminal." };
    }
  }

  async runTerminalScript(threadId: string, scriptId: string): Promise<Reply & { terminalId: string }> {
    const script = this.terminalProjectScripts(threadId).find((entry) => entry.id === scriptId);
    const workspace = this.terminalWorkspace(threadId);
    if (!script || !workspace) return { ok: false, error: "This project script is unavailable.", terminalId: "" };
    const sessions = this.terminalSessions(threadId);
    const ids = sessions.map((entry) => entry.terminalId);
    const hasRunningTerminal = sessions.some(
      (entry) => entry.status === "running" || entry.status === "starting",
    );
    let terminalId = "term-1";
    if (hasRunningTerminal) {
      let index = 1;
      while (ids.includes(`term-${index}`)) index += 1;
      terminalId = `term-${index}`;
    }
    const opened = await this.openTerminal(
      threadId,
      terminalId,
      workspace.cwd,
      workspace.worktreePath,
      80,
      24,
      {
        ...(workspace.projectRoot ? { T3CODE_PROJECT_ROOT: workspace.projectRoot } : {}),
        ...(workspace.worktreePath ? { T3CODE_WORKTREE_PATH: workspace.worktreePath } : {}),
      },
      script.stopOnSettle,
    );
    if (!opened.ok) return { ...opened, terminalId };
    // A leading space keeps the command out of Bash/zsh history when the host
    // enables HIST_IGNORE_SPACE, and carriage return matches the native PTY.
    return { ...(await this.writeTerminal(threadId, terminalId, ` ${script.command}\r`)), terminalId };
  }


  threadRefs() {
    return [...this.shells]
      .filter(([, thread]) => !thread.deletedAt)
      .map(([threadId]) => ({ environmentId: this.environment.id, threadId }));
  }

  async fileLinkPath(threadId: string, path: string): Promise<string> {
    const shell = this.shells.get(threadId);
    if (!shell) throw new Error("This thread is no longer available.");
    const cwd =
      string(shell.worktreePath) ||
      string(this.projects.get(string(shell.projectId))?.workspaceRoot);
    if (!cwd) throw new Error("This thread has no available workspace.");
    if (path.startsWith("~/")) {
      const home = /^(\/Users\/[^/]+|\/home\/[^/]+)/.exec(cwd)?.[1];
      if (home) return `${home}/${path.slice(2)}`;
    }
    if (/[\\/]/.test(path)) return path;
    const result = await this.query("projects.searchEntries", {
      cwd,
      query: path,
      limit: 100,
      kind: "file",
    });
    const matches = records(result.entries)
      .map((entry) => string(entry.path))
      .filter((entry) => entry.split("/").at(-1) === path);
    if (matches.includes(path)) return path;
    if (matches.length === 1 && result.truncated !== true) return matches[0]!;
    if (matches.length > 1 || result.truncated === true)
      throw new Error("This file name is ambiguous. Open a link with its full path.");
    return path;
  }

  async inspect(threadId: string, kind: string, path: string): Promise<Inspection> {
    return this.inspectAt(this.cwdForThread(threadId), kind, path);
  }

  async inspectAt(cwd: string, kind: string, path: string): Promise<Inspection> {
    if (!cwd) throw new Error("This thread has no available workspace.");
    if (kind === "file") {
      const result = await this.query("projects.readFile", { cwd, relativePath: path });
      return {
        ok: true,
        error: "",
        title: string(result.relativePath),
        body:
          string(result.contents) +
          (result.truncated === true ? "\n\nFile preview truncated." : ""),
        items: [],
      };
    }
    if (kind === "files") {
      const result = await this.query("projects.listEntries", { cwd, directoryPath: path });
      return {
        ok: true,
        error: "",
        title: "Files",
        body: `${cwd}${path ? `/${path}` : ""}${result.truncated === true ? "\nResults truncated." : ""}`,
        items: sortInspectionItems(
          records(result.entries).map((entry) => ({
            id: string(entry.path),
            label: string(entry.path).split("/").at(-1) || string(entry.path),
            detail: entry.ignored === true ? "Ignored" : string(entry.path),
            kind: string(entry.kind),
          })),
        ),
      };
    }
    if (kind === "git") {
      const result = await this.query("vcs.refreshStatus", { cwd, localOnly: true });
      if (result.isRepo !== true)
        return {
          ok: true,
          error: "",
          title: "Source Control",
          body: `${cwd}\nThis workspace is not a repository.`,
          items: [],
        };
      const workingTree = object(result.workingTree);
      return {
        ok: true,
        error: "",
        title: "Source Control",
        body: `${string(workingTree.rootPath) || cwd}\n${result.hasWorkingTreeChanges === true ? "Uncommitted changes" : "Working tree clean"}`,
        items: [
          {
            id: "branch",
            label: string(result.refName) || "Detached HEAD",
            detail: result.isDefaultRef === true ? "Default branch" : "Current branch",
            kind: "info",
          },
          {
            id: "upstream",
            label: "Upstream",
            detail:
              result.hasUpstream === true
                ? `${Number(result.aheadCount ?? 0)} ahead · ${Number(result.behindCount ?? 0)} behind`
                : "No upstream configured",
            kind: "info",
          },
          ...records(workingTree.files).map((file) => ({
            id: string(file.path),
            label: string(file.path),
            detail: `+${Number(file.insertions ?? 0)} −${Number(file.deletions ?? 0)}`,
            kind: "file",
          })),
        ],
      };
    }
    throw new Error("This inspector is not available.");
  }

  async turnDiff(threadId: string, turnCount: number, fromTurnCount = turnCount - 1): Promise<string> {
    if (!this.shells.has(threadId)) throw new Error("This thread is no longer available.");
    if (!Number.isSafeInteger(turnCount) || turnCount < 1 || !Number.isSafeInteger(fromTurnCount) || fromTurnCount < 0 || fromTurnCount >= turnCount)
      throw new Error("This checkpoint is unavailable.");
    const result = await this.query("orchestration.getTurnDiff", {
      threadId,
      fromTurnCount,
      toTurnCount: turnCount,
      ignoreWhitespace: false,
    });
    return string(result.diff);
  }

  open(socket: SessionSocket) {
    this.pinUndo = undefined;
    this.snoozeUndo = undefined;
    this.settleUndo = undefined;
    this.snoozeRestore = undefined;
    this.controlEpoch++;
    this.controlGrant = false;
    this.clearToolPanels();
    for (const history of this.transcripts.values()) history.disconnect();
    this.shellLive = false;
    this.terminalMetadataRequest = "";
    this.terminals.clear();
    this.terminalRequests.clear();
    this.terminalRequestIds.clear();
    this.terminalOutputStates.clear();
    this.switching = undefined;
    this.threadRequest = "";
    this.configReady = false;
    this.configRequest = "";
    this.faviconRequests.clear();
    this.favicons.clear();
    this.clonesRequest = "";
    this.clones = null;
    this.closeRecoverable = false;
    this.closeReason = "";
    this.closeFailureKind = "";
    this.socket = socket;
    this.environment.status = "Connected";
    this.environment.phase = "connected";
    this.environment.error = "";
    this.environment.retryAttempt = 0;
    this.environment.failureKind = "";
    this.environment.detail = "";
    this.shellRequest = this.request("orchestration.subscribeShell", {});
    this.configRequest = this.request("subscribeServerConfig", {
      workspaceSnapshotsOnDemand: true,
      providerCatalogsOnDemand: true,
      usageLimitSources: true,
      usageLimitsCommand: true,
    });
    try {
      this.terminalMetadataRequest = this.request("subscribeTerminalMetadata", {});
    } catch {
      this.terminalMetadataRequest = "";
    }
  }

  select(threadId: string) {
    if (threadId === this.selected && this.threadRequest) return;
    if (threadId !== this.selected) this.clearToolPanels();
    this.switching = undefined;
    this.selected = threadId;
    if (!this.socket || this.socket.readyState !== 1) return;
    if (this.threadRequest)
      this.socket.send(JSON.stringify({ _tag: "Interrupt", requestId: this.threadRequest }));
    this.threadRequest = "";
    this.subscribeSelected();
  }

  private subscribeSelected() {
    if (!this.selected || this.threadRequest || !this.configReady || this.socket?.readyState !== 1)
      return;
    let history = this.transcripts.get(this.selected);
    if (!history) {
      history = new ThreadHistory(this.selected);
      this.transcripts.set(this.selected, history);
    }
    if (history.deleted) return;
    const completion = this.config.threadResumeCompletionMarker === true;
    history.subscribing(completion);
    this.threadRequest = this.request("orchestration.subscribeThread", {
      threadId: this.selected,
      ...(completion && history.ready && history.sequence !== null
        ? { afterSequence: history.sequence }
        : {}),
      ...(completion ? { requestCompletionMarker: true } : {}),
      ...(this.config.threadSnapshotPagination === true ? { acceptBoundedSnapshot: true } : {}),
    });
  }

  history(threadId: string): HistorySummary {
    return (
      this.transcripts.get(threadId)?.summary() ?? {
        ready: false,
        synchronized: false,
        hasMore: false,
        loading: false,
        error: "",
      }
    );
  }

  composerQueue(threadId: string): ComposerQueueState & { accessKey: string; allowed: boolean } {
    const history = this.transcripts.get(threadId);
    const queue = history?.composerQueue() ?? {
      items: [],
      held: false,
      ready: false,
      canSendNow: false,
      activeRunId: "",
    };
    return {
      ...queue,
      accessKey: this.controlAccessKey(),
      allowed: this.hasControlAccess(),
    };
  }

  operateComposerQueue(
    threadId: string,
    accessKey: string,
    operation: ComposerQueueOperation,
  ): Promise<Reply> {
    if (!this.hasControlAccess() || accessKey !== this.controlAccessKey())
      return Promise.resolve({ ok: false, error: "Reconnect and check your permission before editing the queue." });
    const queue = this.transcripts.get(threadId)?.composerQueue();
    if (!queue?.ready) return Promise.resolve({ ok: false, error: "Wait for the thread to finish reconnecting." });
    if ((operation.type === "start" || operation.type === "cancel" || operation.type === "edit") &&
      !queue.items.some((item) => item.id === operation.runId))
      return Promise.resolve({ ok: false, error: "That queued message is no longer available." });
    if (operation.type === "start" && queue.activeRunId && !queue.canSendNow)
      return Promise.resolve({ ok: false, error: "The active turn cannot accept a queued message yet." });
    let context: ObjectValue | undefined;
    if (operation.type === "edit") {
      try {
        context = messageContext(operation.context);
      } catch (error) {
        return Promise.resolve({ ok: false, error: error instanceof Error ? error.message : "The saved message context is invalid." });
      }
    }
    const commandId = crypto.randomUUID();
    let payload: ObjectValue;
    if (operation.type === "resume") {
      payload = { type: "queue.resume", commandId, threadId };
    } else if (operation.type === "start") {
      payload = queue.activeRunId
        ? { type: "queued-message.promote-to-steer", commandId, threadId, queuedRunId: operation.runId, targetRunId: queue.activeRunId }
        : { type: "queued-run.start", commandId, threadId, runId: operation.runId };
    } else if (operation.type === "cancel") {
      payload = { type: "queued-run.cancel", commandId, threadId, runId: operation.runId };
    } else {
      payload = {
        type: "queued-run.edit",
        commandId,
        threadId,
        runId: operation.runId,
        text: operation.text,
        attachments: operation.attachments,
        ...(context ? { context } : {}),
      };
    }
    return this.query("orchestration.dispatchCommand", payload).then(
      () => ({ ok: true, error: "" }),
      (error: unknown) => ({ ok: false, error: error instanceof Error ? error.message : "The queued message could not be changed." }),
    );
  }

  controlAccessKey() {
    return this.socket?.readyState === 1
      ? JSON.stringify([this.environment.id, this.serial, this.controlEpoch])
      : "";
  }

  shellReady() {
    return this.shellLive;
  }

  installControlAccess(key: string, session: unknown): boolean {
    if (!key || key !== this.controlAccessKey()) return false;
    return (this.controlGrant = controlAccess(session));
  }

  hasControlAccess() {
    return this.controlGrant && this.controlAccessKey() !== "";
  }

  canForceStop() {
    return (
      this.hasControlAccess() &&
      this.configReady &&
      object(object(this.config.environment).capabilities).threadForceStop === true
    );
  }

  forceStopPending(threadId: string) {
    return this.forceStops.get(threadId)?.accessKey === this.controlAccessKey();
  }

  async forceStop(threadId: string, accessKey: string, runId: string): Promise<ForceStopResult> {
    if (!this.hasControlAccess() || accessKey !== this.controlAccessKey())
      throw new Error("Reconnect and check your permission before stopping this thread.");
    if (!this.canForceStop()) throw new Error("This environment does not support force stop.");
    const controls = this.controls(threadId);
    if (threadId !== this.selected || !controls.ready)
      throw new Error("Wait for this thread to finish reconnecting.");
    if (!runId || controls.stop.runId !== runId) throw new Error("This turn is no longer running.");
    if (controls.stop.state !== "unresponsive")
      throw new Error("Force stop is only available for an unresponsive turn.");
    if (this.forceStopPending(threadId))
      throw new Error("This turn is already being force stopped.");
    const operation = { accessKey };
    this.forceStops.set(threadId, operation);
    try {
      const result = await this.query("orchestration.forceStopThread", { threadId, runId });
      const { outcome, sharedWithThreadIds } = result;
      if (
        (outcome !== "killed" &&
          outcome !== "released" &&
          outcome !== "releasing" &&
          outcome !== "shared") ||
        !Array.isArray(sharedWithThreadIds) ||
        !sharedWithThreadIds.every((id): id is string => typeof id === "string")
      )
        throw new Error("The server returned an invalid force-stop response.");
      return { outcome, sharedWithThreadIds };
    } catch (error) {
      if (
        accessKey === this.controlAccessKey() &&
        error instanceof Error &&
        /permission|forbidden|unauthorized|scope|not authorized/i.test(error.message)
      ) {
        this.controlGrant = false;
        this.controlEpoch++;
      }
      throw error;
    } finally {
      if (this.forceStops.get(threadId) === operation) this.forceStops.delete(threadId);
    }
  }

  controls(threadId: string) {
    const controls =
      this.transcripts.get(threadId)?.controls(this.environment.id) ?? emptyControls();
    controls.accessKey = this.controlAccessKey();
    for (const key of controls.resolvedKeys) this.controlOperations.delete(key);
    for (const [key, operation] of this.controlOperations) {
      if (
        operation.threadId === threadId &&
        !operation.runId &&
        controls.ready &&
        !controls.pendingKeys.includes(key)
      )
        this.controlOperations.delete(key);
      if (
        operation.threadId === threadId &&
        operation.runId &&
        (operation.runId !== controls.stop.runId ||
          this.transcripts.get(threadId)?.interruptResult(operation.runId) !== operation.result)
      )
        this.controlOperations.delete(key);
    }
    for (const request of controls.requests) {
      const operation = this.controlOperations.get(request.key);
      if (operation) {
        request.pending = operation.pending;
        request.error = operation.error;
      }
    }
    const stopping = this.controlOperations.get(
      controlKey(this.environment.id, threadId, `stop:${controls.stop.runId}`),
    );
    if (stopping) {
      controls.stop.error = stopping.error;
      if (stopping.pending && controls.stop.state === "available") controls.stop.state = "stopping";
    }
    return controls;
  }

  async control(
    threadId: string,
    accessKey: string,
    kind: string,
    targetId: string,
    decision: string,
    drafts: QuestionDraft[],
    commandId: string,
    options: ControlOptions = {},
  ): Promise<Reply> {
    if (!this.hasControlAccess() || accessKey !== this.controlAccessKey())
      throw new Error("Reconnect and check your permission before responding.");
    const controls = this.controls(threadId);
    if (threadId !== this.selected || !controls.ready)
      throw new Error("Wait for this thread to finish reconnecting.");
    let payload: ObjectValue;
    let key = controlKey(this.environment.id, threadId, targetId);
    if (kind === "stop") {
      if (controls.stop.runId !== targetId || !targetId)
        throw new Error("This turn is no longer running.");
      if (controls.stop.state !== "available") throw new Error("This turn is already stopping.");
      key = controlKey(this.environment.id, threadId, `stop:${targetId}`);
      payload = { type: "run.interrupt", commandId, threadId, runId: targetId, holdQueue: true };
    } else {
      const request = controls.requests.find((request) => request.id === targetId);
      if (!request) throw new Error("This request is no longer pending.");
      if (request.pending) throw new Error("A response is already being sent.");
      if (request.unavailable && !(kind === "dismiss" && request.dismissible))
        throw new Error(request.unavailable);
      if ((kind === "approve" || kind === "redirect") && request.kind === "approval") {
        if (kind === "approve" && !request.options.some((option) => option.decision === decision))
          throw new Error("This approval option is no longer available.");
        if (request.capability !== "live" || (kind === "redirect" && decision !== "decline"))
          throw new Error("This approval can no longer be answered.");
        if (
          options.feedback !== undefined &&
          (!request.supportsFeedback || !options.feedback.trim() || decision !== "decline")
        )
          throw new Error("This request cannot receive approval feedback.");
        payload = {
          type: "runtime-request.respond",
          commandId,
          threadId,
          requestId: targetId,
          decision,
          ...(options.feedback === undefined ? {} : { feedback: options.feedback.trim() }),
        };
      } else if (kind === "answer" && request.kind === "question") {
        const attachmentsByQuestionId = options.attachmentsByQuestionId ?? {};
        if (
          Object.keys(attachmentsByQuestionId).some(
            (id) => !request.questions.some((question) => question.id === id),
          )
        )
          throw new Error("These attachments no longer belong to a pending question.");
        validateAttachments(
          Object.values(attachmentsByQuestionId).flat(),
          this.attachments.metadata().maxFileBytes,
          true,
        );
        const answers = answersFor(request.questions, drafts, key, attachmentsByQuestionId);
        if (!answers) throw new Error("Answer every question before submitting.");
        payload = {
          type: "runtime-request.respond",
          commandId,
          threadId,
          requestId: targetId,
          answers,
          ...(Object.keys(attachmentsByQuestionId).length ? { attachmentsByQuestionId } : {}),
        };
      } else if (kind === "dismiss" && request.dismissible) {
        payload = { type: "thread.user-input.dismiss", commandId, threadId, requestId: targetId };
      } else throw new Error("This response is not available.");
    }
    const operation = {
      pending: true,
      error: "",
      threadId,
      runId: kind === "stop" ? targetId : "",
      result: this.transcripts.get(threadId)?.interruptResult(targetId) ?? "",
    };
    const id = this.request("orchestration.dispatchCommand", payload);
    this.controlOperations.set(key, operation);
    const reply = await new Promise<Reply>((resolve) => this.replies.set(id, resolve));
    if (!reply.ok) {
      operation.pending = false;
      operation.error = reply.error;
      if (/permission|forbidden|unauthorized|scope|not authorized/i.test(reply.error)) {
        this.controlGrant = false;
        this.controlEpoch++;
      }
    }
    return reply;
  }

  async lifecycle(
    threadId: string,
    accessKey: string,
    action: string,
    commandId: string,
    nowMs: number,
  ): Promise<Reply> {
    if (!this.hasControlAccess() || accessKey !== this.controlAccessKey())
      throw new Error("Reconnect and check your permission before updating this thread.");
    if (threadId !== this.selected || !this.history(threadId).ready)
      throw new Error("Wait for this thread to finish reconnecting.");
    const status = this.threadStatus(threadId, nowMs, false);
    if (status?.kind !== "lifecycle" || status.action !== action)
      throw new Error("This thread action is no longer available.");
    const payload =
      action === "dismiss"
        ? { type: "thread.visit", commandId, threadId, visitedAt: status.actionTimestamp }
        : {
            type: action === "wake" ? "thread.unsnooze" : "thread.unsettle",
            commandId,
            threadId,
            reason: "user",
          };
    const id = this.request("orchestration.dispatchCommand", payload);
    const reply = await new Promise<Reply>((resolve) => this.replies.set(id, resolve));
    if (!reply.ok && /permission|forbidden|unauthorized|scope|not authorized/i.test(reply.error)) {
      this.controlGrant = false;
      this.controlEpoch++;
    }
    return reply;
  }

  async fork(
    threadId: string,
    rowId: string,
    accessKey: string,
    commandId: string,
    targetThreadId: string,
  ): Promise<Reply> {
    if (!this.hasControlAccess() || accessKey !== this.controlAccessKey())
      throw new Error("Reconnect and check your permission before forking this response.");
    const history = this.transcripts.get(threadId);
    if (threadId !== this.selected || !history?.ready || !history.synchronized)
      throw new Error("Wait for this thread to finish reconnecting.");
    const row = history.row(rowId);
    const point = history.forkPoint(rowId, this.transcripts.get(row?.sourceThreadId ?? ""));
    if (!point || !history.feed().find((entry) => entry.id === rowId)?.message?.canFork)
      throw new Error("This response can no longer be forked.");
    const id = this.request("orchestration.dispatchCommand", {
      type: "thread.fork",
      commandId,
      createdBy: "user",
      creationSource: "mobile",
      sourceThreadId: point.sourceThreadId,
      targetThreadId,
      sourcePoint: { type: "run", runId: point.runId },
      title: `${string(this.shells.get(threadId)?.title) || "Thread"} fork`,
    });
    const reply = await new Promise<Reply>((resolve) => this.replies.set(id, resolve));
    if (!reply.ok && /permission|forbidden|unauthorized|scope|not authorized/i.test(reply.error)) {
      this.controlGrant = false;
      this.controlEpoch++;
    }
    return reply;
  }

  timeline(threadId: string): readonly TimelineRow[] {
    return this.transcripts.get(threadId)?.visibleRows() ?? [];
  }

  private toolViewKey(threadId: string): string {
    return JSON.stringify([
      this.environment.id,
      this.serial,
      threadId,
      this.transcripts.get(threadId)?.generation ?? -1,
    ]);
  }

  markdownBlocks(
    threadId: string,
    viewKey: string,
    refs: { messageId: string; blockId: string }[],
    kind: "code" | "table",
  ) {
    if (threadId !== this.selected || viewKey !== this.toolViewKey(threadId)) return [];
    const history = this.transcripts.get(threadId);
    if (!history || history.deleted) return [];
    return refs.slice(-64).flatMap((ref) => {
      const expanded = this.tools.get(ref.messageId);
      const block =
        history.block(ref.messageId, ref.blockId) ??
        (expanded?.panel.state === "ready" && this.currentTool(expanded)
          ? expanded.panel.blocks.find((candidate) => candidate.id === ref.blockId)
          : undefined);
      return block?.kind === kind ? [block] : [];
    });
  }

  mediaTarget(threadId: string, viewKey: string, ref: MediaRef) {
    if (threadId !== this.selected || viewKey !== this.toolViewKey(threadId)) return;
    const history = this.transcripts.get(threadId);
    if (!history || history.deleted) return;
    const expanded = this.tools.get(ref.messageId);
    const active =
      expanded?.panel.state === "ready" && this.currentTool(expanded) ? expanded : undefined;
    const parentBlockId = ref.blockId.replace(/:cell:\d+:\d+:image:\d+$/, "");
    const block =
      history.block(ref.messageId, parentBlockId) ??
      active?.panel.blocks.find((candidate) => candidate.id === parentBlockId) ??
      (ref.blockId === "viewed-image" && active
        ? viewedImageBlock(active.source.viewedImagePath)
        : undefined);
    const image =
      block?.kind === "image" && block.id === ref.blockId
        ? block
        : block?.kind === "table"
          ? block.cells
              .flatMap((cell) => cell.parts)
              .find((part) => part.id === ref.blockId && part.imageSource)
          : undefined;
    if (!image) return;
    const shell = this.shells.get(threadId);
    const root =
      string(shell?.worktreePath) ||
      string(this.projects.get(string(shell?.projectId))?.workspaceRoot);
    return resolveMediaTarget(
      ref,
      image.imageSource,
      image.imageAlt,
      threadId,
      root || null,
      ref.blockId === "viewed-image",
    );
  }

  mediaTargets(threadId: string, viewKey: string, messageId: string) {
    const history = this.transcripts.get(threadId);
    const expanded = this.tools.get(messageId);
    const blocks =
      history?.feed().find((row) => row.message?.id === messageId)?.message?.blocks ??
      expanded?.panel.blocks ??
      [];
    const refs = blocks.flatMap((block) =>
      block.kind === "image"
        ? [{ messageId, blockId: block.id }]
        : block.kind === "table"
          ? block.cells.flatMap((cell) =>
              cell.parts
                .filter((part) => part.imageSource)
                .map((part) => ({ messageId, blockId: part.id })),
            )
          : [],
    );
    if (expanded && viewedImageBlock(expanded.source.viewedImagePath))
      refs.unshift({ messageId, blockId: "viewed-image" });
    return refs.slice(0, 100).flatMap((ref) => {
      const target = this.mediaTarget(threadId, viewKey, ref);
      return target ? [target] : [];
    });
  }

  private currentTool(entry: ExpandedTool): TimelineRow | undefined {
    if (entry.threadId !== this.selected || entry.viewKey !== this.toolViewKey(entry.threadId))
      return;
    const history = this.transcripts.get(entry.threadId);
    const row = history?.row(entry.request.rowId);
    return !history?.deleted &&
      row &&
      toolSummary(row.item) &&
      toolRevision(row.item) === entry.request.revision
      ? row
      : undefined;
  }

  private removeTool(entry: ExpandedTool) {
    this.tools.delete(entry.request.rowId);
    if (entry.requestId && this.socket?.readyState === 1)
      this.socket.send(JSON.stringify({ _tag: "Interrupt", requestId: entry.requestId }));
    entry.resolve();
  }

  private hydrateToolImages(entry: ExpandedTool, now: number): Promise<void> | undefined {
    const row = this.currentTool(entry);
    if (
      !row ||
      this.tools.get(entry.request.rowId) !== entry ||
      entry.source.type !== "dynamic_tool" ||
      entry.panel.state !== "ready"
    )
      return;
    const images = entry.panel.images;
    if (entry.imageLoad?.images === images) return entry.imageLoad.promise;
    const pending = images
      .map((image, index) => ({ image, index }))
      .filter(
        ({ image }) =>
          !image.error &&
          !image.url.startsWith("data:") &&
          (!image.url || image.expiresAt <= now + 5 * 60_000),
      );
    if (pending.length === 0) return;
    const promise = Promise.all(
      pending.map(async ({ image, index }) => {
        try {
          const signed = await this.attachments.readToolImage({
            threadId: row.sourceThreadId,
            itemId: row.sourceItemId,
            index,
          });
          if (!Number.isFinite(signed.expiresAt) || signed.expiresAt <= now)
            throw new Error("The image URL has expired. Retry to load it.");
          return {
            image: { ...image, url: signed.url, expiresAt: signed.expiresAt, error: "" },
            index,
          };
        } catch (error) {
          return {
            image: {
              ...image,
              url: "",
              expiresAt: 0,
              error: error instanceof Error ? error.message : "This image could not be loaded.",
            },
            index,
          };
        }
      }),
    )
      .then((resolved) => {
        if (
          this.tools.get(entry.request.rowId) !== entry ||
          !this.currentTool(entry) ||
          entry.panel.images !== images
        )
          return;
        entry.panel = {
          ...entry.panel,
          images: images.map(
            (image, index) => resolved.find((item) => item.index === index)?.image ?? image,
          ),
        };
      })
      .finally(() => {
        if (entry.imageLoad?.promise === promise) entry.imageLoad = undefined;
      });
    entry.imageLoad = { images, promise };
    return promise;
  }

  toolImages(threadId: string, rowId: string) {
    const entry = this.tools.get(rowId);
    if (!entry || entry.threadId !== threadId || entry.panel.state !== "ready") return;
    const row = this.currentTool(entry);
    if (!row || entry.source.type !== "dynamic_tool") return;
    return {
      threadId: row.sourceThreadId,
      itemId: row.sourceItemId,
      images: entry.panel.images.map((image) => ({ ...image })),
    };
  }

  clearToolPanels() {
    for (const entry of this.tools.values()) this.removeTool(entry);
  }

  private pruneTools() {
    for (const entry of this.tools.values()) {
      const row = this.currentTool(entry);
      if (!row) {
        this.removeTool(entry);
        continue;
      }
      if (row.item === entry.source) continue;
      const needsDetail = toolNeedsDetail(row.item, entry.stream);
      if (!entry.stream && needsDetail && !toolNeedsDetail(entry.source, false)) {
        this.removeTool(entry);
        continue;
      }
      entry.source = row.item;
      const body = toolBody(row.item);
      if (!entry.stream && !needsDetail) {
        if (entry.requestId && this.socket?.readyState === 1)
          this.socket.send(JSON.stringify({ _tag: "Interrupt", requestId: entry.requestId }));
        entry.requestId = "";
        entry.panel = { ...entry.panel, ...body, state: "ready", error: "" };
        entry.resolve();
      } else if (!needsDetail || !summarized(row.item.input)) {
        entry.panel.input = body.input;
      }
    }
  }

  async toolPanels(
    threadId: string,
    viewKey: string,
    wanted: readonly ToolRequest[],
    now: number,
  ): Promise<ToolBatch> {
    if (threadId !== this.selected || viewKey !== this.toolViewKey(threadId))
      return { viewKey, panels: [] };
    this.pruneTools();
    for (const entry of this.tools.values()) {
      if (
        !wanted.some(
          (request) =>
            request.rowId === entry.request.rowId &&
            request.revision === entry.request.revision &&
            request.retry === entry.request.retry,
        )
      )
        this.removeTool(entry);
    }
    const entries: ExpandedTool[] = [];
    for (const request of wanted) {
      const row = this.transcripts.get(threadId)?.row(request.rowId);
      if (!row || !toolSummary(row.item) || toolRevision(row.item) !== request.revision) continue;
      let entry = this.tools.get(request.rowId);
      if (!entry) {
        let resolve = () => {};
        const first = new Promise<void>((done) => {
          resolve = done;
        });
        const streaming =
          row.item.type === "command_execution" &&
          object(object(this.config.environment).capabilities).commandOutputStreaming === true;
        entry = {
          threadId,
          viewKey,
          request,
          source: row.item,
          requestId: "",
          stream: streaming,
          terminal: EMPTY_TERMINAL_OUTPUT,
          first,
          resolve,
          panel: { ...request, state: "loading", ...toolBody(row.item), error: "" },
        };
        this.tools.set(request.rowId, entry);
        try {
          if (streaming) {
            entry.panel.output = "";
            entry.requestId = this.request("orchestration.subscribeCommandOutput", {
              threadId: row.sourceThreadId,
              itemId: row.sourceItemId,
            });
          } else if (toolNeedsDetail(row.item, false)) {
            entry.requestId = this.request("orchestration.getTurnItem", {
              threadId: row.sourceThreadId,
              itemId: row.sourceItemId,
              revision: request.revision,
            });
          } else {
            entry.panel.state = "ready";
            entry.resolve();
          }
        } catch (error) {
          entry.panel.state = "error";
          entry.panel.error =
            error instanceof Error ? error.message : "Could not load this activity.";
          entry.resolve();
        }
      }
      entries.push(entry);
    }
    if (entries.length) await Promise.race(entries.map((entry) => entry.first));
    await Promise.all(entries.map((entry) => this.hydrateToolImages(entry, now)));
    return {
      viewKey,
      panels: entries
        .filter((entry) => this.tools.get(entry.request.rowId) === entry && this.currentTool(entry))
        .map((entry) => {
          const image = viewedImageBlock(entry.source.viewedImagePath);
          return {
            ...entry.panel,
            blocks: image ? [image, ...entry.panel.blocks] : entry.panel.blocks,
          };
        }),
    };
  }

  private toolFrame(entry: ExpandedTool, frame: ObjectValue) {
    if (!this.currentTool(entry)) {
      this.removeTool(entry);
      return;
    }
    if (
      !entry.stream ||
      !["replace", "append"].includes(string(frame.kind)) ||
      typeof frame.text !== "string" ||
      typeof frame.running !== "boolean" ||
      typeof frame.truncated !== "boolean"
    ) {
      entry.panel.state = "error";
      entry.panel.error = "The server returned invalid command output.";
      entry.resolve();
      return;
    }
    const before = frame.kind === "replace" ? EMPTY_TERMINAL_OUTPUT : entry.terminal;
    entry.terminal = appendTerminalOutput(before, frame.text);
    entry.panel = {
      ...entry.panel,
      state: "ready",
      output: terminalOutputPlainText(entry.terminal.text),
      truncated:
        entry.terminal.truncated ||
        frame.truncated ||
        (frame.kind === "append" && entry.panel.truncated),
      error: "",
    };
    entry.resolve();
  }

  private toolExit(entry: ExpandedTool, exit: ObjectValue, error: string) {
    if (!this.currentTool(entry)) {
      this.removeTool(entry);
      return;
    }
    entry.requestId = "";
    if (error) entry.panel = { ...entry.panel, state: "error", error };
    else if (entry.stream) entry.panel = { ...entry.panel, state: "ready" };
    else {
      const value = object(exit.value);
      const item = object(value.item);
      const current = this.currentTool(entry)!;
      if (value.item === null)
        entry.panel = {
          ...entry.panel,
          state: "missing",
          error: "This activity is no longer available.",
        };
      else if (
        item.id !== current.sourceItemId ||
        item.threadId !== current.sourceThreadId ||
        item.type !== current.item.type
      )
        entry.panel = {
          ...entry.panel,
          state: "error",
          error: "The server returned invalid activity detail.",
        };
      else if (entry.request.revision !== "live" && toolRevision(item) !== entry.request.revision)
        entry.panel = {
          ...entry.panel,
          state: "error",
          error: "This activity changed while its output loaded. Retry to load it again.",
        };
      else entry.panel = { ...entry.panel, ...toolBody(item), state: "ready", error: "" };
    }
    entry.resolve();
  }

  async loadEarlier(
    threadId: string,
    read: (relativePath: string) => Promise<unknown>,
  ): Promise<Reply> {
    const history = this.transcripts.get(threadId);
    if (
      !history?.ready ||
      history.deleted ||
      !history.hasMore ||
      !history.cursor ||
      history.loading
    )
      return { ok: true, error: "" };
    const generation = history.generation;
    const cursor = history.cursor;
    const current = () =>
      this.transcripts.get(threadId) === history &&
      history.generation === generation &&
      history.cursor === cursor;
    history.loading = true;
    history.error = "";
    try {
      const query = new URLSearchParams({ cursor });
      const page = object(
        await read(`/api/orchestration/threads/${encodeURIComponent(threadId)}/history?${query}`),
      );
      if (!current()) return { ok: true, error: "" };
      if (
        !Array.isArray(page.items) ||
        typeof page.hasMoreHistory !== "boolean" ||
        (page.nextCursor !== null && typeof page.nextCursor !== "string")
      )
        throw new Error("The server returned invalid thread history.");
      if (page.hasMoreHistory && (!page.nextCursor || page.nextCursor === cursor))
        throw new Error("History did not advance. Retry loading it.");
      history.mergePage(page);
      history.loading = false;
      return { ok: true, error: "" };
    } catch (error) {
      if (!current()) return { ok: true, error: "" };
      history.error = error instanceof Error ? error.message : "Could not load earlier history.";
      return { ok: false, error: history.error };
    } finally {
      if (current()) history.loading = false;
    }
  }

  settings(threadId: string, staged?: ThreadSettingsSelection | null) {
    const thread = this.shells.get(threadId);
    const view = projectThreadSettings(
      this.config,
      thread ?? { id: threadId },
      staged,
      this.settingsPolicy(thread),
    );
    return thread ? view : { ...view, error: "This thread is no longer available." };
  }

  liveSettings(threadId: string): ThreadSettingsSelection | null {
    if (!this.shellLive) return null;
    const thread = this.shells.get(threadId);
    const modelSelection = decodeSelection(thread?.modelSelection);
    return thread && modelSelection
      ? { threadId, modelSelection, runtimeMode: string(thread.runtimeMode) }
      : null;
  }

  stageSettings(
    threadId: string,
    staged: ThreadSettingsSelection | null | undefined,
    change: SettingsChange,
  ): SettingsResult {
    const thread = this.shells.get(threadId);
    return thread
      ? stageThreadSettings(this.config, thread, staged, change, this.settingsPolicy(thread))
      : { ok: false, error: "This thread is no longer available.", selection: null };
  }

  validateSettings(threadId: string, staged?: ThreadSettingsSelection | null): SettingsResult {
    const thread = this.shells.get(threadId);
    return thread
      ? validateThreadSettings(this.config, thread, staged, this.settingsPolicy(thread))
      : { ok: false, error: "This thread is no longer available.", selection: null };
  }

  async setModelFavorite(threadId: string, modelId: string, favorite: boolean): Promise<Reply> {
    if (!this.shells.has(threadId) && !isDraftKey(threadId))
      return { ok: false, error: "This thread is no longer available." };
    const settings = this.config.settings;
    if (!settings) return { ok: false, error: "Model favorites are still loading." };
    const model = this.settings(threadId)
      .groups.flatMap((group) => group.models)
      .find((model) => model.id === modelId);
    const saved = !favorite
      ? records(object(settings).favorites).find(
          (entry) => `${string(entry.provider)}:${string(entry.model)}` === modelId,
        )
      : undefined;
    const target = model
      ? { provider: model.instanceId, model: model.slug }
      : saved
        ? { provider: string(saved.provider), model: string(saved.model) }
        : undefined;
    if (!target?.provider || !target.model)
      return { ok: false, error: "This model is no longer available." };
    try {
      const updated = await this.query("server.updateSettings", {
        patch: {
          setModelFavorites: [{ ...target, favorite }],
          ...(object(settings).favorites === null
            ? { migrateModelPreferences: { favorites: [] } }
            : {}),
        },
      });
      if (this.config.settings === settings) this.config.settings = updated;
      return { ok: true, error: "" };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "The favorite could not be updated.",
      };
    }
  }

  private settingsPolicy(thread: ObjectValue | undefined) {
    const projection = this.switching;
    if (thread && projection && projection.thread.id === thread.id)
      return { canSwitchProvider: supportsProviderHandoff(projection) };
    const backgroundHolds =
      thread?.status !== "failed" &&
      records(thread?.pendingBackgroundTasks).some(
        (task) =>
          task.awaited === true || task.kind === "subagent" || task.kind === "background_task",
      );
    return {
      canSwitchProvider:
        !thread ||
        (thread.latestRunId == null &&
          thread.latestUserMessageAt == null &&
          thread.activeProviderThreadId == null &&
          !backgroundHolds),
    };
  }

  visit(threadId: string, visitedAt: string, opened: boolean, commandId: string): Promise<Reply> {
    const id = this.request("orchestration.dispatchCommand", {
      type: "thread.visit",
      commandId,
      threadId,
      visitedAt,
      ...(opened ? { opened: true } : {}),
    });
    return new Promise((resolve) => this.replies.set(id, resolve));
  }

  approvalSend(threadId: string): ApprovalSend | null {
    return captureApprovalSend(this.controls(threadId).requests);
  }

  send(
    threadId: string,
    text: string,
    commandId: string,
    messageId: string,
    staged?: ThreadSettingsSelection | null,
    attachments: StoredAttachment[] = [],
    replayUnknown = false,
    options: {
      approval?: ApprovalSend | null;
      isCurrent?: () => boolean;
      /** Serialized ComposerContext payload from a durable draft. */
      context?: string;
      freshContext?: boolean;
      /** Follow-up intent for an active turn; `auto` preserves queue-after-active. */
      followUp?: "auto" | "queue" | "steer";
    } = {},
  ): Promise<{ ok: boolean; error: string; state: string }> {
    const refused = (error: string) => ({
      ok: false,
      error,
      state: replayUnknown ? "unknown" : "rejected",
    });
    const approval =
      options.approval !== undefined
        ? options.approval
        : replayUnknown
          ? null
          : this.approvalSend(threadId);
    if (approval && !text.trim() && !attachments.length)
      return Promise.resolve(refused("Write a message or add an attachment first."));
    if (approval?.type === "feedback") {
      if (attachments.length)
        return Promise.resolve(
          refused("Send approval feedback without attachments or added context."),
        );
      if (!text.trim()) return Promise.resolve(refused("Write approval feedback before sending."));
    }
    try {
      validateAttachments(attachments, this.attachments.metadata().maxFileBytes, true);
    } catch (error) {
      return Promise.resolve(
        refused(error instanceof Error ? error.message : "Invalid attachments."),
      );
    }
    const dispatchMessage = (modelSelection?: ModelSelection) => {
      const shell = this.shells.get(threadId);
      let context: ObjectValue | undefined;
      try {
        context = messageContext(options.context);
      } catch (error) {
        return Promise.resolve(refused(error instanceof Error ? error.message : "The saved message context is invalid."));
      }
      return this.query("orchestration.dispatchCommand", {
        type: "message.dispatch",
        commandId,
        threadId,
        messageId,
        text,
        attachments,
        createdBy: "user",
        creationSource: "mobile",
        dispatchMode:
          approval?.type === "redirect" && shell?.activeRunId
            ? { type: "steer_active", targetRunId: shell.activeRunId }
            : options.followUp === "steer" && shell?.activeRunId
              ? { type: "steer_active", targetRunId: shell.activeRunId }
              : { type: shell?.activeRunId ? "queue_after_active" : "start_immediately" },
        ...(approval?.type === "redirect" ? { deliveryIntent: "steer" } : {}),
        ...(context ? { context } : {}),
        ...(options.freshContext === true ? { freshContext: true } : {}),
        ...(modelSelection ? { modelSelection } : {}),
      }).then(
        () => ({ ok: true, error: "", state: "accepted" }),
        (error: unknown) => ({
          ok: false,
          error: error instanceof Error ? error.message : "Delivery could not be confirmed.",
          state: !replayUnknown && error instanceof RpcFailure ? "rejected" : "unknown",
        }),
      );
    };
    const accessKey = this.controlAccessKey();
    const sendSocket = this.socket;
    const current = () =>
      threadId === this.selected &&
      this.controls(threadId).ready &&
      this.hasControlAccess() &&
      accessKey === this.controlAccessKey() &&
      options.isCurrent?.() !== false;
    const dispatch = async (modelSelection?: ModelSelection) => {
      if (!approval) return dispatchMessage(modelSelection);
      if (!current())
        return refused("The thread or draft changed. Review your message before sending again.");
      const controls = this.controls(threadId);
      if (!replayUnknown && controls.requests.some((request) => request.pending))
        return refused("Wait for the current response to finish sending.");
      const targets =
        approval.type === "feedback" ? approval.requests.slice(0, 1) : approval.requests;
      for (const target of targets) {
        if (!current())
          return refused("The thread or draft changed. Review your message before sending again.");
        if (!target.live) continue;
        const responseId = `${commandId}:approval:${target.id}`;
        const feedback = approval.type === "feedback" ? text.trim() : undefined;
        try {
          if (replayUnknown) {
            // Reuse the durable command identity even when its request has already resolved.
            await this.query("orchestration.dispatchCommand", {
              type: "runtime-request.respond",
              commandId: responseId,
              threadId,
              requestId: target.id,
              decision: "decline",
              ...(feedback === undefined ? {} : { feedback }),
            });
          } else {
            const reply = await this.control(
              threadId,
              accessKey,
              "redirect",
              target.id,
              "decline",
              [],
              responseId,
              { feedback },
            );
            if (!reply.ok)
              return {
                ...refused(reply.error),
                state:
                  this.socket === sendSocket && this.socket?.readyState === 1
                    ? "rejected"
                    : "unknown",
              };
          }
        } catch (error) {
          return refused(
            error instanceof Error ? error.message : "The approval response could not be sent.",
          );
        }
      }
      if (approval.type === "feedback") return { ok: true, error: "", state: "accepted" };
      if (!current())
        return refused("The thread or draft changed. Review your message before sending again.");
      if (
        this.controls(threadId).requests.some(
          (request) =>
            request.kind === "question" ||
            (request.kind === "approval" &&
              !approval.requests.some((sent) => sent.id === request.id)),
        )
      )
        return refused("A new request arrived. Review it before sending your message again.");
      return dispatchMessage(modelSelection);
    };
    if (approval?.type === "feedback") return dispatch();
    if (!staged) return dispatch();
    const validated = this.validateSettings(threadId, staged);
    if (!validated.ok || !validated.selection) return Promise.resolve(refused(validated.error));
    const selection = validated.selection;
    if (selection.runtimeMode === this.shells.get(threadId)?.runtimeMode)
      return dispatch(selection.modelSelection);
    return this.query("orchestration.dispatchCommand", {
      type: "thread.runtime-mode.set",
      commandId: `${commandId}:runtime-mode`,
      threadId,
      runtimeMode: selection.runtimeMode,
    }).then(
      () => {
        const latest = this.validateSettings(threadId, selection);
        if (!latest.ok || !latest.selection) return refused(latest.error);
        return dispatch(latest.selection.modelSelection);
      },
      (error: unknown) =>
        refused(error instanceof Error ? error.message : "The runtime mode could not be changed."),
    );
  }

  // New thread drafts: project facts, the draft's own settings host, scratch and launch.

  threadProjectId(threadId: string): string {
    return string(this.shells.get(threadId)?.projectId);
  }

  task(projectId: string): TaskProject | null {
    const project = this.projects.get(projectId);
    if (!project || project.archivedAt || project.deletedAt) return null;
    const workspaceRoot = string(project.workspaceRoot);
    return {
      id: projectId,
      title: string(project.title),
      workspaceRoot,
      isScratch: this.isScratch(workspaceRoot),
      repositoryKey: repositoryKey(project),
      defaultModelSelection: this.projectSetting(projectId, project, "defaultModelSelection"),
    };
  }

  private isScratch(workspaceRoot: string): boolean {
    const root = string(this.config.scratchWorkspaceRoot).replace(/[\\/]+$/, "");
    return root !== "" && workspaceRoot.replace(/[\\/]+$/, "") === root;
  }

  private projectSetting(projectId: string, project: ObjectValue, key: string): unknown {
    const overrides = object(object(object(this.config.settings).projectSettingsOverrides)[projectId]);
    if (overrides[key] !== undefined && overrides[key] !== null) return overrides[key];
    if (project[key] !== undefined && project[key] !== null) return project[key];
    return object(this.config.settings)[key];
  }

  taskDefaults(projectId: string, projectFile: ObjectValue | null) {
    const project = this.projects.get(projectId) ?? {};
    const configured = this.projectSetting(projectId, project, "defaultThreadEnvMode") ?? projectFile?.defaultThreadEnvMode;
    const workspaceRoot = string(project.workspaceRoot);
    const newProjectsRoot = string(this.config.newProjectsRoot).replace(/[\\/]+$/, "");
    const hasThreads = [...this.shells.values()].some(
      (thread) => thread.projectId === projectId && !thread.deletedAt,
    );
    const inNewProjectsRoot =
      newProjectsRoot !== "" &&
      workspaceRoot.startsWith(`${newProjectsRoot}/`) &&
      !workspaceRoot.slice(newProjectsRoot.length + 1).includes("/");
    const mode: "local" | "worktree" =
      this.isScratch(workspaceRoot) ||
      configured !== "worktree" ||
      (inNewProjectsRoot && !hasThreads && object(object(this.config.settings).projectSettingsOverrides)[projectId] === undefined && project.defaultThreadEnvMode == null)
        ? "local"
        : "worktree";
    const startFromOrigin = this.projectSetting(projectId, project, "newWorktreesStartFromOrigin");
    return { mode, startFromOrigin: startFromOrigin !== false };
  }

  scratchReady(): boolean {
    return string(this.config.scratchWorkspaceRoot) !== "";
  }

  configLoaded(): boolean {
    return this.configReady;
  }

  pinKeys(): string[] {
    return [...this.shells.values()].flatMap(row => row.pinnedAt != null && typeof row.pinOrderKey === "string" ? [row.pinOrderKey] : []);
  }

  async updateRowTitle(id: string, key: string, original: string, value: string, regenerate: boolean, auth: unknown) {
    if (!key || key !== this.controlAccessKey() || !this.shellLive || !this.configReady) throw new Error("Reconnect before updating the title.");
    if (!controlAccess(auth)) throw new Error("This connection does not have permission to update thread titles.");
    const row = this.shells.get(id);
    if (!row || !listedThread(row)) throw new Error("This thread is no longer available.");
    const title = value.trim();
    if (regenerate) {
      if (object(object(this.config.environment).capabilities).threadTitleRegeneration !== true) throw new Error("This server does not support title regeneration.");
      if (row.titleRegeneration != null) throw new Error("The title is already regenerating.");
    } else {
      if (!title) throw new Error("Thread title cannot be empty.");
      if (title === original || title === string(row.title)) return;
      if (original !== string(row.title)) throw new Error("The thread title changed. Reopen Rename to edit the new title.");
    }
    const operation = JSON.stringify([key, id]);
    if (this.titleWrites.has(operation)) throw new Error("A title change is already pending.");
    this.titleWrites.add(operation);
    try {
      await this.query("orchestration.dispatchCommand", { type: "thread.metadata.update", commandId: crypto.randomUUID(), threadId: id, ...(regenerate ? { regenerateTitle: true } : { title }) });
    } finally { this.titleWrites.delete(operation); }
  }

  async setRowAutoSettle(id: string, key: string, enabled: boolean, auth: unknown) {
    if (!key || key !== this.controlAccessKey() || !this.shellLive || !this.configReady) throw new Error("Reconnect before changing auto-settle.");
    if (!controlAccess(auth)) throw new Error("This connection does not have permission to change auto-settle.");
    if (object(object(this.config.environment).capabilities).threadAutoSettleOptOut !== true) throw new Error("This server does not support per-thread auto-settle.");
    const row = this.shells.get(id);
    if (!row || !listedThread(row)) throw new Error("This thread is no longer available.");
    const operation = JSON.stringify([key, id]);
    if (this.autoSettleWrites.has(operation)) throw new Error("An auto-settle change is already pending.");
    if (enabled === (row.autoSettleDisabledAt == null)) return;
    this.autoSettleWrites.add(operation);
    try {
      await this.query("orchestration.dispatchCommand", { type: "thread.auto-settle.set", threadId: id, commandId: crypto.randomUUID(), enabled });
    } finally { this.autoSettleWrites.delete(operation); }
  }

  private limitResetAtFor(row: ObjectValue | undefined, now: number): number | undefined {
    if (!row || row.lastErrorClass !== "usage_limit") return undefined;
    const parsed = timestamp(row.usageLimitResetAt);
    return parsed > now ? parsed : undefined;
  }

  snoozeMenu(id: string, key: string, now: number) {
    const row = this.shells.get(id);
    const enabled = Boolean(row && listedThread(row) && key && key === this.controlAccessKey() && this.shellLive && this.configReady && object(object(this.config.environment).capabilities).threadSnooze === true);
    const sleeping = enabled && listWakeTime(row!) > now;
    const available = enabled && (sleeping || canDeferThread(row!, now));
    const limitResetAt = available && !sleeping ? this.limitResetAtFor(row, now) : undefined;
    return {
      available,
      sleeping,
      choices: available && !sleeping ? snoozeChoices(object(this.config.settings).snoozePresets, now, { includeIndefinite: true, limitResetAt }) : [],
    };
  }

  async changeSettlement(id: string, key: string, settle: boolean, receipt: string, now: number, auth: unknown) {
    const liveRow = () => {
      if (!key || key !== this.controlAccessKey() || !this.shellLive || !this.configReady) throw new Error("Reconnect before changing settlement.");
      if (!controlAccess(auth)) throw new Error("This connection does not have permission to change settlement.");
      const row = this.shells.get(id);
      if (!row || !listedThread(row)) throw new Error("This thread is no longer available.");
      return row;
    };
    const row = liveRow(), operation = JSON.stringify([key, id]);
    if (!receipt && listWakeTime(row) > now) throw new Error("Wake this thread before changing settlement.");
    if (this.settleWrites.has(operation)) throw new Error("A settlement change is already pending.");
    const restore = receipt ? this.settleUndo : undefined;
    if (receipt && (!restore || settle || restore.receipt !== receipt || restore.key !== key || restore.id !== id || row.settledOverride !== "settled" || restore.observedAt !== string(row.settledAt))) throw new Error("This settle undo is no longer available.");
    if ((row.settledOverride === "settled" && row.status !== "queued") === settle) throw new Error("The thread's settlement has changed.");
    if (this.settleUndo?.id === id) this.settleUndo = undefined;
    if (this.pinUndo?.id === id) this.pinUndo = undefined;
    if (this.snoozeUndo?.id === id) this.snoozeUndo = undefined;
    const commandId = crypto.randomUUID();
    this.settleWrites.add(operation);
    try {
      await this.query("orchestration.dispatchCommand", { commandId, threadId: id, ...(settle ? { type: "thread.settle" } : { type: "thread.unsettle", reason: "user" }) });
      liveRow();
      if (settle) {
        this.settleUndo = { receipt: commandId, id, key, pinned: row.pinnedAt != null, orderKey: string(row.pinOrderKey), snoozedUntil: string(row.snoozedUntil) };
        this.reconcileSettlement();
        return commandId;
      }
      if (restore?.pinned) {
        await this.query("orchestration.dispatchCommand", { type: "thread.pin", commandId: crypto.randomUUID(), threadId: id, ...(restore.orderKey ? { orderKey: restore.orderKey } : {}) });
        liveRow();
      }
      if (restore?.snoozedUntil) {
        this.snoozeRestore = restore;
        return receipt;
      }
      return "";
    } finally { this.settleWrites.delete(operation); }
  }

  private reconcileSettlement() {
    const undo = this.settleUndo;
    if (!undo) return;
    const row = this.shells.get(undo.id);
    if (row?.settledOverride === "settled" && row.status !== "queued" && (undo.observedAt === undefined || undo.observedAt === string(row.settledAt))) undo.observedAt = string(row.settledAt);
    else if (!row || undo.observedAt !== undefined) this.settleUndo = undefined;
  }

  async changeSnooze(id: string, key: string, choiceId: string, opened: number, now: number, auth: unknown, customWake = 0) {
    if (!controlAccess(auth)) throw new Error("This connection does not have permission to change thread snoozes.");
    const menu = this.snoozeMenu(id, key, now);
    if (!menu.available || menu.sleeping !== (choiceId === "wake")) throw new Error("This thread action is no longer available.");
    const commandId = crypto.randomUUID();
    if (choiceId === "wake") {
      if (this.snoozeUndo?.id === id) this.snoozeUndo = undefined;
      await this.query("orchestration.dispatchCommand", { type: "thread.unsnooze", commandId, threadId: id, reason: "user" });
      return "";
    } else {
      const row = this.shells.get(id);
      const limitResetAt = this.limitResetAtFor(row, now);
      const choices = snoozeChoices(object(this.config.settings).snoozePresets, opened, { includeIndefinite: true, limitResetAt });
      const chosen = choices.find(choice => choice.id === choiceId);
      const wake = choiceId === "custom" ? customWake : snoozeDeadline(chosen, now);
      if (!(wake > now) || !Number.isFinite(new Date(wake).getTime())) {
        throw new Error(chosen ? "That snooze time has passed. Choose another time." : "Choose a future snooze time.");
      }
      await this.query("orchestration.dispatchCommand", { type: "thread.snooze", commandId, threadId: id, snoozedUntil: new Date(wake).toISOString() });
      if (key !== this.controlAccessKey()) throw new Error("The connection changed. Check the thread before trying again.");
      this.snoozeUndo = { receipt: commandId, id, key, wake };
      this.reconcileSnoozeUndo();
      return commandId;
    }
  }

  async archiveThread(id: string, key: string, auth: unknown): Promise<void> {
    if (!key || key !== this.controlAccessKey() || !this.shellLive || !this.configReady)
      throw new Error("Reconnect before archiving this thread.");
    if (!controlAccess(auth))
      throw new Error("This connection does not have permission to archive threads.");
    const row = this.shells.get(id);
    if (!row || row.deletedAt) throw new Error("This thread is no longer available.");
    await this.query("orchestration.dispatchCommand", {
      type: "thread.archive",
      commandId: crypto.randomUUID(),
      threadId: id,
    });
  }

  async unarchiveThread(id: string, key: string, auth: unknown): Promise<void> {
    if (!key || key !== this.controlAccessKey() || !this.shellLive || !this.configReady)
      throw new Error("Reconnect before unarchiving this thread.");
    if (!controlAccess(auth))
      throw new Error("This connection does not have permission to unarchive threads.");
    await this.query("orchestration.dispatchCommand", {
      type: "thread.unarchive",
      commandId: crypto.randomUUID(),
      threadId: id,
    });
  }

  async deleteThread(id: string, key: string, auth: unknown): Promise<void> {
    if (!key || key !== this.controlAccessKey() || !this.shellLive || !this.configReady)
      throw new Error("Reconnect before deleting this thread.");
    if (!controlAccess(auth))
      throw new Error("This connection does not have permission to delete threads.");
    const row = this.shells.get(id);
    if (!row || row.deletedAt) throw new Error("This thread is no longer available.");
    await this.query("orchestration.dispatchCommand", {
      type: "thread.delete",
      commandId: crypto.randomUUID(),
      threadId: id,
    });
  }

  async markThreadUnread(id: string, key: string, auth: unknown): Promise<void> {
    if (!key || key !== this.controlAccessKey() || !this.shellLive || !this.configReady)
      throw new Error("Reconnect before updating this thread.");
    if (!controlAccess(auth))
      throw new Error("This connection does not have permission to update threads.");
    const row = this.shells.get(id);
    if (!row || !listedThread(row)) throw new Error("This thread is no longer available.");
    await this.query("orchestration.dispatchCommand", {
      type: "thread.mark-unread",
      commandId: crypto.randomUUID(),
      threadId: id,
    });
  }

  orderKeyFor(threadId: string, list: "pinned" | "active"): string | null {
    const shell = this.shells.get(threadId);
    if (!shell) return null;
    const raw = list === "pinned" ? shell.pinOrderKey : shell.activeOrderKey;
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
  }

  async reorderThread(
    id: string,
    key: string,
    section: "pinned" | "active",
    orderKey: string,
    auth: unknown,
  ): Promise<void> {
    if (!key || key !== this.controlAccessKey() || !this.shellLive || !this.configReady)
      throw new Error("Reconnect before reordering threads.");
    if (!controlAccess(auth))
      throw new Error("This connection does not have permission to reorder threads.");
    const row = this.shells.get(id);
    if (!row || !listedThread(row)) throw new Error("This thread is no longer available.");
    await this.query("orchestration.dispatchCommand", {
      type: section === "pinned" ? "thread.pin.reorder" : "thread.active.reorder",
      commandId: crypto.randomUUID(),
      threadId: id,
      orderKey,
    });
  }

  undoThreadSnooze(id: string, key: string, receipt: string, now: number, auth: unknown) {
    const prior = this.snoozeUndo;
    if (!prior || prior.receipt !== receipt || prior.key !== key || prior.id !== id)
      throw new Error("This snooze undo is no longer available.");
    this.snoozeUndo = undefined;
    const row = this.shells.get(id);
    if (!row || listWakeTime(row) !== prior.wake || prior.wake <= now)
      throw new Error("The thread's snooze has changed.");
    return this.changeSnooze(id, key, "wake", now, now, auth);
  }

  private reconcileSnoozeUndo() {
    const prior = this.snoozeUndo;
    if (!prior) return;
    const row = this.shells.get(prior.id);
    if (row && listWakeTime(row) === prior.wake && (prior.observedAt === undefined || prior.observedAt === string(row.snoozedAt))) {
      prior.observedAt = string(row.snoozedAt);
    } else if (prior.observedAt !== undefined || !row) this.snoozeUndo = undefined;
  }

  async setThreadPinned(id: string, key: string, pin: boolean, auth: unknown, orderKey?: string, receipt = ""): Promise<string> {
    if (!key || key !== this.controlAccessKey() || !this.shellLive || !this.configReady)
      throw new Error("Reconnect before changing pinned threads.");
    if (!controlAccess(auth)) throw new Error("This connection does not have permission to change pinned threads.");
    const row = this.shells.get(id);
    if (!row || !listedThread(row)) throw new Error("This thread is no longer available.");
    const restore = receipt ? this.pinUndo : undefined;
    if (receipt && (!pin || !restore || restore.receipt !== receipt || restore.id !== id || restore.key !== key))
      throw new Error("This undo is no longer available.");
    const operation = JSON.stringify([key, id]);
    if (this.pinWrites.has(operation)) throw new Error("A pin change is already pending for this thread.");
    if (!pin || receipt || this.pinUndo?.id === id) this.pinUndo = undefined;
    if ((row.pinnedAt != null) === pin) return "";
    const prior = pin ? undefined : { receipt: crypto.randomUUID(), id, key, orderKey: string(row.pinOrderKey), snoozedUntil: string(row.snoozedUntil) };
    this.pinWrites.add(operation);
    try {
      const placement = restore?.orderKey || orderKey;
      await this.query("orchestration.dispatchCommand", { type: pin ? "thread.pin" : "thread.unpin", commandId: crypto.randomUUID(), threadId: id, ...(pin && placement ? { orderKey: placement } : {}) });
      if (key !== this.controlAccessKey()) throw new Error("The connection changed. Check the thread before trying again.");
      if (prior) this.pinUndo = prior;
      if (restore && restore.snoozedUntil) {
        this.snoozeRestore = restore;
        return restore.receipt;
      }
      return prior?.receipt ?? "";
    } finally {
      this.pinWrites.delete(operation);
    }
  }

  async finishPinUndo(id: string, receipt: string, now: number): Promise<void> {
    const restore = this.snoozeRestore;
    if (!restore || restore.receipt !== receipt || restore.id !== id || restore.key !== this.controlAccessKey()) throw new Error("This undo is no longer available.");
    this.snoozeRestore = undefined;
    if (timestamp(restore.snoozedUntil) <= now) return;
    const row = this.shells.get(id);
    if (!row || !listedThread(row) || !this.shellLive) throw new Error("The thread changed before its snooze could be restored.");
    await this.query("orchestration.dispatchCommand", { type: "thread.snooze", commandId: crypto.randomUUID(), threadId: id, snoozedUntil: restore.snoozedUntil });
  }

  async readableComposerEnvironmentIds(): Promise<string[]> {
    if (object(object(this.config.environment).capabilities).peerLinks !== true || object(this.config.settings).linkedEnvironmentsEnabled !== true)
      return [this.environment.id];
    const reply = await this.query("peerLinks.list", {}).catch(() => ({ links: [] }));
    return [...new Set([this.environment.id, ...records(reply.links)
      .filter((link) => link.status !== "expired")
      .map((link) => string(link.environmentId))
      .filter(Boolean)])];
  }

  activityByProject(): Map<string, number> {
    const activity = new Map<string, number>();
    for (const thread of this.shells.values()) {
      if (thread.deletedAt || thread.archivedAt) continue;
      const id = scopedThreadId(this.environment.id, string(thread.projectId));
      const at = timestamp(thread.updatedAt) || timestamp(thread.createdAt);
      activity.set(id, Math.max(activity.get(id) ?? 0, at));
    }
    return activity;
  }

  draftSettings(projectId: string, sticky: ModelSelection | null) {
    const project = this.projects.get(projectId) ?? {};
    const modelSelection = defaultModelSelection(
      this.config,
      this.projectSetting(projectId, project, "defaultModelSelection"),
      sticky,
    );
    const rawRuntimeMode = string(object(this.config.settings).defaultRuntimeMode);
    const runtimeMode =
      rawRuntimeMode === "approval-required" ||
      rawRuntimeMode === "auto" ||
      rawRuntimeMode === "auto-accept-edits" ||
      rawRuntimeMode === "full-access"
        ? rawRuntimeMode
        : "full-access";
    const thread = (id: string) => ({ id, projectId, modelSelection, runtimeMode });
    const policy = { canSwitchProvider: true };
    return {
      resolved: modelSelection !== null,
      settings: (threadId: string, staged?: ThreadSettingsSelection | null) =>
        projectThreadSettings(this.config, thread(threadId), staged, policy),
      stageSettings: (
        threadId: string,
        staged: ThreadSettingsSelection | null | undefined,
        change: SettingsChange,
      ) => stageThreadSettings(this.config, thread(threadId), staged, change, policy),
      validateSettings: (threadId: string, staged?: ThreadSettingsSelection | null) =>
        validateThreadSettings(this.config, thread(threadId), staged, policy),
    };
  }

  async readProjectFile(cwd: string, relativePath: string): Promise<ObjectValue | null> {
    const result = await this.query("projects.readFile", { cwd, relativePath, allowMissing: true });
    if (result.exists === false || result.truncated === true) return null;
    try {
      return object(JSON.parse(string(result.contents)));
    } catch {
      return null;
    }
  }

  async ensureScratch(): Promise<string> {
    const result = await this.query("projects.ensureScratch", {});
    const projectId = string(result.projectId);
    if (!projectId) throw new Error("The folder for threads without a project could not be created.");
    return projectId;
  }

  async waitForProject(projectId: string, timeoutMs: number): Promise<boolean> {
    for (let waited = 0; !this.projects.has(projectId); waited += 100) {
      if (waited >= timeoutMs) return false;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return true;
  }

  /** Typed calls for `project-rpc.ts`. */
  readonly rpc: RpcSession = { query: (tag, payload) => this.query(tag, payload) };

  /** Every clone this environment tracks; the first read opens the stream. */
  projectClones(): CloneSnapshot[] | null {
    if (!this.clonesRequest && this.socket?.readyState === 1)
      try {
        this.clonesRequest = this.request(PROJECT_CLONES_SUBSCRIPTION.tag, PROJECT_CLONES_SUBSCRIPTION.payload);
      } catch {
        this.clones ??= [];
      }
    return this.clones;
  }

  /** What Add Project reads from the server config. */
  addProjectFacts(): { os: string; baseDirectory: string; newProjectsRoot: string | null; ghqCloneLayout: boolean } {
    const settings = object(this.config.settings);
    return {
      os: string(object(object(this.config.environment).platform).os),
      baseDirectory: string(settings.addProjectBaseDirectory),
      newProjectsRoot: typeof this.config.newProjectsRoot === "string" ? this.config.newProjectsRoot : null,
      ghqCloneLayout: settings.ghqCloneLayout === true,
    };
  }

  projectRecords(): { id: string; title: string; workspaceRoot: string; archived: boolean }[] {
    return [...this.projects.values()]
      .filter((project) => !project.deletedAt)
      .map((project) => ({
        id: string(project.id),
        title: string(project.title),
        workspaceRoot: string(project.workspaceRoot),
        archived: Boolean(project.archivedAt),
      }));
  }

  launchThread(
    plan: LaunchPlan,
    message: {
      commandId: string;
      messageId: string;
      text: string;
      attachments: StoredAttachment[];
      context?: string;
      freshContext?: boolean;
    },
    modelSelection: ModelSelection,
  ): Promise<{ ok: boolean; error: string; state: string }> {
    const threadId = threadIdentity(plan.threadId).threadId;
    let context: ObjectValue | undefined;
    try {
      context = messageContext(message.context);
    } catch (error) {
      return Promise.resolve({
        ok: false,
        error: error instanceof Error ? error.message : "The saved message context is invalid.",
        state: "rejected",
      });
    }
    return this.query("orchestration.launchThread", {
      commandId: message.commandId,
      creationSource: "mobile",
      threadId,
      projectId: threadIdentity(plan.projectId).threadId,
      title: plan.title,
      generateTitle: true,
      modelSelection,
      runtimeMode: plan.runtimeMode,
      interactionMode: plan.interactionMode,
      workspaceStrategy: launchWorkspaceStrategy(plan),
      initialMessage: {
        messageId: message.messageId,
        text: message.text,
        attachments: message.attachments,
        ...(context ? { context } : {}),
        ...(message.freshContext === true ? { freshContext: true } : {}),
      },
    }).then(
      () => ({ ok: true, error: "", state: "accepted" }),
      (error: unknown) => ({
        ok: false,
        error: error instanceof Error ? error.message : "The thread could not be started.",
        state: error instanceof RpcFailure ? "rejected" : "unknown",
      }),
    );
  }

  disconnected(
    reason: string,
    status = reason,
    meta?: {
      phase?: string;
      error?: string;
      recoverable?: boolean;
      retryAttempt?: number;
      failureKind?: string;
      detail?: string;
    },
  ) {
    this.controlEpoch++;
    this.controlGrant = false;
    this.clearToolPanels();
    this.attachments.clear();
    this.shellLive = false;
    this.shellRequest = "";
    this.configReady = false;
    this.configRequest = "";
    this.faviconRequests.clear();
    this.favicons.clear();
    this.switching = undefined;
    this.threadRequest = "";
    this.terminalMetadataRequest = "";
    this.terminals.clear();
    this.terminalRequests.clear();
    this.terminalRequestIds.clear();
    this.terminalOutputStates.clear();
    this.clonesRequest = "";
    this.socket = undefined;
    this.gitOperations.clear();
    this.gitStatusByThread.clear();
    this.gitOperationStateByThread.clear();
    for (const history of this.transcripts.values()) history.disconnect();
    // Keep the transport error for pending commands while exposing the
    // reconnecting state to the catalog. A transient socket loss should not
    // turn an in-flight send into the misleading generic "Reconnecting" error.
    this.environment.status = status;
    const failureKind = meta?.failureKind ?? this.environment.failureKind;
    const phase =
      meta?.phase ??
      (failureKind === "offline" || status === "You are offline" || status === "Offline"
        ? "offline"
        : failureKind === "unsupported"
          ? "unsupported"
          : meta?.recoverable === true || status === "Reconnecting"
            ? "reconnecting"
            : status === "Connecting"
              ? "connecting"
              : status === "Disconnected" || status === "Off"
                ? "available"
                : "error");
    this.environment.phase = phase;
    this.environment.error =
      meta?.error !== undefined
        ? meta.error
        : phase === "available" || phase === "connecting" || phase === "connected"
          ? ""
          : reason === "Reconnecting" || reason === "Disconnected"
            ? ""
            : reason;
    if (meta?.retryAttempt !== undefined) this.environment.retryAttempt = meta.retryAttempt;
    if (meta?.failureKind !== undefined) this.environment.failureKind = meta.failureKind;
    if (meta?.detail !== undefined) this.environment.detail = meta.detail;
    this.environment.cached = this.hasCachedShell || this.shells.size > 0 || this.projects.size > 0;
    for (const resolve of this.replies.values()) resolve({ ok: false, error: reason });
    this.replies.clear();
    for (const query of this.queries.values()) query.reject(new Error(reason));
    this.queries.clear();
  }

  private failStream(reason: string, recoverable: boolean, failureKind: string, detail = "") {
    const socket = this.socket;
    this.closeRecoverable = recoverable;
    this.closeReason = reason;
    this.closeFailureKind = failureKind;
    this.disconnected(reason, recoverable ? "Reconnecting" : reason, {
      phase: recoverable ? "reconnecting" : failureKind === "unsupported" ? "unsupported" : "error",
      error: reason,
      recoverable,
      failureKind,
      detail,
    });
    try {
      socket?.close?.();
    } catch {}
  }

  private applyTerminalSummary(value: unknown) {
    const summary = this.terminalSummary(value);
    if (!summary) return;
    const key = this.terminalKey(summary.threadId, summary.terminalId);
    const current = this.terminals.get(key);
    this.terminals.set(key, this.terminalSummary(value, current) ?? summary);
  }

  private applyTerminalEvent(value: unknown, requestId: string) {
    const event = object(value);
    const target = this.terminalRequests.get(requestId);
    const threadId = string(event.threadId) || target?.threadId || "";
    const terminalId = string(event.terminalId) || target?.terminalId || "";
    if (!threadId || !terminalId) return;
    const key = this.terminalKey(threadId, terminalId);
    const current =
      this.terminals.get(key) ??
      ({
        threadId,
        terminalId,
        cwd: "",
        worktreePath: "",
        status: "starting",
        hasRunningSubprocess: false,
        label: terminalLabel(terminalId, ""),
        displayLabel: terminalLabel(terminalId, ""),
        updatedAt: "",
        output: "",
        error: "",
      } satisfies TerminalSession);
    const type = string(event.type);
    let next = current;
    if (type === "snapshot" || type === "started" || type === "restarted") {
      const snapshot = object(event.snapshot ?? event);
      const state = appendTerminalOutput(EMPTY_TERMINAL_OUTPUT, string(snapshot.history));
      this.terminalOutputStates.set(key, state);
      next = {
        ...current,
        ...(this.terminalSummary(snapshot, current) ?? {}),
        status: (string(snapshot.status) || "running") as TerminalSession["status"],
        output: terminalOutputPlainText(state.text),
        error: "",
      };
    } else if (type === "output") {
      const output = string(event.data);
      const state = appendTerminalOutput(
        this.terminalOutputStates.get(key) ?? EMPTY_TERMINAL_OUTPUT,
        output,
      );
      this.terminalOutputStates.set(key, state);
      next = { ...current, output: terminalOutputPlainText(state.text), error: "" };
    } else if (type === "cleared") {
      this.terminalOutputStates.set(key, EMPTY_TERMINAL_OUTPUT);
      next = { ...current, output: "", error: "" };
    } else if (type === "exited") {
      next = { ...current, status: "exited", hasRunningSubprocess: false, error: "" };
    } else if (type === "closed") {
      next = { ...current, status: "closed", hasRunningSubprocess: false };
    } else if (type === "error") {
      next = { ...current, status: "error", error: string(event.message) || "Terminal error" };
    } else if (type === "activity") {
      next = {
        ...current,
        hasRunningSubprocess:
          typeof event.hasRunningSubprocess === "boolean"
            ? event.hasRunningSubprocess
            : current.hasRunningSubprocess,
        label: string(event.label) || current.label,
        status: current.status === "starting" ? "running" : current.status,
      };
    }
    this.terminals.set(key, next);
  }

  receive(data: string) {
    const parsed: unknown = JSON.parse(data);
    for (const frame of records(Array.isArray(parsed) ? parsed : [parsed])) {
      const id = String(frame.requestId ?? "");
      const tool = [...this.tools.values()].find(
        (entry) => entry.requestId !== "" && entry.requestId === id,
      );
      if (frame._tag === "Chunk") {
        if (id === this.clonesRequest) {
          const values = Array.isArray(frame.values) ? frame.values : [];
          if (values.length > 0)
            try {
              this.clones = parseProjectClones(values[values.length - 1]);
            } catch {
              this.clones = [];
            }
        }
        for (const item of records(frame.values)) {
          const git = this.gitOperations.get(id);
          if (git) this.gitProgress(git, item);
          if (tool) this.toolFrame(tool, item);
          if (id === this.shellRequest) this.shell(item);
          if (this.threadRequest && id === this.threadRequest) this.transcript(item);
          if (id === this.terminalMetadataRequest) {
            if (item.type === "snapshot") {
              const incoming = new Set<string>();
              for (const terminal of records(item.terminals)) {
                const summary = this.terminalSummary(terminal);
                if (!summary) continue;
                incoming.add(this.terminalKey(summary.threadId, summary.terminalId));
                this.applyTerminalSummary(terminal);
              }
              for (const existingKey of [...this.terminals.keys()]) {
                if (!incoming.has(existingKey)) {
                  this.terminals.delete(existingKey);
                  this.terminalOutputStates.delete(existingKey);
                }
              }
            } else if (item.type === "upsert") this.applyTerminalSummary(item.terminal);
            else if (item.type === "remove") {
              this.terminals.delete(this.terminalKey(string(item.threadId), string(item.terminalId)));
              this.terminalOutputStates.delete(this.terminalKey(string(item.threadId), string(item.terminalId)));
            }
          }
          if (this.terminalRequests.has(id)) this.applyTerminalEvent(item, id);
          if (id === this.configRequest) {
            if (item.type === "snapshot") {
              const nextConfig = object(item.config);
              const reportedId = string(object(nextConfig.environment).environmentId);
              if (reportedId && reportedId !== this.environment.id) {
                this.failStream(
                  "This address belongs to a different environment.",
                  false,
                  "mismatch",
                  `config environmentId mismatch expected=${this.environment.id} got=${reportedId}`,
                );
                return;
              }
              this.config = nextConfig;
              this.configReady = true;
              this.subscribeSelected();
            }
            if (item.type === "providerStatuses")
              this.config.providers = object(item.payload).providers;
            if (item.type === "settingsUpdated")
              this.config.settings = object(item.payload).settings;
            this.environment.machineSymbol = machineSymbol(this.config);
          }
        }
        this.socket?.send(JSON.stringify({ _tag: "Ack", requestId: frame.requestId }));
      } else if (frame._tag === "Exit") {
        const shellEnded = Boolean(this.shellRequest) && id === this.shellRequest;
        const configEnded = Boolean(this.configRequest) && id === this.configRequest;
        if (shellEnded) {
          this.shellLive = false;
          this.shellRequest = "";
        }
        if (configEnded) {
          this.configReady = false;
          this.configRequest = "";
        }
        if (Boolean(this.clonesRequest) && id === this.clonesRequest) {
          this.clonesRequest = "";
          this.clones ??= [];
        }
        const threadEnded = Boolean(this.threadRequest) && id === this.threadRequest;
        if (threadEnded) {
          this.switching = undefined;
          this.threadRequest = "";
        }
        const exit = object(frame.exit);
        const error = exit._tag === "Success" ? "" : failure(exit);
        const terminalRequest = this.terminalRequests.get(id);
        if (terminalRequest) {
          if (error) this.applyTerminalEvent({ ...terminalRequest, type: "error", message: error }, id);
          this.terminalRequests.delete(id);
          this.terminalRequestIds.delete(this.terminalKey(terminalRequest.threadId, terminalRequest.terminalId));
        }
        if (tool) this.toolExit(tool, exit, error);
        if (threadEnded) {
          const history = this.transcripts.get(this.selected);
          history?.disconnect();
          if (history) history.error = error;
        }
        const query = this.queries.get(id);
        this.queries.delete(id);
        const cause = object(records(exit.cause)[0]?.error);
        if (error) query?.reject(new RpcFailure(error, string(cause._tag), cause));
        else query?.resolve(object(exit.value));
        const projectId = this.faviconRequests.get(id);
        if (projectId) {
          this.faviconRequests.delete(id);
          const relativeUrl = string(object(exit.value).relativeUrl);
          const favicon = this.favicons.get(projectId);
          if (!error && relativeUrl && favicon) {
            try {
              const resolved = new URL(relativeUrl, this.environment.url);
              if (!resolved.pathname.endsWith("/project-favicon-missing")) {
                favicon.url = resolved.toString();
              }
            } catch {}
          }
        }
        this.replies.get(id)?.({ ok: !error, error });
        this.replies.delete(id);
        if (shellEnded || configEnded) {
          this.failStream(
            error || (shellEnded ? "The shell stream ended." : "The configuration stream ended."),
            true,
            "server",
            shellEnded ? "subscribeShell exit" : "subscribeServerConfig exit",
          );
          return;
        }
      } else if (frame._tag === "Defect") {
        this.failStream(
          string(object(frame.defect).message) || "The server closed the connection unexpectedly.",
          true,
          "server",
          "protocol defect frame",
        );
        return;
      }
    }
  }

  private shell(item: ObjectValue) {
    if (item.kind === "snapshot") {
      const snapshot = object(item.snapshot);
      const projects = records(snapshot.projects);
      if (Array.isArray(item.resolvedRepositoryIdentityRoots)) {
        for (const project of projects) this.projects.set(string(project.id), project);
      } else {
        this.shellLive = true;
        this.hasCachedShell = false;
        this.environment.cached = false;
        this.projects = new Map(projects.map((project) => [string(project.id), project]));
        this.shells = new Map(
          records(snapshot.threads).map((thread) => [string(thread.id), thread]),
        );
        if (this.switching && !this.shells.has(this.switching.thread.id))
          this.switching = undefined;
      }
      this.shellCacheRevision++;
      for (const project of this.projects.values()) this.requestFavicon(project);
    } else if (item.kind === "project.updated") {
      const project = object(item.project);
      this.projects.set(string(project.id), project);
      this.shellCacheRevision++;
      this.requestFavicon(project);
    } else if (item.kind === "project.removed") {
      this.projects.delete(string(item.projectId));
      this.shellCacheRevision++;
    } else if (item.kind === "thread.updated" && item.location === "active") {
      const thread = object(item.thread);
      this.shells.set(string(thread.id), thread);
      this.shellCacheRevision++;
    } else if (item.kind === "thread.removed" && item.location === "active") {
      if (item.threadId === this.switching?.thread.id) this.switching = undefined;
      this.shells.delete(string(item.threadId));
      this.transcripts.get(string(item.threadId))?.remove();
      this.transcripts.delete(string(item.threadId));
      this.switchingSnapshots.delete(string(item.threadId));
      this.shellCacheRevision++;
      this.pruneTools();
    }
    this.reconcileSnoozeUndo();
    this.reconcileSettlement();
  }

  private requestFavicon(project: ObjectValue) {
    const id = string(project.id);
    const cwd = string(project.workspaceRoot);
    if (!cwd || project.projectIcon) return;
    const revision = JSON.stringify([cwd, project.faviconPath ?? null]);
    if (this.favicons.get(id)?.revision === revision) return;
    this.favicons.set(id, { revision, url: "" });
    const request = this.request("assets.createUrl", {
      resource: {
        _tag: "project-favicon",
        cwd,
        ...(project.faviconPath ? { path: project.faviconPath } : {}),
      },
    });
    this.faviconRequests.set(request, id);
  }

  private transcript(item: ObjectValue) {
    const history = this.transcripts.get(this.selected);
    if (!history) return;
    if (item.kind === "snapshot") {
      const projection = object(item.projection);
      const switching = switchingProjection(projection);
      this.switching = switching.thread.id === this.selected ? switching : undefined;
      if (this.switching) this.switchingSnapshots.set(this.selected, this.switching);
      history.install(item);
    } else if (history.apply(item)) {
      const event = object(item.event);
      if (item.kind === "event") this.updateSwitching(event);
      if (history.deleted) {
        this.switchingSnapshots.delete(this.selected);
        this.switching = undefined;
      } else if (history.synchronized) {
        this.switching = this.switchingSnapshots.get(this.selected);
      }
    }
    this.pruneTools();
  }

  private gitProgress(
    operation: { threadId: string; actionId: string; action: GitAction },
    item: ObjectValue,
  ) {
    const kind = string(item.kind);
    const current = this.gitOperationStateByThread.get(operation.threadId);
    if (!current || current.status !== "running" || current.actionId !== operation.actionId) return;
    if (kind === "phase_started" || kind === "hook_started") {
      const phase = string(item.phase);
      this.gitOperationStateByThread.set(operation.threadId, {
        ...current,
        phase:
          phase === "branch" || phase === "commit" || phase === "push" || phase === "pr"
            ? phase
            : current.phase,
        message: string(item.label) || string(item.message) || current.message,
      });
    } else if (kind === "hook_output") {
      const output = string(item.text) || string(item.output);
      if (output) this.gitOperationStateByThread.set(operation.threadId, { ...current, message: output });
    } else if (kind === "action_finished") {
      this.gitOperationStateByThread.set(operation.threadId, {
        status: "succeeded",
        actionId: operation.actionId,
        action: operation.action,
        result: object(item.result),
      });
    } else if (kind === "action_failed") {
      this.gitOperationStateByThread.set(operation.threadId, {
        status: "failed",
        actionId: operation.actionId,
        action: operation.action,
        error: string(item.message) || "Git action failed.",
      });
    }
  }

  private updateSwitching(event: ObjectValue) {
    const projection = this.switchingSnapshots.get(this.selected);
    if (!projection || event.threadId !== projection.thread.id) return;
    const payload = object(event.payload);
    const type = string(event.type);
    if (type === "thread.archived" || type === "thread.deleted") {
      this.switching = undefined;
      this.switchingSnapshots.delete(this.selected);
    } else if (
      type.startsWith("thread.") &&
      payload.id === projection.thread.id &&
      payload.modelSelection
    ) {
      projection.thread = switchingThread(payload);
    } else if (type === "run.created" || type === "run.updated") {
      projection.runs = upsertSwitchingRecord(projection.runs, switchingRun(payload));
    } else if (type === "provider-thread.updated") {
      projection.providerThreads = upsertSwitchingRecord(
        projection.providerThreads,
        switchingProviderThread(payload),
      );
    } else if (type === "provider-session.attached" || type === "provider-session.updated") {
      projection.providerSessions = upsertSwitchingRecord(
        projection.providerSessions,
        switchingSession(payload),
      );
    } else if (type === "provider-session.detached") {
      projection.providerSessions = projection.providerSessions.filter(
        (session) => session.id !== payload.providerSessionId,
      );
    }
  }

  private cachedProjectIcon(projectId: string, project: ObjectValue, faviconUrl: string) {
    const cached = this.projectIconCache.get(projectId);
    if (cached && cached.project === project && cached.faviconUrl === faviconUrl) return cached.icon;
    const icon = projectIcon(project, faviconUrl);
    this.projectIconCache.set(projectId, { project, faviconUrl, icon });
    return icon;
  }

  private providerLookup(): Map<string, { driver: string; models: Map<string, string> }> {
    const providersRef = this.config.providers;
    const settingsRef = this.config.settings;
    if (
      this.providerLookupCache &&
      this.providerLookupCache.providersRef === providersRef &&
      this.providerLookupCache.settingsRef === settingsRef
    ) {
      return this.providerLookupCache.map;
    }
    const map = new Map<string, { driver: string; models: Map<string, string> }>();
    const settingsInstances = object(object(settingsRef).providerInstances);
    for (const [instanceId, value] of Object.entries(settingsInstances)) {
      const driver = string(object(value).driver);
      if (driver) map.set(instanceId, { driver, models: new Map() });
    }
    for (const entry of records(providersRef)) {
      const instanceId = string(entry.instanceId);
      if (!instanceId) continue;
      const models = new Map<string, string>();
      for (const model of records(entry.models)) {
        const slug = string(model.slug);
        if (slug) models.set(slug, string(model.shortName) || string(model.name) || slug);
      }
      const existing = map.get(instanceId);
      map.set(instanceId, {
        driver: string(entry.driver) || existing?.driver || "",
        models,
      });
    }
    this.providerLookupCache = { providersRef, settingsRef, map };
    return map;
  }

  projectList(): Catalog["projects"] {
    return [...this.projects.entries()]
      .filter(([, project]) => !project.archivedAt && !project.deletedAt)
      .map(([id, project]) => {
        const favicon = !project.projectIcon ? (this.favicons.get(id)?.url ?? "") : "";
        const icon = this.cachedProjectIcon(id, project, favicon);
        return {
          id: scopedThreadId(this.environment.id, id),
          title: string(project.title),
          environmentId: this.environment.id,
          workspaceRoot: string(project.workspaceRoot),
          isScratch: this.isScratch(string(project.workspaceRoot)),
          pinned: Boolean(project.pinnedAt),
          updatedAt: timestamp(project.updatedAt) || timestamp(project.createdAt),
          repositoryKey: repositoryKey(project),
          faviconUrl: favicon,
          monogram: icon.projectInitials,
          monogramColor: icon.projectIconColor,
        };
      });
  }

  threadStatus(threadId: string, nowMs: number, stopping: boolean) {
    if (threadId !== this.selected) return null;
    const shell = this.shells.get(threadId);
    if (!shell) return null;
    const validPhases = new Set([
      "connected",
      "connecting",
      "reconnecting",
      "offline",
      "unsupported",
      "available",
      "error",
    ]);
    const phase = (
      validPhases.has(this.environment.phase) ? this.environment.phase : "error"
    ) as "connected" | "connecting" | "reconnecting" | "offline" | "unsupported" | "available" | "error";
    return projectThreadStatus({
      connection: {
        phase,
        label: this.environment.label,
        error: this.environment.error || null,
      },
      history: this.history(threadId),
      controls: this.controls(threadId),
      lifecycle: threadLifecycleStatus(shell, nowMs),
      startedAt: threadWorkStartedAt(shell),
      compacting: threadIsCompacting(
        string(shell.activeRunId),
        this.transcripts
          .get(threadId)
          ?.visibleRows()
          .map((row) => row.item) ?? [],
      ),
      stopping,
      nowMs,
    });
  }

  threads(now = 0): ListThread[] {
    const capabilities = object(object(this.config.environment).capabilities);
    const supportsSnooze = capabilities.threadSnooze === true;
    const supportsSettlement = capabilities.threadSettlement !== false;
    const canRegenerateTitle = capabilities.threadTitleRegeneration === true;
    const canSetAutoSettle = this.configReady && capabilities.threadAutoSettleOptOut === true;
    const canLiveMutate = this.configReady && this.shellLive;
    const canSettle = canLiveMutate && supportsSettlement;
    const envPhase = this.environment.phase;
    const connectionBadge =
      envPhase === "offline"
        ? "Offline"
        : envPhase === "reconnecting"
          ? "Reconnecting"
          : envPhase === "connecting"
            ? "Connecting"
            : "";
    const machine = this.environment.machineSymbol || "server.rack";
    const providers = this.providerLookup();
    const providersRef = this.config.providers;
    const settingsRef = this.config.settings;
    const scratchRoot = string(this.config.scratchWorkspaceRoot);
    const emptyProject: ObjectValue = {};
    const accessKey = this.controlAccessKey();
    const hasControlOperations = this.controlOperations.size > 0;
    const clockNow = now > 0 ? now : Date.now();
    const rowsOut: ListThread[] = [];
    for (const [id, thread] of this.shells.entries()) {
      if (thread.deletedAt) continue;
      const isListed = listedThread(thread);
      if (id !== this.selected && !isListed) continue;
      const rawProjectId = string(thread.projectId);
      const project = this.projects.get(rawProjectId) ?? emptyProject;
      const faviconUrl = !project.projectIcon ? (this.favicons.get(rawProjectId)?.url ?? "") : "";
      let cached = this.threadStaticCache.get(id);
      if (
        !cached ||
        cached.thread !== thread ||
        cached.project !== project ||
        cached.faviconUrl !== faviconUrl ||
        cached.providersRef !== providersRef ||
        cached.settingsRef !== settingsRef ||
        cached.scratchRoot !== scratchRoot
      ) {
        const selection = object(thread.modelSelection);
        const instanceId = string(selection.instanceId);
        const modelSlug = string(selection.model);
        const providerEntry = providers.get(instanceId);
        const providerDriver = providerEntry?.driver ?? "";
        const modelLabel = providerEntry?.models.get(modelSlug) || modelSlug;
        const settled = thread.settledOverride === "settled" && thread.status !== "queued";
        const activityAt = activity(thread, settled);
        const unsettledAt = timestamp(thread.unsettledAt);
        const createdAtMillis = timestamp(thread.createdAt);
        const sendAt = Math.max(
          createdAtMillis,
          timestamp(thread.latestUserAuthoredMessageAt) ||
            timestamp(thread.latestUserMessageAt) ||
            timestamp(thread.latestRunRequestedAt) ||
            activityAt,
        );
        const settledAt = timestamp(thread.settledAt) || activityAt;
        const baseStatus = status(thread, 0);
        const rawWorking = working(thread);
        const workStarted = threadWorkStartedAt(thread);
        const statusStartedWorkingAt = timestamp(
          workStarted ??
            thread.latestRunStartedAt ??
            thread.latestRunRequestedAt ??
            thread.updatedAt,
        );
        const statusStartedWaitingAt = timestamp(thread.latestRunCompletedAt ?? thread.updatedAt);
        const handoffProviders = records(thread.providerHandoffs)
          .map((entry) => string(entry.driver) || string(entry.provider))
          .concat(
            Array.isArray(thread.previousProviders)
              ? thread.previousProviders.map((entry) => string(entry))
              : [],
          )
          .filter(
            (driver, index, arr) =>
              driver !== "" && driver !== providerDriver && arr.indexOf(driver) === index,
          )
          .slice(0, 2);
        const icon = this.cachedProjectIcon(rawProjectId, project, faviconUrl);
        cached = {
          thread,
          project,
          faviconUrl,
          providersRef,
          settingsRef,
          scratchRoot,
          listed: isListed,
          settled,
          rawWorking,
          activityAt,
          unsettledAt,
          createdAtMillis,
          sendAt,
          settledAt,
          baseStatus,
          hasSnooze: thread.snoozedUntil != null || thread.snoozeWakeReason != null,
          wakeAt: listWakeTime(thread),
          limitResetAt: thread.lastErrorClass === "usage_limit" ? timestamp(thread.usageLimitResetAt) : 0,
          workStarted,
          statusStartedWorkingAt,
          statusStartedWaitingAt,
          provider: providerDriver,
          handoffProviders,
          model: modelLabel,
          modelRevision: JSON.stringify(thread.modelSelection ?? null),
          error: errorDetails(thread),
          search: threadSearchFields(thread),
          icon,
          prBadge: threadPullBadge(thread, this.environment.id),
          visit: visitMetadata(thread),
          isScratch: this.isScratch(string(project.workspaceRoot)),
          scopedId: scopedThreadId(this.environment.id, id),
          scopedProjectId: scopedThreadId(this.environment.id, rawProjectId),
          projectTitle: string(project.title) || "Project",
          branch: string(thread.branch),
          title: string(thread.title),
          pinRank: thread.pinnedAt != null ? 0 : -1,
          pinKey: typeof thread.pinOrderKey === "string" ? thread.pinOrderKey : null,
          activeOrderKey: string(thread.activeOrderKey),
          canMarkUnread: Boolean(thread.latestRunCompletedAt),
          followsAutoSettle: thread.autoSettleDisabledAt == null,
          regeneratingTitle: thread.titleRegeneration != null,
          defaultToolViewKey: JSON.stringify([this.environment.id, this.serial, id, -1]),
        };
        this.threadStaticCache.set(id, cached);
      }
      const lifecycle = now > 0 && cached.hasSnooze ? threadLifecycleStatus(thread, now) : null;
      const rowStatus =
        now > 0 && cached.hasSnooze ? status(thread, now) : cached.baseStatus;
      let isWorking = cached.rawWorking;
      const graceEligible = !cached.settled && (rowStatus === "" || rowStatus === "Done");
      if (now > 0) {
        if (cached.rawWorking) {
          this.previouslyWorking.add(id);
          this.workingExitGrace.delete(id);
        } else if (this.previouslyWorking.has(id)) {
          this.previouslyWorking.delete(id);
          if (graceEligible) {
            this.workingExitGrace.set(id, { exitedAt: clockNow, returnAt: clockNow });
          } else {
            this.workingExitGrace.delete(id);
          }
        }
      }
      const grace = this.workingExitGrace.get(id);
      let graceReturnAt = 0;
      if (grace) {
        if (now > 0 && graceEligible && clockNow - grace.exitedAt < 2000) {
          isWorking = true;
        } else {
          graceReturnAt = grace.returnAt;
        }
      }
      const history = this.transcripts.get(id);
      const cumulative = history?.cumulativeChanges() ?? null;
      const rows = history
        ? history.feed().map((row) => {
            if (!row.message?.canFork) return row;
            const sourceId = history.row(row.id)?.sourceThreadId;
            const source =
              sourceId && sourceId !== id ? this.transcripts.get(sourceId) : undefined;
            return source && !history.forkPoint(row.id, source)
              ? { ...row, message: { ...row.message, canFork: false } }
              : row;
          })
        : [];
      const statusStartedAt =
        rowStatus === "Working" || rowStatus === "Goal"
          ? cached.statusStartedWorkingAt
          : rowStatus === "Waiting"
            ? cached.statusStartedWaitingAt
            : 0;
      const returnAt = Math.max(
        cached.activityAt,
        cached.unsettledAt,
        cached.createdAtMillis,
        graceReturnAt,
      );
      rowsOut.push({
        id: cached.scopedId,
        listed: cached.listed,
        serverThreadId: id,
        environmentId: this.environment.id,
        project: cached.projectTitle,
        projectId: cached.scopedProjectId,
        branch: cached.branch,
        machineSymbol: machine,
        connectionBadge,
        searchTerms: cached.search.searchTerms,
        searchReferences: cached.search.searchReferences,
        projectIconKind: cached.icon.projectIconKind,
        projectIcon: cached.icon.projectIcon,
        projectInitials: cached.icon.projectInitials,
        projectIconColor: cached.icon.projectIconColor,
        prBadgeNumber: cached.prBadge.prBadgeNumber,
        prBadgeState: cached.prBadge.prBadgeState,
        prBadgeUrl: cached.prBadge.prBadgeUrl,
        prBadgeProjectId: cached.prBadge.prBadgeProjectId,
        prBadgeCount: cached.prBadge.prBadgeCount,
        provider: cached.provider,
        handoffProviders: cached.handoffProviders,
        model: cached.model,
        modelRevision: cached.modelRevision,
        lastError: cached.error.message,
        lastErrorTime: cached.error.time,
        settled: cached.settled,
        canSettle,
        canArchive: canLiveMutate,
        canDelete: canLiveMutate,
        canMarkUnread: canLiveMutate && cached.canMarkUnread,
        isScratch: cached.isScratch,
        working: isWorking,
        wakeAt: supportsSnooze ? cached.wakeAt : 0,
        limitResetAt: supportsSnooze ? cached.limitResetAt : 0,
        cumulativeTurnCount: cumulative?.turnCount ?? 0,
        cumulativeAdditions: cumulative?.additions ?? 0,
        cumulativeDeletions: cumulative?.deletions ?? 0,
        cumulativeFiles: cumulative?.fileCount ?? 0,
        wokeAt: lifecycle?.state === "woke" ? lifecycle.at : "",
        pinRank: cached.pinRank,
        pinKey: cached.pinKey,
        activeOrderKey: cached.activeOrderKey,
        createdAtMillis: cached.createdAtMillis,
        activityAt: cached.activityAt,
        returnAt,
        sendAt: cached.sendAt,
        settledAt: cached.settledAt,
        statusStartedAt,
        title: cached.title,
        canRegenerateTitle,
        canSetAutoSettle,
        followsAutoSettle: cached.followsAutoSettle,
        regeneratingTitle: cached.regeneratingTitle,
        status: rowStatus,
        visit: lifecycle?.state === "woke" ? visitMetadata(thread, lifecycle.at) : cached.visit,
        updatedAt: relativeTime(cached.activityAt, now),
        rows,
        toolViewKey: history ? this.toolViewKey(id) : cached.defaultToolViewKey,
        markdownRevision: history?.markdownRevision ?? 0,
        history: history
          ? history.summary()
          : { ready: false, synchronized: false, hasMore: false, loading: false, error: "" },
        controls:
          history || hasControlOperations
            ? this.controls(id)
            : { ...emptyControls(), accessKey },
      });
    }
    if (this.threadStaticCache.size > this.shells.size + 32) {
      for (const cachedId of this.threadStaticCache.keys()) {
        if (!this.shells.has(cachedId)) this.threadStaticCache.delete(cachedId);
      }
    }
    return rowsOut.sort(
      (left, right) =>
        Number(left.settled) - Number(right.settled) ||
        right.activityAt - left.activityAt ||
        (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
    );
  }
}

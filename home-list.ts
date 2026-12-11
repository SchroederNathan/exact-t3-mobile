import { needsServerMessageSearch, scoreThreadSearch } from "./search-excerpt";

export interface HomeEnvironmentInput {
  id: string;
  label: string;
  enabled: boolean;
}

export interface HomeProjectInput {
  id: string;
  title: string;
  environmentId: string;
  workspaceRoot: string;
  isScratch: boolean;
  pinned: boolean;
  updatedAt: number;
  repositoryKey: string;
}

export interface HomeThreadInput {
  id: string;
  serverThreadId: string;
  environmentId: string;
  project: string;
  projectId: string;
  branch: string;
  title: string;
  listed: boolean;
  settled: boolean;
  working: boolean;
  pinRank: number;
  wakeAt: number;
  status: string;
  activityAt: number;
  returnAt: number;
  sendAt: number;
  settledAt: number;
  activeOrderKey: string;
  searchTerms: readonly string[];
  searchReferences: readonly string[];
}

export interface HomeDraftInput {
  key: string;
  kind: string;
  title: string;
  threadId: string;
  environmentId: string;
  projectId: string;
  branch: string;
  environmentLabel: string;
  machineSymbol: string;
  faviconUrl: string;
  monogram: string;
  monogramColor: string;
}

export interface HomeSearchHitInput {
  id: string;
  snippet: string;
  source: string;
  messageId: string;
}

export interface HomeProjectScope {
  id: string;
  title: string;
  projectIds: string[];
  repositoryKey: string;
  lastActivityAt: number;
}

export interface HomeSearchRow {
  id: string;
  contentOnly: boolean;
  messageId: string;
}

export interface HomeListProjection {
  filterEnvironments: Array<{ id: string; label: string }>;
  projectScopes: Array<{ id: string; title: string }>;
  resolvedProject: string;
  selectedProjectLabel: string;
  filteredDraftKeys: string[];
  searching: boolean;
  needsServerSearch: boolean;
  searchRows: HomeSearchRow[];
  activeIds: string[];
  workingIds: string[];
  snoozedIds: string[];
  settledIds: string[];
  totalSettledCount: number;
  hiddenSettledCount: number;
  hasLiveTimer: boolean;
}

function codeUnitCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

const LOWER_ALPHABET = "abcdefghijklmnopqrstuvwxyz";
const BASE62_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function midpointInAlphabet(low: string, high: string, alphabet: string): string | null {
  const maxIndex = alphabet.length;
  const midChar = alphabet[Math.floor(maxIndex / 2)]!;
  let prefix = "";
  let diverged = false;
  for (let index = 0; index < 32; index++) {
    const lo = index < low.length ? alphabet.indexOf(low[index]!) : 0;
    const hi =
      !high || diverged
        ? maxIndex
        : index < high.length
          ? alphabet.indexOf(high[index]!)
          : maxIndex;
    if (lo < 0 || hi < 0) return null;
    if (hi - lo > 1) {
      const candidate = prefix + alphabet[Math.floor((lo + hi) / 2)]!;
      if ((!low || low < candidate) && (!high || candidate < high)) return candidate;
    }
    if (lo < hi) {
      prefix += alphabet[lo]!;
      diverged = true;
    } else if (lo === hi) {
      if (high && index >= low.length && index < high.length && lo === 0) {
        return null;
      }
      prefix += alphabet[lo]!;
    } else {
      return null;
    }
  }
  const fallback = `${low}${midChar}`;
  return (!low || low < fallback) && (!high || fallback < high) ? fallback : null;
}

export function betweenOrderKey(before: string | null, after: string | null): string {
  const low = (before ?? "").trim();
  const high = (after ?? "").trim();
  if (!low && !high) return "n";
  if (low && high && low >= high) {
    return `${low}n`;
  }
  const lowerOnly = (!low || /^[a-z]+$/.test(low)) && (!high || /^[a-z]+$/.test(high));
  if (lowerOnly) {
    const mid = midpointInAlphabet(low, high, LOWER_ALPHABET);
    if (mid) return mid;
  }
  const base62Only = (!low || /^[0-9A-Za-z]+$/.test(low)) && (!high || /^[0-9A-Za-z]+$/.test(high));
  if (base62Only) {
    const mid = midpointInAlphabet(low, high, BASE62_ALPHABET);
    if (mid) return mid;
  }
  return `${low}n`;
}

export function buildHomeProjectScopes(
  projects: readonly HomeProjectInput[],
  threads: readonly HomeThreadInput[],
  selectedEnvironment: string,
  projectGrouping = "repository",
  environments: readonly HomeEnvironmentInput[] = [],
): HomeProjectScope[] {
  const scoped = projects.filter(
    (project) =>
      !project.isScratch &&
      (selectedEnvironment === "" || project.environmentId === selectedEnvironment),
  );
  const envLabels = new Map(environments.map((env) => [env.id, env.label]));
  const titleCounts = new Map<string, number>();
  for (const project of scoped) {
    const key = (project.title || "Project").toLowerCase();
    titleCounts.set(key, (titleCounts.get(key) ?? 0) + 1);
  }
  const activityByProject = new Map<string, number>();
  for (const thread of threads) {
    if (!thread.listed) continue;
    const prev = activityByProject.get(thread.projectId) ?? 0;
    const candidate = Math.max(thread.activityAt, thread.returnAt, thread.sendAt);
    if (candidate > prev) activityByProject.set(thread.projectId, candidate);
  }
  const grouped = new Map<string, HomeProjectScope>();
  for (const project of scoped) {
    const groupKey =
      projectGrouping === "separate"
        ? project.id
        : projectGrouping === "repository_path"
          ? project.repositoryKey
            ? `repo-path:${project.repositoryKey}::${project.workspaceRoot}`
            : project.id
          : project.repositoryKey
            ? `repo:${project.repositoryKey}`
            : project.id;
    const baseTitle = project.title || "Project";
    const envLabel = envLabels.get(project.environmentId) ?? "";
    const title =
      projectGrouping === "separate" && (titleCounts.get(baseTitle.toLowerCase()) ?? 0) > 1 && envLabel
        ? `${baseTitle} · ${envLabel}`
        : baseTitle;
    const lastActivity = Math.max(activityByProject.get(project.id) ?? 0, project.updatedAt);
    const existing = grouped.get(groupKey);
    if (existing) {
      existing.projectIds.push(project.id);
      if (lastActivity > existing.lastActivityAt) {
        existing.lastActivityAt = lastActivity;
        if (project.title) existing.title = title;
      }
    } else {
      grouped.set(groupKey, {
        id: groupKey,
        title,
        projectIds: [project.id],
        repositoryKey: project.repositoryKey,
        lastActivityAt: lastActivity,
      });
    }
  }
  return [...grouped.values()].sort(
    (left, right) =>
      right.lastActivityAt - left.lastActivityAt ||
      left.title.localeCompare(right.title, undefined, { sensitivity: "base" }) ||
      codeUnitCompare(left.id, right.id),
  );
}

export function resolveSelectedProjectScope(
  selectedProject: string,
  allProjects: readonly HomeProjectInput[],
  scopes: readonly HomeProjectScope[],
): HomeProjectScope | undefined {
  if (!selectedProject) return undefined;
  const direct = scopes.find(
    (scope) => scope.id === selectedProject || scope.projectIds.includes(selectedProject),
  );
  if (direct) return direct;
  // Preserve matching repository scope across environment switches.
  const previousProject = allProjects.find((project) => project.id === selectedProject);
  const repoKey = selectedProject.startsWith("repo-path:")
    ? selectedProject.slice(10).split("::")[0] ?? ""
    : selectedProject.startsWith("repo:")
      ? selectedProject.slice(5)
      : previousProject?.repositoryKey ?? "";
  if (repoKey) {
    return scopes.find((scope) => scope.repositoryKey === repoKey);
  }
  return undefined;
}

export function sortActiveThreads<T extends HomeThreadInput>(threads: readonly T[]): T[] {
  return [...threads].sort((left, right) => {
    const leftKey = left.activeOrderKey;
    const rightKey = right.activeOrderKey;
    if (leftKey !== rightKey) {
      if (!leftKey) return 1;
      if (!rightKey) return -1;
      return codeUnitCompare(leftKey, rightKey);
    }
    return (
      right.returnAt - left.returnAt ||
      right.activityAt - left.activityAt ||
      codeUnitCompare(left.serverThreadId, right.serverThreadId) ||
      codeUnitCompare(left.environmentId, right.environmentId)
    );
  });
}

export function sortWorkingThreads<T extends HomeThreadInput>(threads: readonly T[]): T[] {
  return [...threads].sort(
    (left, right) =>
      right.sendAt - left.sendAt ||
      right.activityAt - left.activityAt ||
      codeUnitCompare(left.serverThreadId, right.serverThreadId) ||
      codeUnitCompare(left.environmentId, right.environmentId),
  );
}

export function sortSettledThreads<T extends HomeThreadInput>(threads: readonly T[]): T[] {
  return [...threads].sort(
    (left, right) =>
      right.settledAt - left.settledAt ||
      codeUnitCompare(left.serverThreadId, right.serverThreadId) ||
      codeUnitCompare(left.environmentId, right.environmentId),
  );
}

export function sortSnoozedThreads<T extends HomeThreadInput>(threads: readonly T[]): T[] {
  return [...threads].sort(
    (left, right) =>
      left.wakeAt - right.wakeAt ||
      codeUnitCompare(left.serverThreadId, right.serverThreadId) ||
      codeUnitCompare(left.environmentId, right.environmentId),
  );
}

export function projectHomeList(input: {
  environments: readonly HomeEnvironmentInput[];
  projects: readonly HomeProjectInput[];
  threads: readonly HomeThreadInput[];
  drafts: readonly HomeDraftInput[];
  hits: readonly HomeSearchHitInput[];
  selectedEnvironment: string;
  selectedProject: string;
  query: string;
  showWorking: boolean;
  showSettled: boolean;
  showSnoozed: boolean;
  workingShelfEnabled: boolean;
  settledLimit: number;
  selectedId: string;
  now: number;
  projectGrouping?: string;
}): HomeListProjection {
  const filterEnvironments = input.environments
    .filter((env) => env.enabled)
    .sort((left, right) => left.label.localeCompare(right.label, undefined, { sensitivity: "base" }))
    .map((env) => ({ id: env.id, label: env.label }));

  const validSelectedEnvironment =
    input.selectedEnvironment &&
    input.environments.some((env) => env.id === input.selectedEnvironment && env.enabled)
      ? input.selectedEnvironment
      : "";

  const scopes = buildHomeProjectScopes(
    input.projects,
    input.threads,
    validSelectedEnvironment,
    input.projectGrouping ?? "repository",
    input.environments,
  );
  const resolvedScope = resolveSelectedProjectScope(input.selectedProject, input.projects, scopes);
  const allowedProjectIds = resolvedScope ? new Set(resolvedScope.projectIds) : null;

  const trimmedQuery = input.query.trim().slice(0, 200).trim();
  const searching = trimmedQuery.length > 0;
  const queryLower = trimmedQuery.toLowerCase();

  const filteredDraftKeys = input.drafts
    .filter((draft) => {
      if (validSelectedEnvironment && draft.environmentId !== validSelectedEnvironment) return false;
      if (allowedProjectIds && !allowedProjectIds.has(draft.projectId)) return false;
      if (
        searching &&
        !draft.title.toLowerCase().includes(queryLower) &&
        !draft.branch.toLowerCase().includes(queryLower) &&
        !draft.environmentLabel.toLowerCase().includes(queryLower)
      ) {
        return false;
      }
      return true;
    })
    .map((draft) => draft.key);

  const scopedThreads = input.threads.filter((thread) => {
    if (!thread.listed) return false;
    if (validSelectedEnvironment && thread.environmentId !== validSelectedEnvironment) return false;
    if (allowedProjectIds && !allowedProjectIds.has(thread.projectId)) return false;
    return true;
  });

  if (searching) {
    const scored: Array<{ thread: HomeThreadInput; score: number }> = [];
    const metadataMatchedIds = new Set<string>();
    for (const thread of scopedThreads) {
      const score = scoreThreadSearch(
        {
          title: thread.title,
          project: thread.project,
          branch: thread.branch,
          searchReferences: thread.searchReferences,
          searchTerms: thread.searchTerms,
          activityAt: thread.activityAt,
        },
        trimmedQuery,
        input.now,
      );
      if (score > 0) {
        metadataMatchedIds.add(thread.id);
        scored.push({ thread, score });
      }
    }
    scored.sort(
      (left, right) =>
        right.score - left.score ||
        right.thread.activityAt - left.thread.activityAt ||
        codeUnitCompare(left.thread.serverThreadId, right.thread.serverThreadId),
    );
    const rankedMatches: HomeSearchRow[] = scored.map(({ thread }) => ({
      id: thread.id,
      contentOnly: false,
      messageId: "",
    }));
    const scopedById = new Map(scopedThreads.map((thread) => [thread.id, thread]));
    const contentOnly: HomeSearchRow[] = [];
    const seenContent = new Set<string>();
    for (const hit of input.hits) {
      if (metadataMatchedIds.has(hit.id) || seenContent.has(hit.id)) continue;
      if (!scopedById.has(hit.id)) continue;
      seenContent.add(hit.id);
      contentOnly.push({
        id: hit.id,
        contentOnly: true,
        messageId: hit.messageId,
      });
    }
    const searchRows = [...rankedMatches, ...contentOnly];
    const hasLiveTimer = searchRows.some(({ id }) => {
      const thread = scopedById.get(id);
      return Boolean(thread && (thread.status === "Working" || thread.status === "Waiting" || thread.status === "Goal"));
    });
    return {
      filterEnvironments,
      projectScopes: scopes.map((scope) => ({ id: scope.id, title: scope.title })),
      resolvedProject: resolvedScope?.id ?? "",
      selectedProjectLabel: resolvedScope?.title ?? "All projects",
      filteredDraftKeys,
      searching: true,
      needsServerSearch: needsServerMessageSearch(trimmedQuery),
      searchRows,
      activeIds: [],
      workingIds: [],
      snoozedIds: [],
      settledIds: [],
      totalSettledCount: 0,
      hiddenSettledCount: 0,
      hasLiveTimer,
    };
  }

  const awake = scopedThreads.filter((thread) => thread.wakeAt <= input.now);
  const snoozed = sortSnoozedThreads(scopedThreads.filter((thread) => thread.wakeAt > input.now));
  const pinned = awake
    .filter((thread) => !thread.settled && thread.pinRank >= 0)
    .sort((left, right) => left.pinRank - right.pinRank);
  const unpinnedActive = awake.filter((thread) => !thread.settled && thread.pinRank < 0);
  const working = input.workingShelfEnabled
    ? sortWorkingThreads(unpinnedActive.filter((thread) => thread.working))
    : [];
  const ordinary = sortActiveThreads(
    input.workingShelfEnabled
      ? unpinnedActive.filter((thread) => !thread.working)
      : unpinnedActive,
  );
  const active = [...pinned, ...ordinary];
  const allSettled = sortSettledThreads(awake.filter((thread) => thread.settled));
  const limit = Math.max(10, input.settledLimit);
  const cappedSettled = allSettled.slice(0, limit);
  if (
    input.selectedId &&
    !cappedSettled.some((thread) => thread.id === input.selectedId)
  ) {
    const selectedSettled = allSettled.find((thread) => thread.id === input.selectedId);
    if (selectedSettled) cappedSettled.push(selectedSettled);
  }
  const hiddenSettledCount = Math.max(0, allSettled.length - cappedSettled.length);

  const visibleTimerThreads = [
    ...active,
    ...(input.showWorking
      ? working
      : working.filter((thread) => thread.id === input.selectedId)),
  ];
  const hasLiveTimer = visibleTimerThreads.some(
    (thread) => thread.status === "Working" || thread.status === "Waiting" || thread.status === "Goal",
  );

  return {
    filterEnvironments,
    projectScopes: scopes.map((scope) => ({ id: scope.id, title: scope.title })),
    resolvedProject: resolvedScope?.id ?? "",
    selectedProjectLabel: resolvedScope?.title ?? "All projects",
    filteredDraftKeys,
    searching: false,
    needsServerSearch: false,
    searchRows: [],
    activeIds: active.map((thread) => thread.id),
    workingIds: working.map((thread) => thread.id),
    snoozedIds: snoozed.map((thread) => thread.id),
    settledIds: cappedSettled.map((thread) => thread.id),
    totalSettledCount: allSettled.length,
    hiddenSettledCount,
    hasLiveTimer,
  };
}

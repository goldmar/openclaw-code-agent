import { canonicalizeSessionRoute } from "./session-route";
import { normalizeTaskOutcomeReport } from "./session-task-outcome";
import type { CompletionSummaryFact } from "./completion-summary-coordinator";
import { REASONING_EFFORT_SET, REPO_INTEGRATION_POLICY_SET, WORKTREE_STRATEGY_SET } from "./types";
import type {
  ManagedWorktreeLifecycleState,
  PersistedSessionInfo,
  PersistedTaskFlowMirror,
  PersistedWorktreeLifecycle,
  SessionApprovalPromptMessageKind,
  SessionApprovalPromptStatus,
  SessionApprovalPromptTransport,
  SessionStatus,
  KillReason,
  ReasoningEffort,
  PermissionMode,
  PlanApprovalMode,
  PlanApprovalContext,
  SessionLifecycle,
  SessionApprovalState,
  SessionWorktreeState,
  SessionRuntimeState,
  SessionRuntimeRecoveryDiagnostics,
  SessionDeliveryState,
  ApprovalExecutionState,
  SessionActionToken,
  SessionActionKind,
  SessionRoute,
  SessionBackendRef,
  SessionCompletionSummaryRecord,
  SessionNotificationDedupeRecord,
  SessionNotificationDedupeStatus,
  WorktreeStrategy,
  RepoIntegrationPolicy,
  RepoPolicyRecord,
  RepoProviderKind,
} from "./types";

export const STORE_SCHEMA_VERSION = 7;

export interface SessionStoreSchema {
  schemaVersion: number;
  /**
   * Monotonic write counter. Writers merge with the on-disk index when it changed
   * since they last read or wrote it; the counter makes that visible in logs.
   * Absent in stores written before it existed (treated as 0).
   */
  revision?: number;
  sessions: PersistedSessionInfo[];
  actionTokens: SessionActionToken[];
  repoPolicies: RepoPolicyRecord[];
}

const VALID_PERSISTED_STATUSES = new Set<SessionStatus>(["running", "completed", "failed", "killed"]);
const VALID_TASK_FLOW_MIRROR_STATUSES = new Set<PersistedTaskFlowMirror["status"]>([
  "queued",
  "running",
  "waiting",
  "blocked",
  "succeeded",
  "failed",
  "cancelled",
  "lost",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object";
}

function toNonEmptyString(value: unknown, fallback = ""): string {
  return typeof value === "string" && value.trim().length > 0 ? value : fallback;
}

function toOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function normalizeCompletionWakeSummaryFact(raw: unknown): CompletionSummaryFact | undefined {
  if (!isRecord(raw) || raw.required !== true) return undefined;
  const producer = raw.producer;
  if (producer !== "terminal" && producer !== "goal" && producer !== "worktree"
    && producer !== "worktree-pr" && producer !== "legacy") return undefined;
  return {
    required: true,
    producer,
    outcomeKey: toOptionalString(raw.outcomeKey),
    fallbackFingerprint: toOptionalString(raw.fallbackFingerprint),
  };
}

function toOptionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function toOptionalTaskFlowMirror(value: unknown): PersistedTaskFlowMirror | undefined {
  if (!isRecord(value)) return undefined;
  const flowId = toOptionalString(value.flowId);
  const revision = toOptionalNumber(value.revision);
  if (!flowId || revision === undefined) return undefined;
  const status = typeof value.status === "string" && VALID_TASK_FLOW_MIRROR_STATUSES.has(value.status as PersistedTaskFlowMirror["status"])
    ? value.status as PersistedTaskFlowMirror["status"]
    : undefined;
  const cancelRequestedAt = toOptionalNumber(value.cancelRequestedAt);
  return {
    flowId,
    revision,
    ...(status ? { status } : {}),
    ...(cancelRequestedAt !== undefined ? { cancelRequestedAt } : {}),
  };
}

function toOptionalReasoningEffort(value: unknown): ReasoningEffort | undefined {
  return typeof value === "string" && REASONING_EFFORT_SET.has(value as ReasoningEffort)
    ? value as ReasoningEffort
    : undefined;
}

function toOptionalPositiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function toOptionalPermissionMode(value: unknown): PermissionMode | undefined {
  return value === "default" || value === "plan" || value === "bypassPermissions"
    ? value
    : undefined;
}

function toOptionalPlanApprovalMode(value: unknown): PlanApprovalMode | undefined {
  return value === "approve" || value === "ask" || value === "delegate"
    ? value
    : undefined;
}

function toOptionalPlanApprovalContext(value: unknown): PlanApprovalContext | undefined {
  return value === "plan-mode" ? value : undefined;
}

function toOptionalWorktreeStrategy(value: unknown): WorktreeStrategy | undefined {
  return typeof value === "string" && WORKTREE_STRATEGY_SET.has(value as WorktreeStrategy)
    ? value as WorktreeStrategy
    : undefined;
}

function toOptionalRepoIntegrationPolicy(value: unknown): RepoIntegrationPolicy | undefined {
  return typeof value === "string" && REPO_INTEGRATION_POLICY_SET.has(value as RepoIntegrationPolicy)
    ? value as RepoIntegrationPolicy
    : undefined;
}

function toOptionalRepoProvider(value: unknown): RepoProviderKind | undefined {
  return value === "github" || value === "unsupported" ? value : undefined;
}

function toOptionalRepoPolicySource(value: unknown): "stored" | "seeded" | "unknown" | undefined {
  return value === "stored" || value === "seeded" || value === "unknown" ? value : undefined;
}

function toOptionalKillReason(value: unknown): KillReason | undefined {
  return value === "user" || value === "idle-timeout" || value === "startup-timeout" || value === "shutdown" || value === "done" || value === "unknown"
    ? value
    : undefined;
}

function toOptionalLifecycle(value: unknown): SessionLifecycle | undefined {
  return value === "starting"
    || value === "active"
    || value === "awaiting_plan_decision"
    || value === "awaiting_user_input"
    || value === "awaiting_worktree_decision"
    || value === "suspended"
    || value === "terminal"
    ? value
    : undefined;
}

function toOptionalApprovalState(value: unknown): SessionApprovalState | undefined {
  return value === "not_required"
    || value === "pending"
    || value === "approved"
    || value === "changes_requested"
    || value === "rejected"
    ? value
    : undefined;
}

function toOptionalWorktreeState(value: unknown): SessionWorktreeState | undefined {
  return value === "none"
    || value === "provisioned"
    || value === "pending_decision"
    || value === "merge_conflict_resolving"
    || value === "merge_in_progress"
    || value === "pr_in_progress"
    || value === "merged"
    || value === "released"
    || value === "pr_open"
    || value === "dismissed"
    || value === "cleanup_failed"
    ? value
    : undefined;
}

function toOptionalManagedWorktreeLifecycleState(value: unknown): ManagedWorktreeLifecycleState | undefined {
  return value === "none"
    || value === "provisioned"
    || value === "pending_decision"
    || value === "merge_conflict_resolving"
    || value === "pr_open"
    || value === "merged"
    || value === "released"
    || value === "dismissed"
    || value === "no_change"
    || value === "cleanup_failed"
    ? value
    : undefined;
}

function toOptionalRuntimeState(value: unknown): SessionRuntimeState | undefined {
  return value === "live" || value === "stopped" ? value : undefined;
}

function normalizeRuntimeRecovery(raw: unknown): SessionRuntimeRecoveryDiagnostics | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.reason !== "persisted-running-without-runtime") return undefined;
  const recoveredAt = toOptionalString(raw.recoveredAt);
  if (!recoveredAt || !Number.isFinite(Date.parse(recoveredAt))) return undefined;
  const normalizedStatus = raw.normalizedStatus === "killed" ? "killed" : undefined;
  if (!normalizedStatus) return undefined;
  return {
    reason: "persisted-running-without-runtime",
    recoveredAt,
    rawStatus: toOptionalString(raw.rawStatus),
    rawLifecycle: toOptionalString(raw.rawLifecycle),
    rawRuntimeState: toOptionalString(raw.rawRuntimeState),
    rawResumable: typeof raw.rawResumable === "boolean" ? raw.rawResumable : undefined,
    rawCompletedAt: toOptionalNumber(raw.rawCompletedAt),
    rawOutputPath: toOptionalString(raw.rawOutputPath),
    normalizedStatus,
    normalizedLifecycle: toOptionalLifecycle(raw.normalizedLifecycle),
    normalizedRuntimeState: toOptionalRuntimeState(raw.normalizedRuntimeState),
  };
}

function buildRuntimeRecoveryDiagnostics(raw: Record<string, unknown>): SessionRuntimeRecoveryDiagnostics {
  return {
    reason: "persisted-running-without-runtime",
    recoveredAt: new Date().toISOString(),
    rawStatus: toOptionalString(raw.status),
    rawLifecycle: toOptionalString(raw.lifecycle),
    rawRuntimeState: toOptionalString(raw.runtimeState),
    rawResumable: typeof raw.resumable === "boolean" ? raw.resumable : undefined,
    rawCompletedAt: toOptionalNumber(raw.completedAt),
    rawOutputPath: toOptionalString(raw.outputPath),
    normalizedStatus: "killed",
    normalizedLifecycle: "suspended",
    normalizedRuntimeState: "stopped",
  };
}

function toOptionalApprovalPromptStatus(value: unknown): SessionApprovalPromptStatus | undefined {
  return value === "not_sent"
    || value === "sending"
    || value === "delivered"
    || value === "fallback_delivered"
    || value === "failed"
    ? value
    : undefined;
}

function toOptionalApprovalPromptTransport(value: unknown): SessionApprovalPromptTransport | undefined {
  if (value === "direct-telegram") return "direct-message";
  return value === "none" || value === "direct-message" || value === "wake-only"
    ? value
    : undefined;
}

function toOptionalApprovalPromptMessageKind(value: unknown): SessionApprovalPromptMessageKind | undefined {
  return value === "none" || value === "canonical_buttons" || value === "explicit_fallback_text"
    ? value
    : undefined;
}

function toOptionalDeliveryState(value: unknown): SessionDeliveryState | undefined {
  return value === "idle" || value === "notifying" || value === "wake_pending" || value === "failed"
    ? value
    : undefined;
}

function toOptionalNotificationDedupeStatus(value: unknown): SessionNotificationDedupeStatus | undefined {
  return value === "in_flight" || value === "delivered" || value === "injection_unknown" ? value : undefined;
}

function normalizeNotificationDedupeRecords(value: unknown): SessionNotificationDedupeRecord[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const records = value
    .map((raw): SessionNotificationDedupeRecord | undefined => {
      if (!isRecord(raw)) return undefined;
      const key = toOptionalString(raw.key);
      const status = toOptionalNotificationDedupeStatus(raw.status);
      const recordedAt = toOptionalString(raw.recordedAt);
      if (!key || !status || !recordedAt || !Number.isFinite(Date.parse(recordedAt))) return undefined;
      return {
        key,
        status,
        recordedAt,
        label: toOptionalString(raw.label),
        ...(toOptionalString(raw.injectionAttemptId) ? { injectionAttemptId: toOptionalString(raw.injectionAttemptId) } : {}),
      };
    })
    .filter((record): record is SessionNotificationDedupeRecord => Boolean(record));
  // Unknown non-idempotent appends must not become replayable through age or retention.
  const ordinary = records.filter((record) => record.status !== "injection_unknown").slice(-64);
  return records.length > 0 ? records.filter((record) => record.status === "injection_unknown" || ordinary.includes(record)) : undefined;
}

function normalizeCompletionSummaryRecords(value: unknown): SessionCompletionSummaryRecord[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const records = value
    .map((raw): SessionCompletionSummaryRecord | undefined => {
      if (!isRecord(raw)) return undefined;
      const key = toOptionalString(raw.key);
      const recordedAt = toOptionalString(raw.recordedAt);
      if (!key || !recordedAt || !Number.isFinite(Date.parse(recordedAt))) return undefined;
      const linkedKeys = Array.isArray(raw.linkedKeys)
        ? [...new Set(raw.linkedKeys.map(toOptionalString).filter((value): value is string => Boolean(value && value !== key)))]
        : undefined;
      return {
        key,
        linkedKeys: linkedKeys && linkedKeys.length > 0 ? linkedKeys : undefined,
        recordedAt,
        label: toOptionalString(raw.label),
        skipReason: toOptionalString(raw.skipReason),
      };
    })
    .filter((record): record is SessionCompletionSummaryRecord => Boolean(record));
  return records.length > 0 ? records.slice(-1024) : undefined;
}

function toOptionalApprovalExecutionState(value: unknown): ApprovalExecutionState | undefined {
  return value === "awaiting_plan_output"
    || value === "awaiting_approval"
    || value === "approved_then_implemented"
    || value === "implemented_without_required_approval"
    || value === "not_plan_gated"
    ? value
    : undefined;
}

/** Every action kind a stored token may carry (a missing kind drops its buttons on reload). */
const ACTION_KINDS = {
  "plan-approve": true,
  "plan-request-changes": true,
  "plan-reject": true,
  "plan-offer-start": true,
  "plan-offer-dismiss": true,
  "repo-policy-set": true,
  "worktree-merge": true,
  "worktree-create-pr": true,
  "worktree-update-pr": true,
  "worktree-view-pr": true,
  "worktree-decide-later": true,
  "worktree-dismiss": true,
  "session-resume": true,
  "session-restart": true,
  "plugin-update-install": true,
  "plugin-update-remind-later": true,
  "plugin-update-dismiss": true,
  "plugin-update-restart": true,
  "view-output": true,
  "question-answer": true,
  "goal-verifiers-confirm": true,
  "goal-verifiers-decline": true,
} satisfies Record<SessionActionKind, true>;

function toOptionalActionKind(value: unknown): SessionActionKind | undefined {
  return typeof value === "string" && Object.hasOwn(ACTION_KINDS, value) ? value as SessionActionKind : undefined;
}

function normalizeRoute(raw: unknown): SessionRoute | undefined {
  if (!isRecord(raw)) return undefined;
  const provider = toOptionalString(raw.provider);
  const accountId = toOptionalString(raw.accountId);
  const target = toOptionalString(raw.target);
  const threadId = toOptionalString(raw.threadId);
  const sessionKey = toOptionalString(raw.sessionKey);
  if (!provider || !target) return undefined;
  return { provider, accountId, target, threadId, sessionKey };
}

function normalizeBackendRef(
  raw: unknown,
  fallbackHarness: unknown,
  harnessSessionId: string,
): SessionBackendRef | undefined {
  if (isRecord(raw)) {
    const kind = toOptionalString(raw.kind);
    const conversationId = toOptionalString(raw.conversationId);
    if (
      conversationId &&
      (kind === "claude-code" || kind === "codex-app-server" || kind === "opencode-server" || kind === "opencode-v2")
    ) {
      return {
        kind,
        conversationId,
        runId: toOptionalString(raw.runId),
      };
    }
  }
  if (fallbackHarness === "claude-code") {
    return {
      kind: "claude-code",
      conversationId: harnessSessionId,
    };
  }
  return undefined;
}

function normalizeWorktreeLifecycle(raw: unknown): PersistedWorktreeLifecycle | undefined {
  if (!isRecord(raw)) return undefined;
  const state = toOptionalManagedWorktreeLifecycleState(raw.state);
  const updatedAt = toOptionalString(raw.updatedAt);
  if (!state || !updatedAt) return undefined;
  const resolutionSource = toOptionalString(raw.resolutionSource);
  return {
    state,
    updatedAt,
    resolvedAt: toOptionalString(raw.resolvedAt),
    resolutionSource: resolutionSource === "agent_merge"
      || resolutionSource === "agent_pr"
      || resolutionSource === "strategy_no_change"
      || resolutionSource === "lifecycle_resolver"
      || resolutionSource === "dismiss"
      || resolutionSource === "maintenance"
      ? resolutionSource
      : undefined,
    baseBranch: toOptionalString(raw.baseBranch),
    targetRepo: toOptionalString(raw.targetRepo),
    pushRemote: toOptionalString(raw.pushRemote),
    notes: Array.isArray(raw.notes) ? raw.notes.filter((note): note is string => typeof note === "string" && note.length > 0) : undefined,
  };
}

/**
 * ISO timestamp from an ISO string or epoch milliseconds. Values outside the
 * Date range yield undefined: `toISOString` would throw, and one corrupt row
 * must not fail the whole store load.
 */
function toIsoTimestamp(value: unknown): string | undefined {
  const millis = typeof value === "number" && value > 0
    ? value
    : (typeof value === "string" && value.trim() ? Date.parse(value) : Number.NaN);
  const date = new Date(millis);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function synthesizeLegacyWorktreeLifecycle(raw: Record<string, unknown>): PersistedWorktreeLifecycle | undefined {
  const updatedAt =
    toOptionalString(raw.worktreeMergedAt)
    ?? toOptionalString(raw.worktreeDismissedAt)
    ?? toOptionalString(raw.pendingWorktreeDecisionSince)
    ?? toIsoTimestamp(raw.completedAt)
    ?? toIsoTimestamp(raw.createdAt)
    ?? new Date().toISOString();

  if (raw.worktreeMerged === true || raw.worktreeDisposition === "merged" || raw.worktreeState === "merged") {
    return {
      state: "merged",
      updatedAt,
      resolvedAt: toOptionalString(raw.worktreeMergedAt) ?? updatedAt,
      resolutionSource: "agent_merge",
      baseBranch: toOptionalString(raw.worktreeBaseBranch),
      targetRepo: toOptionalString(raw.worktreePrTargetRepo),
      pushRemote: toOptionalString(raw.worktreePushRemote),
    };
  }
  if (raw.worktreeDisposition === "dismissed" || raw.worktreeState === "dismissed") {
    return {
      state: "dismissed",
      updatedAt,
      resolvedAt: toOptionalString(raw.worktreeDismissedAt) ?? updatedAt,
      resolutionSource: "dismiss",
      baseBranch: toOptionalString(raw.worktreeBaseBranch),
      targetRepo: toOptionalString(raw.worktreePrTargetRepo),
      pushRemote: toOptionalString(raw.worktreePushRemote),
    };
  }
  if (raw.worktreeDisposition === "no-change-cleaned") {
    return {
      state: "no_change",
      updatedAt,
      resolvedAt: updatedAt,
      resolutionSource: "strategy_no_change",
      baseBranch: toOptionalString(raw.worktreeBaseBranch),
      targetRepo: toOptionalString(raw.worktreePrTargetRepo),
      pushRemote: toOptionalString(raw.worktreePushRemote),
    };
  }
  if (raw.worktreeDisposition === "pr-opened" || raw.worktreeState === "pr_open") {
    return {
      state: "pr_open",
      updatedAt,
      baseBranch: toOptionalString(raw.worktreeBaseBranch),
      targetRepo: toOptionalString(raw.worktreePrTargetRepo),
      pushRemote: toOptionalString(raw.worktreePushRemote),
    };
  }
  if (raw.pendingWorktreeDecisionSince || raw.worktreeState === "pending_decision") {
    return {
      state: "pending_decision",
      updatedAt,
      baseBranch: toOptionalString(raw.worktreeBaseBranch),
      targetRepo: toOptionalString(raw.worktreePrTargetRepo),
      pushRemote: toOptionalString(raw.worktreePushRemote),
    };
  }
  if (raw.worktreeState === "merge_conflict_resolving") {
    return {
      state: "merge_conflict_resolving",
      updatedAt,
      baseBranch: toOptionalString(raw.worktreeBaseBranch),
      targetRepo: toOptionalString(raw.worktreePrTargetRepo),
      pushRemote: toOptionalString(raw.worktreePushRemote),
    };
  }
  if (toOptionalString(raw.worktreePath) || toOptionalString(raw.worktreeBranch)) {
    return {
      state: "provisioned",
      updatedAt,
      baseBranch: toOptionalString(raw.worktreeBaseBranch),
      targetRepo: toOptionalString(raw.worktreePrTargetRepo),
      pushRemote: toOptionalString(raw.worktreePushRemote),
    };
  }
  return undefined;
}

function normalizeStatus(value: unknown): SessionStatus | undefined {
  if (typeof value !== "string") return undefined;
  if (!VALID_PERSISTED_STATUSES.has(value as SessionStatus)) return undefined;
  return value === "running" ? "killed" : (value as SessionStatus);
}

/**
 * 4.x Codex sessions could persist a backend-owned native Codex worktree
 * (`backendRef.worktreePath`) as the session worktree. OCA no longer manages
 * those directories, so their worktree metadata is dropped on load: plugin
 * cleanup, merge, and discard must never touch a Codex-owned checkout.
 */
function withoutNativeBackendWorktree(raw: Record<string, unknown>): Record<string, unknown> {
  const backendRef = isRecord(raw.backendRef) ? raw.backendRef : undefined;
  const nativePath = toOptionalString(backendRef?.worktreePath);
  const nativeId = toOptionalString(backendRef?.worktreeId);
  if (!nativePath && !nativeId) return raw;
  const worktreePath = toOptionalString(raw.worktreePath);
  if (worktreePath && nativePath && worktreePath !== nativePath) return raw;
  return {
    ...raw,
    worktreePath: undefined,
    worktreeBranch: undefined,
    worktreeState: undefined,
    worktreeLifecycle: undefined,
    pendingWorktreeDecisionSince: undefined,
  };
}

export function normalizePersistedEntry(input: unknown): PersistedSessionInfo | undefined {
  if (!isRecord(input)) return undefined;
  const raw = withoutNativeBackendWorktree(input);

  const harnessSessionId = toNonEmptyString(raw.harnessSessionId);
  if (!harnessSessionId) return undefined;

  const status = normalizeStatus(raw.status);
  if (!status) return undefined;
  const recoveredFromRunning = raw.status === "running";

  const worktreePath = toOptionalString(raw.worktreePath);
  const persistedWorktreeBranch = toOptionalString(raw.worktreeBranch);
  const originChannel = toOptionalString(raw.originChannel);
  const originThreadId = (typeof raw.originThreadId === "string" || typeof raw.originThreadId === "number")
    ? raw.originThreadId
    : undefined;
  const originSessionKey = toOptionalString(raw.originSessionKey);
  const rawRoute = normalizeRoute(raw.route);
  if (!rawRoute) return undefined;
  const route = canonicalizeSessionRoute({
    route: rawRoute,
    originChannel,
    originThreadId,
    originSessionKey,
  });
  if (!route) return undefined;
  if (worktreePath && !persistedWorktreeBranch) return undefined;
  const harness = toOptionalString(raw.harness);
  const backendRef = normalizeBackendRef(raw.backendRef, harness, harnessSessionId);
  const worktreeLifecycle = normalizeWorktreeLifecycle(raw.worktreeLifecycle) ?? synthesizeLegacyWorktreeLifecycle(raw);
  const completionWakeSucceededAt = toOptionalString(raw.completionWakeSucceededAt);
  const completionWakeSkippedAt = toOptionalString(raw.completionWakeSkippedAt);
  const completionWakeSummaryRequired = raw.completionWakeSummaryRequired === true && !completionWakeSkippedAt
    ? true
    : undefined;

  return {
    sessionId: toOptionalString(raw.sessionId),
    harnessSessionId,
    backendRef,
    name: toNonEmptyString(raw.name, harnessSessionId),
    prompt: toNonEmptyString(raw.prompt),
    workdir: toNonEmptyString(raw.workdir, "(unknown)"),
    model: toOptionalString(raw.model),
    reasoningEffort: toOptionalReasoningEffort(raw.reasoningEffort),
    fastMode: raw.fastMode === true ? true : undefined,
    launchSystemPrompt: toOptionalString(raw.launchSystemPrompt),
    createdAt: toOptionalNumber(raw.createdAt),
    completedAt: toOptionalNumber(raw.completedAt),
    status,
    taskOutcome: normalizeTaskOutcomeReport(raw.taskOutcome),
    taskOutcomeFollowThroughAt: toOptionalString(raw.taskOutcomeFollowThroughAt),
    lifecycle: recoveredFromRunning ? "suspended" : toOptionalLifecycle(raw.lifecycle),
    approvalState: toOptionalApprovalState(raw.approvalState),
    worktreeState: toOptionalWorktreeState(raw.worktreeState),
    runtimeState: recoveredFromRunning ? "stopped" : toOptionalRuntimeState(raw.runtimeState),
    runtimeRecovery: recoveredFromRunning
      ? buildRuntimeRecoveryDiagnostics(raw)
      : normalizeRuntimeRecovery(raw.runtimeRecovery),
    taskFlowMirror: toOptionalTaskFlowMirror(raw.taskFlowMirror),
    deliveryState: toOptionalDeliveryState(raw.deliveryState),
    notificationDedupe: normalizeNotificationDedupeRecords(raw.notificationDedupe),
    completionSummaryDedupe: normalizeCompletionSummaryRecords(raw.completionSummaryDedupe),
    completionWakeIssuedAt: toOptionalString(raw.completionWakeIssuedAt),
    completionWakeRunId: toOptionalString(raw.completionWakeRunId),
    completionWakeOutcomeKey: toOptionalString(raw.completionWakeOutcomeKey),
    completionWakeRoutedReply: typeof raw.completionWakeRoutedReply === "boolean" ? raw.completionWakeRoutedReply : undefined,
    completionWakeMessage: toOptionalString(raw.completionWakeMessage),
    completionWakeSubmissionState: raw.completionWakeSubmissionState === "not_submitted" || raw.completionWakeSubmissionState === "unknown"
      ? raw.completionWakeSubmissionState : undefined,
    completionWakePendingReason: raw.completionWakePendingReason === "restored_without_receipt"
      || raw.completionWakePendingReason === "recovery_wait_exhausted"
      || raw.completionWakePendingReason === "binding_adapter_unavailable"
      || raw.completionWakePendingReason === "send_policy_denied"
      ? raw.completionWakePendingReason : undefined,
    completionWakeSummaryFact: normalizeCompletionWakeSummaryFact(raw.completionWakeSummaryFact),
    completionWakeSucceededAt,
    completionWakeFailedAt: toOptionalString(raw.completionWakeFailedAt),
    completionWakeSkippedAt,
    completionWakeSkipReason: toOptionalString(raw.completionWakeSkipReason),
    completionWakeSummaryRequired,
    killReason: toOptionalKillReason(raw.killReason),
    costUsd: typeof raw.costUsd === "number" && Number.isFinite(raw.costUsd) ? raw.costUsd : 0,
    originAgentId: toOptionalString(raw.originAgentId),
    originChannel,
    originThreadId,
    originSessionKey,
    launchProvenance: raw.launchProvenance === "human-approved-plan-offer" ? raw.launchProvenance : undefined,
    route,
    outputPath: toOptionalString(raw.outputPath),
    harness,
    resumedFromSessionName: toOptionalString(raw.resumedFromSessionName),
    goalTaskId: toOptionalString(raw.goalTaskId),
    requestedPermissionMode: toOptionalPermissionMode(raw.requestedPermissionMode),
    currentPermissionMode: toOptionalPermissionMode(raw.currentPermissionMode),
    approvalExecutionState: toOptionalApprovalExecutionState(raw.approvalExecutionState),
    approvalRationale: toOptionalString(raw.approvalRationale),
    planModeApproved: raw.planModeApproved === true,
    pendingPlanApproval: raw.pendingPlanApproval === true,
    planApprovalContext: toOptionalPlanApprovalContext(raw.planApprovalContext),
    planDecisionVersion: toOptionalNumber(raw.planDecisionVersion),
    actionablePlanDecisionVersion: toOptionalNumber(raw.actionablePlanDecisionVersion),
    canonicalPlanPromptVersion: toOptionalNumber(raw.canonicalPlanPromptVersion),
    approvalPromptRequiredVersion: toOptionalNumber(raw.approvalPromptRequiredVersion),
    approvalPromptVersion: toOptionalNumber(raw.approvalPromptVersion),
    approvalPromptStatus: toOptionalApprovalPromptStatus(raw.approvalPromptStatus),
    approvalPromptTransport: toOptionalApprovalPromptTransport(raw.approvalPromptTransport),
    approvalPromptMessageKind: toOptionalApprovalPromptMessageKind(raw.approvalPromptMessageKind),
    approvalPromptLastAttemptAt: toOptionalString(raw.approvalPromptLastAttemptAt),
    approvalPromptDeliveredAt: toOptionalString(raw.approvalPromptDeliveredAt),
    approvalPromptFailedAt: toOptionalString(raw.approvalPromptFailedAt),
    planApproval: toOptionalPlanApprovalMode(raw.planApproval),
    worktreePath,
    worktreeBranch: persistedWorktreeBranch,
    worktreeStrategy: toOptionalWorktreeStrategy(raw.worktreeStrategy),
    repoIntegrationPolicy: toOptionalRepoIntegrationPolicy(raw.repoIntegrationPolicy),
    repoIntegrationPolicySource: toOptionalRepoPolicySource(raw.repoIntegrationPolicySource),
    repoProvider: toOptionalRepoProvider(raw.repoProvider),
    worktreeMerged: typeof raw.worktreeMerged === "boolean" ? raw.worktreeMerged : undefined,
    worktreeMergedAt: toOptionalString(raw.worktreeMergedAt),
    worktreePrUrl: toOptionalString(raw.worktreePrUrl),
    worktreePrNumber: toOptionalNumber(raw.worktreePrNumber),
    worktreePrBaseBranch: toOptionalString(raw.worktreePrBaseBranch),
    worktreePrHeadBranch: toOptionalString(raw.worktreePrHeadBranch),
    worktreePrClosed: raw.worktreePrClosed === true ? true : undefined,
    pendingWorktreeDecisionSince: toOptionalString(raw.pendingWorktreeDecisionSince),
    deferredCompletionCycle: toOptionalNumber(raw.deferredCompletionCycle),
    lastWorktreeReminderAt: toOptionalString(raw.lastWorktreeReminderAt),
    worktreeReminderCount: toOptionalNumber(raw.worktreeReminderCount),
    worktreeDigestKey: typeof raw.worktreeDigestKey === "string" && /^[a-f0-9]{64}$/.test(raw.worktreeDigestKey) ? raw.worktreeDigestKey : undefined,
    worktreeBaseBranch: toOptionalString(raw.worktreeBaseBranch),
    worktreeParentBranch: toOptionalString(raw.worktreeParentBranch),
    worktreePrTargetRepo: toOptionalString(raw.worktreePrTargetRepo),
    autoMergeParentSessionId: toOptionalString(raw.autoMergeParentSessionId),
    autoMergeConflictResolutionAttemptCount: toOptionalNumber(raw.autoMergeConflictResolutionAttemptCount),
    autoMergeResolverSessionId: toOptionalString(raw.autoMergeResolverSessionId),
    worktreePushRemote: toOptionalString(raw.worktreePushRemote),
    worktreeDecisionSnoozedUntil: toOptionalString(raw.worktreeDecisionSnoozedUntil),
    worktreeDisposition: (raw.worktreeDisposition === "active" || raw.worktreeDisposition === "pr-opened" || raw.worktreeDisposition === "merged" || raw.worktreeDisposition === "dismissed" || raw.worktreeDisposition === "no-change-cleaned") ? raw.worktreeDisposition : undefined,
    worktreeRemoteOutcome: (raw.worktreeRemoteOutcome === "pr-opened" || raw.worktreeRemoteOutcome === "pr-updated") ? raw.worktreeRemoteOutcome : undefined,
    worktreeDismissedAt: toOptionalString(raw.worktreeDismissedAt),
    worktreeLifecycle,
    resumable: recoveredFromRunning ? true : raw.resumable === true,
  };
}

export function normalizeRepoPolicyRecord(raw: unknown): RepoPolicyRecord | undefined {
  if (!isRecord(raw)) return undefined;
  const key = toOptionalString(raw.key);
  const repoRoot = toOptionalString(raw.repoRoot);
  const policy = toOptionalRepoIntegrationPolicy(raw.policy);
  const provider = toOptionalRepoProvider(raw.provider) ?? "unsupported";
  const createdAt = toOptionalString(raw.createdAt);
  const updatedAt = toOptionalString(raw.updatedAt);
  const source = raw.source === "seeded" ? "seeded" : "stored";
  if (!key || !repoRoot || !policy || !createdAt || !updatedAt) return undefined;
  if (!Number.isFinite(Date.parse(createdAt)) || !Number.isFinite(Date.parse(updatedAt))) return undefined;
  return {
    key,
    policy,
    repoRoot,
    remoteUrl: toOptionalString(raw.remoteUrl),
    provider,
    createdAt,
    updatedAt,
    source,
  };
}

export function normalizeActionToken(raw: unknown): SessionActionToken | undefined {
  if (!isRecord(raw)) return undefined;
  const kind = toOptionalActionKind(raw.kind);
  const id = toNonEmptyString(raw.id);
  const sessionId = toNonEmptyString(raw.sessionId);
  const createdAt = toOptionalNumber(raw.createdAt);
  if (!id || !sessionId || !kind || createdAt == null) return undefined;

  return {
    id,
    sessionId,
    kind,
    createdAt,
    planDecisionVersion: toOptionalNumber(raw.planDecisionVersion),
    expiresAt: toOptionalNumber(raw.expiresAt),
    worktreeDecisionCycle: toOptionalPositiveInteger(raw.worktreeDecisionCycle),
    consumedAt: toOptionalNumber(raw.consumedAt),
    consumptionId: toOptionalString(raw.consumptionId),
    optionIndex: toOptionalNumber(raw.optionIndex),
    pendingInputRequestId: toOptionalString(raw.pendingInputRequestId),
    pendingInputQuestionId: toOptionalString(raw.pendingInputQuestionId),
    label: toOptionalString(raw.label),
    targetUrl: toOptionalString(raw.targetUrl),
    pluginUpdateVersion: toOptionalString(raw.pluginUpdateVersion),
    route: normalizeRoute(raw.route),
    launchName: toOptionalString(raw.launchName),
    launchPrompt: toOptionalString(raw.launchPrompt),
    launchWorkdir: toOptionalString(raw.launchWorkdir),
    launchModel: toOptionalString(raw.launchModel),
    launchReasoningEffort: toOptionalReasoningEffort(raw.launchReasoningEffort),
    launchFastMode: raw.launchFastMode === true ? true : undefined,
    launchSystemPrompt: toOptionalString(raw.launchSystemPrompt),
    launchAllowedTools: Array.isArray(raw.launchAllowedTools)
      ? raw.launchAllowedTools.filter((item): item is string => typeof item === "string")
      : undefined,
    launchResumeSessionId: toOptionalString(raw.launchResumeSessionId),
    launchResumedFromSessionName: toOptionalString(raw.launchResumedFromSessionName),
    launchResumeWorktreeFrom: toOptionalString(raw.launchResumeWorktreeFrom),
    launchSessionIdOverride: toOptionalString(raw.launchSessionIdOverride),
    launchRewindTurns: toOptionalPositiveInteger(raw.launchRewindTurns),
    launchForkSession: typeof raw.launchForkSession === "boolean" ? raw.launchForkSession : undefined,
    launchForceNewSession: typeof raw.launchForceNewSession === "boolean" ? raw.launchForceNewSession : undefined,
    launchPermissionMode: toOptionalPermissionMode(raw.launchPermissionMode),
    launchPlanApproval: toOptionalPlanApprovalMode(raw.launchPlanApproval),
    launchHarness: toOptionalString(raw.launchHarness),
    launchWorktreeStrategy: toOptionalWorktreeStrategy(raw.launchWorktreeStrategy),
    launchWorktreeBaseBranch: toOptionalString(raw.launchWorktreeBaseBranch),
    launchWorktreePrTargetRepo: toOptionalString(raw.launchWorktreePrTargetRepo),
    launchOriginAgentId: toOptionalString(raw.launchOriginAgentId),
    repoPolicy: toOptionalRepoIntegrationPolicy(raw.repoPolicy),
    repoPolicyWorkdir: toOptionalString(raw.repoPolicyWorkdir),
    prForceNew: raw.prForceNew === true ? true : undefined,
  };
}

export function assertNewSchemaEntry(entry: PersistedSessionInfo): void {
  if (!entry.backendRef?.kind || !entry.backendRef.conversationId) {
    throw new Error(`Persisted session ${entry.harnessSessionId} is missing required backend ref metadata.`);
  }
  if (!entry.route?.provider || !entry.route.target) {
    throw new Error(`Persisted session ${entry.harnessSessionId} is missing required route metadata.`);
  }
  if (entry.worktreePath && !entry.worktreeBranch) {
    throw new Error(`Persisted session ${entry.harnessSessionId} is missing required worktreeBranch metadata.`);
  }
}

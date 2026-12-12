/**
 * Formatting utilities for durations, session listings, stats summaries, and text truncation.
 *
 * Exports helpers to convert milliseconds to human-readable durations, generate
 * short session names from prompts, render rich session listings with status icons,
 * produce aggregate stats summaries, and truncate or tail text within character budgets.
 *
 * @module format
 */
import type {
  ApprovalExecutionState,
  CompletionWakePendingReason,
  PermissionMode,
  ReasoningEffort,
  PersistedWorktreeLifecycle,
  SessionBackendRef,
  SessionMetrics,
  SessionRuntimeRecoveryDiagnostics,
  SessionWorktreeState,
} from "./types";
import { formatCodexRateLimits } from "./harness/codex-rate-limits";
import { formatHarnessModelLabel } from "./session-display";
import { executionCycle, hasVerifiedTaskOutcome, type TaskOutcomeReport } from "./session-task-outcome";

/** Session shape needed by list formatting utilities. */
export interface SessionListRenderable {
  id: string;
  name: string;
  status: string;
  startedAt?: number;
  taskOutcome?: TaskOutcomeReport;
  taskEvidenceCurrent?: boolean;
  duration: number;
  prompt: string;
  workdir: string;
  multiTurn: boolean;
  costUsd: number;
  phase: string;
  lifecycle?: string;
  resumable?: boolean;
  harness?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  backendRef?: SessionBackendRef;
  harnessSessionId?: string;
  resumeSessionId?: string;
  forkSession?: boolean;
  requestedPermissionMode?: PermissionMode;
  currentPermissionMode?: PermissionMode;
  approvalExecutionState?: ApprovalExecutionState;
  worktreePath?: string;
  worktreeBranch?: string;
  worktreeStrategy?: string;
  worktreeState?: SessionWorktreeState;
  worktreeLifecycle?: PersistedWorktreeLifecycle;
  worktreeMerged?: boolean;
  worktreeMergedAt?: string;
  worktreePrUrl?: string;
  recovered?: boolean;
  runtimeRecovery?: SessionRuntimeRecoveryDiagnostics;
}

/** `1 file`, `2 files`: a count with its noun, for every user-facing line that counts things. */
export function formatCount(count: number, singular: string, plural: string = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/** Format a duration in milliseconds as `MmSs` or `Ss`. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms)) return "0s";
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const secs = seconds % 60;
  if (minutes > 0) return `${minutes}m${secs}s`;
  return `${secs}s`;
}

const STOP_WORDS = new Set([
  "a", "an", "the", "is", "are", "was", "were", "be", "been", "being",
  "have", "has", "had", "do", "does", "did", "will", "would", "could",
  "should", "may", "might", "shall", "can", "need", "must",
  "i", "me", "my", "we", "our", "you", "your", "it", "its", "he", "she",
  "to", "of", "in", "for", "on", "with", "at", "by", "from", "as",
  "into", "through", "about", "that", "this", "these", "those",
  "and", "or", "but", "if", "then", "so", "not", "no",
  "please", "just", "also", "very", "all", "some", "any", "each",
  "make", "write", "create", "build", "implement", "add", "update",
]);

export function generateSessionName(prompt: string): string {
  const words = prompt
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOP_WORDS.has(w));
  const keywords = words.slice(0, 3);
  if (keywords.length === 0) return "session";
  return keywords.join("-");
}

const STATUS_ICONS: Record<string, string> = {
  starting: "🟡",
  running: "🟢",
  completed: "ℹ️",
  failed: "❌",
  killed: "⛔",
  awaiting_plan_decision: "📋",
  awaiting_user_input: "❓",
  awaiting_worktree_decision: "🌿",
  suspended: "💤",
  terminal: "🏁",
};

function formatWorktreeResolutionStatus(session: SessionListRenderable): string {
  const lifecycleState = session.worktreeLifecycle?.state ?? session.worktreeState;
  if (session.worktreeMerged || lifecycleState === "merged") {
    return "[merged ✓]";
  }
  if (lifecycleState === "released") {
    return "[released]";
  }
  if (session.worktreePrUrl) {
    return `[PR: ${session.worktreePrUrl}]`;
  }
  if (lifecycleState === "pr_open") {
    return "[PR open]";
  }
  if (lifecycleState === "dismissed") {
    return "[dismissed]";
  }
  if (lifecycleState === "no_change") {
    return "[no change]";
  }
  return "[not merged]";
}

const PHASE_LABELS: Record<string, string> = {
  starting: "starting",
  active: "running",
  running: "running",
  awaiting_plan_decision: "waiting for plan approval",
  awaiting_user_input: "waiting for an answer",
  awaiting_worktree_decision: "waiting for a merge / PR decision",
  suspended: "suspended (a message resumes it)",
  completed: "completed",
  failed: "failed",
  killed: "stopped",
};

/** Plain-language state for a listing row (never an internal state name). */
export function describeSessionPhase(session: Pick<SessionListRenderable, "phase" | "status" | "startedAt" | "taskOutcome" | "taskEvidenceCurrent">): string {
  if (session.status === "completed" && (!session.taskEvidenceCurrent || !hasVerifiedTaskOutcome(session))) {
    const outcome = session.taskOutcome?.executionCycle === executionCycle(session) ? session.taskOutcome : undefined;
    if (outcome?.task === "completed") return "execution ended; last reviewed task completed; verification freshness unverified";
    return `execution ended; task ${outcome?.task ?? "unverified"}${outcome ? `; verification ${outcome.verification}` : ""}`;
  }
  if (session.phase === "terminal") return PHASE_LABELS[session.status] ?? session.status;
  return PHASE_LABELS[session.phase] ?? PHASE_LABELS[session.status] ?? session.status;
}

/** Render a human-readable session row for `agent_sessions`. */
export function formatSessionListing(session: SessionListRenderable, options: { nextStep?: string } = {}): string {
  const icon = session.taskEvidenceCurrent && hasVerifiedTaskOutcome(session) ? "✅"
    : (session.phase === "terminal" ? undefined : STATUS_ICONS[session.phase]) ?? STATUS_ICONS[session.status] ?? "❓";
  const duration = formatDuration(session.duration);
  const promptSummary =
    session.prompt.length > 80 ? session.prompt.slice(0, 80) + "..." : session.prompt;

  const costStr = session.costUsd > 0 ? ` · $${session.costUsd.toFixed(2)}` : "";
  const harnessLabel = session.harness
    ? formatHarnessModelLabel({ harness: session.harness, model: session.model, reasoningEffort: session.reasoningEffort })
    : session.model;
  const lines = [
    `${icon} ${session.name} [${session.id}] — ${describeSessionPhase(session)} · ${duration}${costStr}`,
    `   📁 ${session.workdir}${harnessLabel ? ` · ${harnessLabel}` : ""}`,
    `   📝 "${promptSummary}"`,
  ];

  if (session.worktreePath && session.worktreeBranch) {
    lines.push(`   🌿 ${session.worktreeBranch} ${formatWorktreeResolutionStatus(session)}`);
  }
  if (options.nextStep) {
    lines.push(`   👉 ${options.nextStep}`);
  }
  lines.push(`   Execution cycle: ${executionCycle(session)}`);
  if (session.taskOutcome?.executionCycle === executionCycle(session)) {
    for (const blocker of session.taskOutcome.blockers) lines.push(`   Blocker: ${blocker}`);
    for (const work of session.taskOutcome.remainingWork) lines.push(`   Remaining: ${work}`);
  }
  if (session.approvalExecutionState === "implemented_without_required_approval") {
    lines.push(`   ⚠️ Required plan approval is not recorded for this execution`);
  }
  if (session.recovered && session.runtimeRecovery) {
    const reason = session.runtimeRecovery.reason ? ` (${session.runtimeRecovery.reason})` : "";
    lines.push(`   ♻️ Recovered after a Gateway restart; no live process${reason}`);
  }
  if (session.resumeSessionId) {
    lines.push(`   ↩️ Resumed from ${session.resumeSessionId}${session.forkSession ? " (forked)" : ""}`);
  }

  return lines.join("\n");
}

const PENDING_COMPLETION_WAKE_HINTS: Record<CompletionWakePendingReason, string> = {
  restored_without_receipt: "restored after a Gateway restart without a delivery receipt; check the chat",
  recovery_wait_exhausted: "could not confirm delivery after restart. Check the chat before taking action",
  binding_adapter_unavailable: "channel binding was not ready; retried on the next Gateway start",
  send_policy_denied: "blocked by the session send policy; retried on the next Gateway start",
};

/**
 * Render aggregate in-memory usage metrics for `agent_stats`, plus the latest
 * Codex account rate-limit snapshot observed by any Codex session.
 */
export function formatStats(
  metrics: SessionMetrics,
  runningCount: number,
  backendUsageLines: string[] = formatCodexRateLimits(),
): string {
  const avgDurationMs =
    metrics.sessionsWithDuration > 0
      ? metrics.totalDurationMs / metrics.sessionsWithDuration
      : 0;

  const { completed, failed, killed } = metrics.sessionsByStatus;

  const lines = [
    `📊 OpenClaw Code Agent Stats`,
    ``,
    `📋 Sessions`,
    `   Launched:   ${metrics.totalLaunched}`,
    `   Running:    ${runningCount}`,
    `   Executions ended: ${completed}`,
    `   Failed:     ${failed}`,
    `   Killed:     ${killed}`,
    ``,
    `⏱️  Average duration: ${avgDurationMs > 0 ? formatDuration(avgDurationMs) : "n/a"}`,
    `💵 Estimated API cost: $${metrics.totalCostUsd.toFixed(2)}`,
  ];

  if (metrics.mostExpensive) {
    const me = metrics.mostExpensive;
    lines.push(
      ``,
      `🏆 Notable session`,
      `   ${me.name} [${me.id}]`,
      `   💵 $${me.costUsd.toFixed(2)}`,
      `   📝 "${me.prompt}"`,
    );
  }

  const pendingWakes = Object.entries(metrics.pendingCompletionWakes ?? {})
    .filter((entry): entry is [CompletionWakePendingReason, number] => (entry[1] ?? 0) > 0);
  if (pendingWakes.length > 0) {
    lines.push(``, `⏳ Completion follow-ups pending (not resent)`);
    for (const [reason, count] of pendingWakes) {
      lines.push(`   ${reason}: ${count} (${PENDING_COMPLETION_WAKE_HINTS[reason]})`);
    }
  }

  if (backendUsageLines.length > 0) {
    lines.push(``, `📈 ${backendUsageLines[0]}`, ...backendUsageLines.slice(1).map((line) => ` ${line}`));
  }

  return lines.join("\n");
}

/** Truncate a string with "..." suffix. */
export function truncateText(text: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  if (text.length <= maxLen) return text;
  if (maxLen <= 3) return ".".repeat(maxLen);
  return text.slice(0, maxLen - 3) + "...";
}

/**
 * Take the last N complete lines from text that fit within a character budget.
 * Never cuts mid-line.
 */
export function lastCompleteLines(text: string, maxChars: number): string {
  const lines = text.split("\n");
  const result: string[] = [];
  let len = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const lineLen = lines[i].length + (result.length > 0 ? 1 : 0);
    if (len + lineLen > maxChars && result.length > 0) break;
    result.unshift(lines[i]);
    len += lineLen;
  }
  return result.join("\n");
}

/**
 * Take the first N complete lines from text that fit within a character budget.
 * Never cuts mid-line.
 */
export function firstCompleteLines(text: string, maxChars: number): string {
  const lines = text.split("\n");
  const result: string[] = [];
  let len = 0;
  for (let i = 0; i < lines.length; i++) {
    const lineLen = lines[i].length + (result.length > 0 ? 1 : 0);
    if (len + lineLen > maxChars && result.length > 0) break;
    result.push(lines[i]);
    len += lineLen;
  }
  return result.join("\n");
}

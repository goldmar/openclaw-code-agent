import { unknownSessionError, type sessionToolError } from "../tools/session-tool-error";
import { FollowUpDeliveryUnconfirmedError } from "../harness/follow-up-delivery-error";
import type { SessionManager } from "../session-manager";
import { pluginConfig } from "../config";
import { truncateText } from "../format";
import { formatSessionStatsSuffix, sessionStats } from "../session-notification-stats";
import type { Session } from "../session";
import { getBackendConversationId, getPrimarySessionLookupRef } from "../session-backend-ref";
import {
  assessResumeCandidate,
  getStableSessionId,
  isCompletedByDefault,
  type ResumeUnavailableReason,
  type ResumableSessionLike,
} from "../session-resume";
import type { SessionControlPatch } from "../session-state";
import { resolvePendingInputAnswer } from "../pending-input-normalization";
import type { PersistedSessionInfo, PlanApprovalMode, SessionConfig } from "../types";
import { hasScheduledSessionOrigin } from "../session-route";

interface RespondParams {
  session: string;
  message: string;
  interrupt?: boolean;
  userInitiated?: boolean;
  approve?: boolean;
  approvalRationale?: string;
  /**
   * Internal: how a user approval arrived. Set only by the Approve button
   * callback ("button") and by the user's typed "approve" reply ("text"); the
   * agent_respond tool never sets it. Required for `planApproval: "ask"`.
   */
  userApproval?: "button" | "text";
  /**
   * Internal: the orchestrator forwarded this message in its current turn (the
   * agent_respond tool). A bare "revise" then gets its next step in the tool
   * result instead of a next-turn note that would arrive after the revision.
   */
  fromOrchestratorTurn?: boolean;
  /** Internal: the goal controller's own reply; it never detaches a goal session. */
  fromGoalController?: boolean;
  /**
   * Internal (`/agent_respond` typed in the session's own chat): the caller
   * shows `userText` as its one reply, so the user notice of a resume, plan
   * approval or plan rejection is returned there instead of being sent.
   */
  replyIsNotice?: boolean;
}

interface RespondResult {
  text: string;
  details?: ReturnType<typeof sessionToolError>["details"] | {
    status: "error"; code: "response_delivery_unconfirmed"; targetSelected: true; recovery: string;
  };
  isError?: boolean;
  /** The resume posted its own user notice, so a button press needs no extra reply. */
  userNoticeSent?: boolean;
  /**
   * The same outcome for the user (a chat command or button reply): marker and
   * `[name]` first, no session ids, no tool syntax. `text` stays the
   * orchestrator's tool result.
   */
  userText?: string;
}

type PlanReplyDecision = "approve" | "revise" | "reject";

const DEFAULT_MAX_AUTO_RESPONDS = 10;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

type ResumableSession = ResumableSessionLike;

/**
 * Send a user notice, or (`asReply`) leave it to the caller, whose reply it
 * becomes. Either way the notice is the result's `userText`.
 */
function userNotice(
  sm: SessionManager,
  session: Session,
  text: string,
  label: string,
  idempotencyKey: string | undefined,
  asReply: boolean | undefined,
): Pick<RespondResult, "userText" | "userNoticeSent"> {
  if (!asReply) sm.notifySession(session, text, label, idempotencyKey);
  return { userText: text, userNoticeSent: !asReply };
}

type PlanApprovalTarget = Pick<
  ResumableSession,
  | "approvalState"
  | "pendingPlanApproval"
  | "currentPermissionMode"
  | "requestedPermissionMode"
  | "name"
  | "planDecisionVersion"
  | "actionablePlanDecisionVersion"
>;

function getSessionRef(session: ResumableSession): string {
  return getPrimarySessionLookupRef(session) ?? session.harnessSessionId ?? "unknown-session";
}

function getResumeWorktreeRef(session: ResumableSession): string | undefined {
  if (!session.worktreeStrategy || session.worktreeStrategy === "off") return undefined;
  return getStableSessionId(session) ?? getPrimarySessionLookupRef(session) ?? getBackendConversationId(session);
}

/**
 * The repository a resumed session launches from. A live worktree session's
 * `workdir` is its worktree; the launch (repo policy, worktree reuse) must see
 * the original checkout. Persisted rows already store the original workdir.
 */
function resumeWorkdir(session: ResumableSession): string {
  const original = "originalWorkdir" in session ? session.originalWorkdir : undefined;
  return original?.trim() ? original : session.workdir;
}

function canAutoResumeStoppedPlanDecision(session: ResumableSession): boolean {
  return session.status !== "running"
    && !!session.pendingPlanApproval
    && !!getBackendConversationId(session);
}

function normalizePlanReplyDecision(message: string): PlanReplyDecision | undefined {
  const normalized = message.trim().toLowerCase().replace(/[.!?]+$/g, "").trim();
  if (normalized === "approve" || normalized === "approved") return "approve";
  if (normalized === "revise" || normalized === "request changes" || normalized === "changes requested") return "revise";
  if (normalized === "reject" || normalized === "rejected") return "reject";
  return undefined;
}

function formatResumeUnavailable(
  session: ResumableSession,
  reason: ResumeUnavailableReason,
  details?: string,
): RespondResult {
  const guidance = reason === "backend_protocol_retired"
    ? "This OpenCode 1.x protocol is retired. Launch a fresh OpenCode 2.0 session; historical output remains available."
    : reason === "completed"
    ? `This session is closed by default. Launch a fresh session, or fork from prior context with agent_launch(resume_session_id='${getSessionRef(session)}', fork_session=true, prompt='<new task>').`
    : reason === "missing_backend_state"
      ? `No resumable backend state is available. Launch a fresh session, or fork from prior context with agent_launch(resume_session_id='${getSessionRef(session)}', fork_session=true, prompt='<new task>').`
      : `Use agent_respond(ocaSessionId='${getSessionRef(session)}', message='<next instruction>') to continue the running session.`;
  const detailLine = details ? ` ${details}` : "";
  return {
    text: `Resume unavailable for session ${session.name} [${getSessionRef(session)}] (${reason}).${detailLine} ${guidance}`,
    isError: true,
    userText: `❌ [${session.name}] ${details
      ? details.replace(/^Backend resume failed: /u, "Resume failed: ")
      : session.status === "starting" ? "Still starting; try again in a moment." : `Cannot resume: ${reason === "completed"
        ? "the session is closed"
        : reason === "already_running" ? "the session is already running" : reason === "backend_protocol_retired" ? "the OpenCode 1.x protocol is retired" : "nothing is left to resume from"}.${
        reason === "already_running" ? "" : " Start a new one."}`}`,
  };
}

async function spawnFreshRelaunch(
  sm: SessionManager,
  session: ResumableSession,
  _message: string,
  goalOwnership?: SessionConfig["goalOwnership"],
  replyIsNotice?: boolean,
): Promise<RespondResult> {
  try {
    const freshConfig: SessionConfig = {
      prompt: session.prompt,
      sessionIdOverride: getStableSessionId(session),
      workdir: resumeWorkdir(session),
      name: session.name,
      model: session.model,
      reasoningEffort: session.reasoningEffort,
      fastMode: session.fastMode,
      // The launch system prompt (the worktree preamble is re-added at bootstrap).
      systemPrompt: session.launchSystemPrompt,
      worktreeStrategy: session.worktreeStrategy,
      multiTurn: true,
      originChannel: session.originChannel,
      originThreadId: session.originThreadId,
      originAgentId: session.originAgentId,
      originSessionKey: session.originSessionKey,
      launchProvenance: session.launchProvenance,
      route: session.route,
      permissionMode: session.currentPermissionMode,
      requestedPermissionMode: session.requestedPermissionMode ?? session.currentPermissionMode,
      planApproval: session.planApproval,
      harness: "harnessName" in session ? session.harnessName : session.harness,
      goalTaskId: session.goalTaskId,
      goalOwnership,
    };
    const relaunched = await sm.launchAndAwaitRunning(freshConfig, { notifyLaunch: false });
    return {
      text: `Session ${session.name} was relaunched fresh — it was killed during startup before the harness initialized. New session: ${relaunched.name} [${relaunched.id}].`,
      ...userNotice(
        sm,
        relaunched,
        `▶️ [${relaunched.name}] Relaunched fresh`,
        "notification",
        `agent-respond-relaunched:${relaunched.id}:${relaunched.startedAt}`,
        replyIsNotice,
      ),
    };
  } catch (err: unknown) {
    return {
      text: `Error relaunching session ${session.name} [${getSessionRef(session)}]: ${errorMessage(err)}`,
      isError: true,
      userText: `❌ [${session.name}] Relaunch failed: ${errorMessage(err)}`,
    };
  }
}

/**
 * Resume-only approval framing. A live session receives approvals natively
 * (Claude: the held ExitPlanMode request is allowed), but a session that was
 * suspended while its plan waited for review restarts without that request, so
 * the approval has to travel as the first user message of the resumed run.
 */
const RESUMED_PLAN_APPROVAL_PREFIX =
  "The user approved your plan while this session was suspended. Implement the approved plan now; do not ask for further confirmation.\n\n";

/**
 * "👍 [name] Plan approved" with the orchestrator's rationale on the next line
 * (N36): the user sees why without a separate message. The status metadata
 * stays on the first line.
 */
export function formatPlanApprovedLine(sessionName: string, rationale?: string, resumed = false): string {
  const base = `👍 [${sessionName}] Plan approved${resumed ? " (session resumed)" : ""}`;
  return rationale ? `${base}\nWhy: ${rationale}` : base;
}

function normalizeApprovalRationale(rationale?: string): string | undefined {
  const normalized = rationale?.replace(/\s+/g, " ").trim();
  if (!normalized) return undefined;
  return truncateText(normalized, 240);
}

function approvalBlockedReason(session: PlanApprovalTarget): string | undefined {
  if (session.approvalState === "changes_requested" && !hasLatestActionablePlan(session)) {
    return `Plan changes were already requested for session ${session.name}. Wait for the revised plan before approving.`;
  }
  if (session.approvalState === "rejected") {
    return `Plan for session ${session.name} was already rejected.`;
  }
  return undefined;
}

/**
 * With `planApproval: "ask"` only the user approves a plan: the plan-decision
 * button (sent as a user-initiated approval) or the user's own words forwarded
 * with `userInitiated: true`. An orchestrator-only `approve=true` is refused.
 */
function userOnlyApprovalReason(
  session: Pick<PlanApprovalTarget, "name" | "pendingPlanApproval"> & { planApproval?: PlanApprovalMode },
  params: Pick<RespondParams, "userInitiated" | "userApproval">,
): string | undefined {
  // An approve flag alone (even with userInitiated) is the caller's claim; in
  // "ask" mode only the button or the user's own "approve" reply counts.
  if (params.userApproval || !session.pendingPlanApproval) return undefined;
  if ((session.planApproval ?? pluginConfig.planApproval) !== "ask") return undefined;
  return [
    `Plan approval for session ${session.name} is reserved for the user (planApproval is "ask"); approve=true from the orchestrator is refused.`,
    `Wait for the user's Approve button, or forward the user's own reply as text with agent_respond(ocaSessionId='${session.name}', message='<their words, e.g. approve>', userInitiated=true) and without approve=true.`,
  ].join(" ");
}

function hasLatestActionablePlan(session: Pick<PlanApprovalTarget, "approvalState" | "pendingPlanApproval" | "planDecisionVersion" | "actionablePlanDecisionVersion">): boolean {
  if (!session.pendingPlanApproval) return false;
  const version = session.approvalState === "changes_requested"
    ? session.actionablePlanDecisionVersion
    : (session.actionablePlanDecisionVersion ?? session.planDecisionVersion);
  return version > 0;
}

function canAutoResumePlanApproval(session: PlanApprovalTarget): boolean {
  if (approvalBlockedReason(session)) return false;
  return hasLatestActionablePlan(session) || session.currentPermissionMode === "plan";
}

function persistPlanApprovalState(sm: SessionManager, session: Session): void {
  const updatePersistedSession = (sm as SessionManager & {
    updatePersistedSession?: SessionManager["updatePersistedSession"];
  }).updatePersistedSession;
  if (typeof updatePersistedSession !== "function") return;

  const control = session.controlStateSnapshot();
  updatePersistedSession.call(sm, session.id, {
    lifecycle: control.lifecycle,
    approvalState: control.approvalState,
    approvalExecutionState: control.approvalExecutionState,
    runtimeState: control.runtimeState,
    requestedPermissionMode: control.requestedPermissionMode,
    currentPermissionMode: control.currentPermissionMode,
    pendingPlanApproval: control.pendingPlanApproval,
    planApprovalContext: control.planApprovalContext,
    planDecisionVersion: control.planDecisionVersion,
    actionablePlanDecisionVersion: control.actionablePlanDecisionVersion,
    planModeApproved: control.planModeApproved,
    approvalRationale: session.approvalRationale,
  });
}

function nextPlanDecisionVersion(session: Partial<PlanApprovalTarget>): number {
  return (session.planDecisionVersion ?? 0) + 1;
}

function buildPlanDecisionClosedPatch(
  session: Partial<PlanApprovalTarget>,
  approvalState: "changes_requested" | "rejected",
): Partial<PersistedSessionInfo> {
  const patch: Partial<PersistedSessionInfo> = {
    approvalState,
    lifecycle: approvalState === "rejected" ? "terminal" : "awaiting_user_input",
    pendingPlanApproval: false,
    planDecisionVersion: nextPlanDecisionVersion(session),
    actionablePlanDecisionVersion: undefined,
    canonicalPlanPromptVersion: undefined,
    approvalPromptRequiredVersion: undefined,
    approvalPromptVersion: undefined,
    approvalPromptStatus: "not_sent",
    approvalPromptTransport: "none",
    approvalPromptMessageKind: "none",
    approvalPromptLastAttemptAt: undefined,
    approvalPromptDeliveredAt: undefined,
    approvalPromptFailedAt: undefined,
  };
  if (approvalState === "rejected") {
    patch.planApprovalContext = undefined;
    patch.runtimeState = "stopped";
  }
  // A change request keeps the plan context: the revised plan the agent submits
  // next is the version this request opened, not one more (N35: v1 -> v2).
  return patch;
}

function applyPlanDecisionPatchToSession(session: Session, patch: Partial<PersistedSessionInfo>): void {
  const maybePatchable = session as Session & {
    applyControlPatch?: (patch: SessionControlPatch) => void;
  };
  if (typeof maybePatchable.applyControlPatch === "function") {
    maybePatchable.applyControlPatch(patch as SessionControlPatch);
  }

  Object.assign(session, patch);
}

export function rejectPlanDecision(
  sm: SessionManager,
  sessionId: string,
  options: { repliedToUser?: boolean } = {},
): RespondResult {
  const active = sm.resolve(sessionId);
  const persisted = active ? undefined : sm.getPersistedSession(sessionId);
  const target = active ?? persisted;
  const name = target?.name ?? sessionId;

  sm.clearPlanDecisionTokens?.(sessionId);

  if (!target) {
    return { text: `[${name}] Plan rejected.`, isError: false, userText: `⛔ [${name}] Plan rejected.` };
  }

  const patch = buildPlanDecisionClosedPatch(target, "rejected");
  if (active) {
    applyPlanDecisionPatchToSession(active, patch);
    sm.updatePersistedSession?.(sessionId, patch);
    // The Reject button answers `⛔ [name] Plan rejected. Session stopped.`:
    // the generic `⛔ [name] Stopped by user` would say the same again.
    if (options.repliedToUser) active.stopNoticeReplaced = true;
    sm.kill(active.id, "user");
    // The button's reply is this stop's terminal line, so it carries the footer on line 1.
    const text = `[${active.name}] Plan rejected. Session stopped.${options.repliedToUser ? formatSessionStatsSuffix(sessionStats(active)) : ""}`;
    return { text, userText: `⛔ ${text}` };
  }

  sm.updatePersistedSession?.(sessionId, patch);
  return { text: `[${name}] Plan rejected. Session remains stopped.`, userText: `⛔ [${name}] Plan rejected. Session remains stopped.` };
}

function planAuthorizationSignature(target: ResumableSession | undefined): string {
  return JSON.stringify(target && [getStableSessionId(target), getBackendConversationId(target), target.backendRef?.kind,
    "harnessName" in target ? target.harnessName : target.harness, target.workdir,
    "startedAt" in target ? target.startedAt : target.createdAt,
    target.planDecisionVersion, target.actionablePlanDecisionVersion, target.pendingPlanApproval, target.approvalState,
    "harnessName" in target ? target.controlStateSnapshot().planModeApproved : target.planModeApproved,
    target.planApprovalContext, target.currentPermissionMode, target.approvalRationale]);
}
function goalOwnerUnchanged(target: ResumableSession | undefined, original: string | undefined, active?: Session): boolean {
  return target?.goalTaskId === original || (target === active && active?.goalDetached === true && !target.goalTaskId);
}

export async function requestPlanDecisionChanges(
  sm: SessionManager,
  sessionId: string,
  options: { fromOrchestratorTurn?: boolean } = {},
): Promise<RespondResult> {
  const active = sm.resolve(sessionId);
  const persisted = active ? undefined : sm.getPersistedSession(sessionId);
  const target = active ?? persisted;
  const name = target?.name ?? sessionId;
  const decisionSignature = planAuthorizationSignature(target);
  const originalGoalOwner = target?.goalTaskId;
  try { if (target?.goalTaskId) { let continuation; do { continuation = await sm.continueGoalSession(target, active); } while (!continuation.authorization.isCurrent()); } } catch (err) {
    return { text: `Error: ${errorMessage(err)}`, isError: true, userText: `❌ [${name}] ${errorMessage(err)}` };
  }

  const current = sm.resolve(sessionId) ?? sm.getPersistedSession(sessionId);
  if ((active && current !== active) || planAuthorizationSignature(current) !== decisionSignature || !goalOwnerUnchanged(current, originalGoalOwner, active)) {
    return { text: "Error: The plan decision changed during authorization. Review the current plan before retrying.", isError: true };
  }
  sm.clearPlanDecisionTokens?.(sessionId);

  const reviewedVersion = target ? (target.actionablePlanDecisionVersion ?? target.planDecisionVersion) : undefined;
  if (target) {
    const patch = buildPlanDecisionClosedPatch(target, "changes_requested");
    if (active) {
      applyPlanDecisionPatchToSession(active, patch);
    }
    sm.updatePersistedSession?.(sessionId, patch);
  }

  // The user's next chat message is the requested change. Tell the orchestrator,
  // for its next turn in that chat, where to forward it (N35). Covers the Revise
  // button, "/agent_respond <session> revise", and a forwarded "revise".
  const ref = active?.id ?? persisted?.sessionId ?? sessionId;
  if (options.fromOrchestratorTurn) {
    return {
      text: `[${name}] Plan v${reviewedVersion ?? "?"} is set for revision. Forward the user's requested change with agent_respond(ocaSessionId='${ref}', message='<their words>', userInitiated=true); if they have not said it yet, ask them.`,
    };
  }
  sm.queueOrchestratorContext?.(
    ref,
    "plan-revise-requested",
    `[${name}] The user asked to revise plan v${reviewedVersion ?? "?"}. Their next message is the requested change: forward it with agent_respond(ocaSessionId='${ref}', message='<their words>', userInitiated=true).`,
    `plan-revise-requested:${ref}:v${reviewedVersion ?? "?"}`,
  );

  const text = `[${name}] Reply with the changes you want; they go to the agent.`;
  return { text, userText: `✏️ ${text}` };
}

async function tryAutoResume(
  sm: SessionManager,
  session: ResumableSession,
  message: string,
  options: { approve?: boolean; approvalRationale?: string; goalOwnership?: SessionConfig["goalOwnership"]; replyIsNotice?: boolean } = {},
): Promise<RespondResult | undefined> {
  const assessment = assessResumeCandidate(session);
  const resumable = assessment.kind === "resume" || canAutoResumeStoppedPlanDecision(session);
  if (!resumable) return undefined;

  // When approve=true is sent to a suspended plan-mode session (e.g. idle-killed
  // while its plan waited for review), forward the approval into the resumed
  // session by starting it in bypassPermissions with a plain approval message.
  // Without this, the resume would inherit permissionMode="plan", the first
  // turn-end would re-set pendingPlanApproval=true, and the user would be asked
  // to approve a second time.
  const isPlanApproval = !!(options.approve && canAutoResumePlanApproval(session));
  const approvalRationale = isPlanApproval ? normalizeApprovalRationale(options.approvalRationale) : undefined;

  try {
    if (assessment.kind !== "resume") {
      return assessment.kind === "relaunch"
        ? spawnFreshRelaunch(sm, session, message, options.goalOwnership, options.replyIsNotice)
        : formatResumeUnavailable(session, assessment.reason);
    }

    // Preserve all relevant runtime/session-routing knobs so auto-resume is a
    // continuation of the exact same lifecycle, not a best-effort relaunch.
    const resumeConfig: SessionConfig = {
      // Tell the agent its plan is approved so it implements without
      // re-presenting the plan.
      prompt: isPlanApproval ? RESUMED_PLAN_APPROVAL_PREFIX + message : message,
      sessionIdOverride: assessment.stableSessionId,
      workdir: resumeWorkdir(session),
      name: session.name,
      model: session.model,
      reasoningEffort: session.reasoningEffort,
      fastMode: session.fastMode,
      // The launch system prompt (the worktree preamble is re-added at bootstrap).
      systemPrompt: session.launchSystemPrompt,
      resumeSessionId: assessment.resumeSessionId,
      resumeWorktreeFrom: getResumeWorktreeRef(session),
      worktreeStrategy: session.worktreeStrategy,
      worktreeBaseBranch: session.worktreeBaseBranch,
      worktreePrTargetRepo: session.worktreePrTargetRepo,
      multiTurn: true,
      originChannel: session.originChannel,
      originThreadId: session.originThreadId,
      originAgentId: session.originAgentId,
      originSessionKey: session.originSessionKey,
      launchProvenance: session.launchProvenance,
      route: session.route,
      // For a plan approval, start the resumed session in bypassPermissions so
      // the harness launches without plan-mode constraints and the turn-end
      // fallback (currentPermissionMode === "plan") cannot re-fire.
      permissionMode: isPlanApproval ? "bypassPermissions" : session.currentPermissionMode,
      requestedPermissionMode: session.requestedPermissionMode ?? session.currentPermissionMode,
      planApproval: session.planApproval,
      pendingPlanApproval: isPlanApproval ? false : session.pendingPlanApproval,
      planApprovalContext: session.planApprovalContext,
      planDecisionVersion: isPlanApproval
        ? (session.actionablePlanDecisionVersion ?? session.planDecisionVersion) + 1
        : session.planDecisionVersion,
      actionablePlanDecisionVersion: isPlanApproval ? undefined : session.actionablePlanDecisionVersion,
      canonicalPlanPromptVersion: session.canonicalPlanPromptVersion,
      approvalPromptRequiredVersion: session.approvalPromptRequiredVersion,
      approvalPromptVersion: session.approvalPromptVersion,
      approvalPromptStatus: session.approvalPromptStatus,
      approvalPromptTransport: session.approvalPromptTransport,
      approvalPromptMessageKind: session.approvalPromptMessageKind,
      approvalPromptLastAttemptAt: session.approvalPromptLastAttemptAt,
      approvalPromptDeliveredAt: session.approvalPromptDeliveredAt,
      approvalPromptFailedAt: session.approvalPromptFailedAt,
      ...(isPlanApproval
        ? {
            approvalState: "approved" as const,
            approvalExecutionState: "awaiting_plan_output" as const,
            approvalRationale,
            planModeApproved: true,
          }
        : {}),
      harness: "harnessName" in session ? session.harnessName : session.harness,
      // A resumed goal session stays part of its active goal loop.
      goalTaskId: session.goalTaskId,
      goalOwnership: options.goalOwnership,
    };
    const resumed = await sm.launchAndAwaitRunning(resumeConfig, { notifyLaunch: false });
    sm.inheritStatusCard?.(getPrimarySessionLookupRef(session) ?? session.name, resumed.id);
    if (isPlanApproval) {
      return {
        text: `Plan approved for session ${resumed.name} [${resumed.id}]. Session resumed in bypassPermissions mode. Use agent_output to see the response.`,
        ...userNotice(
          sm,
          resumed,
          formatPlanApprovedLine(resumed.name, approvalRationale, true),
          "plan-approved",
          `agent-respond-plan-approved-resumed:${resumed.id}:${resumed.startedAt}:${assessment.resumeSessionId}:v${session.planDecisionVersion ?? "unknown"}`,
          options.replyIsNotice,
        ),
      };
    }
    // A scheduled resume leaves its result with the caller and the active session.
    const postResumeNotice = !options.replyIsNotice && !hasScheduledSessionOrigin(session.originSessionKey);
    const resumedNotice = await sm.notifyResumedLaunch(resumed, postResumeNotice);
    return {
      text: `Resume started for session ${resumed.name} [${resumed.id}]. Use agent_output to see the response.`,
      userNoticeSent: Boolean(resumed.resumeSessionId) && postResumeNotice,
      userText: resumedNotice ?? `▶️ [${resumed.name}] Resumed.`,
    };
  } catch (err: unknown) {
    return formatResumeUnavailable(session, "missing_backend_state", `Backend resume failed: ${errorMessage(err)}`);
  }
}


/**
 * Why a reply cannot answer the session's pending input, if it cannot. Replies
 * are checked before submission so an empty reply or an option number outside
 * the list re-prompts the user instead of reaching the agent as a wrong answer.
 */
function pendingInputReplyError(session: Session, message: string): string | undefined {
  const state = session.pendingInputState;
  if (!state) return undefined;
  const question = state.kind === "question"
    ? state.questions?.[state.activeQuestionIndex ?? 0]
    : undefined;
  let problem: string | undefined;
  if (!message.trim()) {
    problem = "The answer is empty.";
  } else if (question) {
    const resolved = resolvePendingInputAnswer(question, message);
    if ("error" in resolved) problem = resolved.error;
  }
  if (!problem) return undefined;
  const prompt = state.promptText?.trim() || question?.question;
  return [
    `Answer not submitted to session ${session.name} [${session.id}]: ${problem}`,
    ...(prompt ? ["", `The ${state.kind === "approval" ? "request" : "question"} is still waiting:`, prompt] : []),
  ].join("\n");
}

/**
 * Shared respond logic used by both tool and command.
 * Handles: auto-resume, permission mode switch, auto-respond cap, interrupt.
 */
export async function executeRespond(
  sm: SessionManager,
  params: RespondParams,
): Promise<RespondResult> {
  const session = sm.resolve(params.session);
  const persisted = session ? undefined : sm.getPersistedSession(params.session);

  if (!session && !persisted) {
    const failure = unknownSessionError(params.session);
    return { text: failure.content[0].text, isError: true, details: failure.details, userText: `❌ Session "${params.session}" not found.` };
  }

  const target = session ?? persisted!;
  const fail = (reason: string): string => `❌ [${target.name}] ${reason}`;
  const notRunning = (status: string): RespondResult => ({
    text: `Error: Session ${target.name} [${session?.id ?? getSessionRef(persisted!)}] is not running (status: ${status}). Cannot send a message to a non-running session.`,
    isError: true,
    userText: fail("Not running; start a new session."),
  });
  const resumeAssessment = target.status === "running" ? { kind: "direct" as const } : assessResumeCandidate(target);

  // A session suspended (idle timeout) while its plan waited is still waiting
  // for that decision: "Approve" typed to it must approve, not resume it with
  // "Approve" as a new prompt that makes it plan again.
  const replyDecision =
    !params.approve
    && (target.lifecycle === "awaiting_plan_decision" || target.lifecycle === "suspended")
    && target.pendingPlanApproval
      ? normalizePlanReplyDecision(params.message)
      : undefined;
  // "Reject" always closes the plan decision, whoever sends it; forwarding it
  // as revision feedback would keep a rejected plan alive. Text approve/revise
  // shortcuts stay user-only (the orchestrator approves with approve=true).
  const textPlanDecision = replyDecision === "reject" || params.userInitiated ? replyDecision : undefined;
  // Reject remains available even when policy denies additional goal work.
  let decisionSignature = planAuthorizationSignature(target);
  const originalGoalOwner = target?.goalTaskId;
  let goalOwnership: SessionConfig["goalOwnership"];
  const originalPendingInput = session?.pendingInputState;
  const pendingInputSignature = JSON.stringify(originalPendingInput);
  const pendingInputIsCurrent = (): boolean => session?.pendingInputState === originalPendingInput
    && JSON.stringify(session?.pendingInputState) === pendingInputSignature;
  const stalePendingInput = (): RespondResult => ({
    text: "Error: The pending input request changed during authorization. Review the current question before replying.", isError: true,
  });
  const assertActionIsCurrent = (): void => {
    const current = sm.resolve(params.session) ?? sm.getPersistedSession(params.session);
    if ((session && current !== session) || planAuthorizationSignature(current) !== decisionSignature
      || !goalOwnerUnchanged(current, originalGoalOwner, session)) throw new Error("The plan or session changed during authorization. Review the current plan before retrying.");
    if (!params.approve && !params.interrupt && !pendingInputIsCurrent()) throw new Error(stalePendingInput().text.replace(/^Error: /, ""));
  };
  if (textPlanDecision !== "reject") {
    try {
      if (target.goalTaskId) { let continuation; do { continuation = await sm.continueGoalSession(target, session, { fromGoalController: params.fromGoalController }); } while (!continuation.authorization.isCurrent()); goalOwnership = continuation.goalOwnership; }
    } catch (err) {
      return { text: `Error: ${errorMessage(err)}`, isError: true, userText: fail(errorMessage(err)) };
    }
  }
  const currentTarget = sm.resolve(params.session) ?? sm.getPersistedSession(params.session);
  if (textPlanDecision !== "reject" && ((session && currentTarget !== session)
    || planAuthorizationSignature(currentTarget) !== decisionSignature || !goalOwnerUnchanged(currentTarget, originalGoalOwner, session))) {
    return { text: "Error: The plan decision changed during authorization. Review the current plan before retrying.", isError: true };
  }
  if (!params.approve && !params.interrupt && !pendingInputIsCurrent()) return stalePendingInput();
  if (textPlanDecision === "approve") {
    return executeRespond(sm, {
      ...params,
      message: "Approved. Go ahead.",
      approve: true,
      userApproval: "text",
    });
  }
  if (textPlanDecision === "revise") {
    return requestPlanDecisionChanges(sm, session?.id ?? persisted?.sessionId ?? params.session, {
      fromOrchestratorTurn: params.fromOrchestratorTurn,
    });
  }
  if (textPlanDecision === "reject") {
    return rejectPlanDecision(sm, session?.id ?? persisted?.sessionId ?? params.session, { repliedToUser: params.replyIsNotice });
  }

  if (params.approve) {
    const blockedReason = approvalBlockedReason(target) ?? userOnlyApprovalReason(target, params);
    if (blockedReason) {
      return { text: blockedReason, isError: true, userText: fail(blockedReason.replace(` for session ${target.name}`, "").split(" Wait for the user's")[0]!) };
    }
  }

  if (resumeAssessment.kind === "resume" || canAutoResumeStoppedPlanDecision(target)) {
    const autoResumeResult = await tryAutoResume(sm, target, params.message, {
      approve: params.approve,
      approvalRationale: params.approvalRationale,
      goalOwnership,
      replyIsNotice: params.replyIsNotice,
    });
    if (autoResumeResult) {
      return autoResumeResult;
    }
  } else {
    if (resumeAssessment.kind === "relaunch") {
      return spawnFreshRelaunch(sm, target, params.message, goalOwnership, params.replyIsNotice);
    }
    if (resumeAssessment.kind === "unavailable") {
      return formatResumeUnavailable(target, resumeAssessment.reason);
    }
  }

  if (!session) {
    return isCompletedByDefault(persisted!)
      ? formatResumeUnavailable(persisted!, "completed")
      : notRunning(persisted!.status);
  }

  if (session.status !== "running") {
    return isCompletedByDefault(session)
      ? formatResumeUnavailable(session, "completed")
      : notRunning(session.status);
  }

  // Auto-respond safety cap
  const maxAutoResponds = pluginConfig.maxAutoResponds ?? DEFAULT_MAX_AUTO_RESPONDS;
  if (params.userInitiated) {
    session.resetAutoRespond();
  } else if (session.autoRespondCount >= maxAutoResponds) {
    return {
      text: `⚠️ Auto-respond limit reached (${session.autoRespondCount}/${maxAutoResponds}). Ask the user to provide the answer for session ${session.name}. Then call agent_respond with their answer and set userInitiated: true to reset the counter.`,
    };
  }

  // A switch queued here applies with the next message sent to the session.
  // When this action fails before its message consumes the switch, withdraw
  // it, or a later plain message (such as revision feedback) would approve.
  let queuedModeSwitch = false;
  try {
    if (params.approve) {
      const blockedReason = approvalBlockedReason(session);
      if (blockedReason) {
        return { text: blockedReason, isError: true, userText: fail(blockedReason.replace(` for session ${session.name}`, "")) };
      }
    }

    // An interrupt is an instruction, not an answer: it is never held back.
    const replyError = params.approve || params.interrupt ? undefined : pendingInputReplyError(session, params.message);
    if (replyError) {
      return { text: replyError, isError: true, userText: fail(replyError.replace(/^.*?: /u, "Answer not sent: ")) };
    }
    assertActionIsCurrent();

    const pendingQuestionIndex = session.pendingInputState?.activeQuestionIndex;
    const pendingQuestionCount = session.pendingInputState?.questions?.length;
    const submittedPendingText =
      !params.approve
      && session.pendingInputState?.allowsFreeText
      && (await session.submitPendingInputText?.(params.message)) === true;

    // A declined submission may mean its native request was replaced during
    // admission. Never send that old answer as a new prompt to the replacement.
    if (!submittedPendingText && !params.approve && !params.interrupt && !pendingInputIsCurrent()) return stalePendingInput();

    if (submittedPendingText) {
      // No "↪️" echo of the user's own words (N46).
      if (!params.userInitiated) {
        session.incrementAutoRespond();
      }
      const msgSummary = truncateText(params.message, 80);
      const moreInputRequired = pendingQuestionIndex != null
        && pendingQuestionCount != null
        && pendingQuestionIndex + 1 < pendingQuestionCount;
      return {
        text: [
          moreInputRequired
            ? `Pending input question answered for session ${session.name} [${session.id}]; more input is required.`
            : `Pending input request submitted for session ${session.name} [${session.id}].`,
          `  Message: "${msgSummary}"`,
          moreInputRequired
            ? `The next question is being delivered to the user.`
            : `Use agent_output to see the response.`,
        ].join("\n"),
        userText: `💬 [${session.name}] Answer sent.${moreInputRequired ? " Next question below." : ""}`,
      };
    }

    let redirectedActiveTurn = false;
    if (params.interrupt) {
      redirectedActiveTurn = await session.interrupt();
    }
    assertActionIsCurrent();

    // Permission escalation — explicit approve flag
    const isPlanApproval = !!(params.approve && hasLatestActionablePlan(session));
    const approvalRationale = isPlanApproval ? normalizeApprovalRationale(params.approvalRationale) : undefined;
    let approvalWarning = "";
    // Read before the send, which moves the plan state on.
    let sentAsPlanFeedback = false;
    if (params.approve && hasLatestActionablePlan(session)) {
      session.switchPermissionMode("bypassPermissions");
      queuedModeSwitch = true;
      session.approvalRationale = approvalRationale;
    } else if (params.approve && session.currentPermissionMode === "default") {
      // Non-plan mode escalation — switch to bypassPermissions
      session.switchPermissionMode("bypassPermissions");
      queuedModeSwitch = true;
    } else if (params.approve && session.currentPermissionMode === "bypassPermissions") {
      // Already at maximum permissions — no-op, just inform
      approvalWarning = `\nℹ️ approve=true was set but session is already in bypassPermissions mode.`;
    } else if (params.approve) {
      approvalWarning = `\n⚠️ approve=true was set but session has no pending plan approval.`;
    } else if (session.pendingPlanApproval || session.approvalState === "changes_requested") {
      sentAsPlanFeedback = true;
      approvalWarning = `\nℹ️ Session has a pending plan — sending as revision feedback. The agent will revise and re-submit. Set approve=true to approve instead.`;
    }
    // Advance only for this action's synchronous permission/rationale changes.
    decisionSignature = planAuthorizationSignature(session);

    // A goal-loop reply never detaches: re-check right before delivery, and
    // refuse a session that an explicit action detached in the meantime.
    if (params.fromGoalController) {
      if (session.goalDetached) throw new Error("The goal ended; this session now continues as an ordinary session.");
      if (session.goalTaskId) { let continuation; do { continuation = await sm.continueGoalSession(session, session, { fromGoalController: true }); } while (!continuation.authorization.isCurrent()); }
    }
    assertActionIsCurrent();
    const delivery = await session.sendMessage(params.message);
    if (isPlanApproval) {
      persistPlanApprovalState(sm, session);
    }

    if (!params.userInitiated) {
      session.incrementAutoRespond();
    }

    const msgSummary = truncateText(params.message, 80);
    // Plan approval is announced with the orchestrator's rationale (N36). Other
    // messages are not echoed back to the user, who wrote them (N46).
    if (isPlanApproval) {
      return {
        text: `Plan approved for session ${session.name} [${session.id}]. Use agent_output to see the response.`,
        userText: userNotice(sm, session, formatPlanApprovedLine(session.name, approvalRationale), "plan-approved", undefined, params.replyIsNotice).userText,
      };
    }

    return {
      text: [
        `Message sent to session ${session.name} [${session.id}].`,
        redirectedActiveTurn
          ? `  (redirected active turn first)`
          : (params.interrupt ? `  (no active turn to interrupt)` : ""),
        delivery === "steered" ? `  (steered into the running turn)` : "",
        `  Message: "${msgSummary}"`,
        approvalWarning,
        `Use agent_output to see the response.`,
      ].filter(Boolean).join("\n"),
      userText: `💬 [${session.name}] Message sent${sentAsPlanFeedback ? " as plan feedback" : ""}.`,
    };
  } catch (err: unknown) {
    if (queuedModeSwitch) session.cancelPendingModeSwitch("bypassPermissions");
    if (err instanceof FollowUpDeliveryUnconfirmedError) {
      return {
        text: `Error: ${err.message}`, isError: true, userText: fail(err.message),
        details: {
          status: "error", code: "response_delivery_unconfirmed", targetSelected: true,
          recovery: "Check the originally selected exact session with authorized agent_output before explicitly deciding whether to send again.",
        },
      };
    }
    return {
      text: `Error sending message to session ${session.name} [${session.id}]: ${errorMessage(err)}`,
      isError: true,
      userText: fail(`Message not sent: ${errorMessage(err)}`),
    };
  }
}

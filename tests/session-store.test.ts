import "./test-env";
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { SessionStore, sessionStoreInternals } from "../src/session-store";
import { Session } from "../src/session";
import type { SessionStatus } from "../src/types";
import { archiveLegacySessionIndex, sessionStoreStorageInternals } from "../src/session-store-storage";
import { getSessionOutputFilePath } from "../src/session";
import { STORE_SCHEMA_VERSION } from "../src/session-store-normalization";
import { formatLaunchSummaryFromSession } from "../src/launch-summary";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

const DEFAULT_ROUTE = {
  provider: "telegram",
  accountId: "bot",
  target: "12345",
  threadId: "42",
  sessionKey: "agent:main:telegram:group:12345:topic:42",
};

function writeStore(
  indexPath: string,
  sessions: Record<string, unknown>[],
  actionTokens: Record<string, unknown>[] = [],
  repoPolicies: Record<string, unknown>[] = [],
): void {
  writeFileSync(indexPath, JSON.stringify({
    schemaVersion: STORE_SCHEMA_VERSION,
    sessions: sessions.map((session) => ({
      route: DEFAULT_ROUTE,
      ...session,
    })),
    actionTokens,
    repoPolicies,
  }), "utf-8");
}

describe("SessionStore stable session replacement", () => {
  it("keeps one canonical row and removes stale backend indexes", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-stable-replacement-"));
    try {
      const indexPath = join(dir, "sessions.json");
      writeStore(indexPath, [
        {
          sessionId: "stable-id",
          harnessSessionId: "backend-old",
          backendRef: { kind: "codex-app-server", conversationId: "backend-old" },
          name: "stable-session",
          prompt: "plan",
          workdir: "/tmp",
          status: "killed",
          lifecycle: "suspended",
          pendingPlanApproval: true,
          planDecisionVersion: 1,
          costUsd: 0,
        },
        {
          sessionId: "stable-id",
          harnessSessionId: "backend-new",
          backendRef: { kind: "codex-app-server", conversationId: "backend-new" },
          name: "stable-session",
          prompt: "implementation",
          workdir: "/tmp",
          status: "completed",
          lifecycle: "terminal",
          pendingPlanApproval: false,
          approvalState: "approved",
          planDecisionVersion: 2,
          costUsd: 0,
        },
      ]);

      const store = new SessionStore({ indexPath, env: {} });

      assert.equal(store.listPersistedSessions().length, 1);
      assert.equal(store.getPersistedSession("stable-id")?.harnessSessionId, "backend-new");
      assert.equal(store.getPersistedSession("backend-old"), undefined);
      assert.equal(store.getPersistedSession("backend-new")?.planDecisionVersion, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("SessionStore getLatestPersistedByName", () => {
  let store: SessionStore;

  beforeEach(() => {
    store = new SessionStore();
    store.persisted.clear();
    store.idIndex.clear();
    store.nameIndex.clear();
    (store as any).backendIdIndex?.clear();
  });

  it("returns latest created entry when sessions share same name", () => {
    store.persisted.set("h-old", {
      harnessSessionId: "h-old",
      backendRef: { kind: "claude-code", conversationId: "thread-old" },
      name: "dup",
      prompt: "p",
      workdir: "/tmp",
      status: "completed",
      costUsd: 0,
      createdAt: 100,
      completedAt: 120,
    } as any);
    store.persisted.set("h-new", {
      harnessSessionId: "h-new",
      backendRef: { kind: "claude-code", conversationId: "thread-new" },
      name: "dup",
      prompt: "p",
      workdir: "/tmp",
      status: "completed",
      costUsd: 0,
      createdAt: 200,
      completedAt: 220,
    } as any);

    const resolved = store.resolveBackendConversationId("dup");
    const persisted = store.getPersistedSession("dup");

    assert.equal(resolved, "thread-new");
    assert.equal(persisted?.harnessSessionId, "h-new");
  });

  it("legacy entries without createdAt fall back to completedAt", () => {
    store.persisted.set("h-older", {
      harnessSessionId: "h-older",
      backendRef: { kind: "claude-code", conversationId: "thread-older" },
      name: "legacy",
      prompt: "p",
      workdir: "/tmp",
      status: "completed",
      costUsd: 0,
      completedAt: 100,
    } as any);
    store.persisted.set("h-latest", {
      harnessSessionId: "h-latest",
      backendRef: { kind: "claude-code", conversationId: "thread-latest" },
      name: "legacy",
      prompt: "p",
      workdir: "/tmp",
      status: "completed",
      costUsd: 0,
      completedAt: 300,
    } as any);

    const resolved = store.resolveBackendConversationId("legacy");
    const persisted = store.getPersistedSession("legacy");

    assert.equal(resolved, "thread-latest");
    assert.equal(persisted?.harnessSessionId, "h-latest");
  });
});

describe("SessionStore persisted compatibility", () => {
  it("persists repo integration policies alongside session metadata", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-policy-"));
    const indexPath = join(dir, "sessions.json");
    const store = new SessionStore({ indexPath });
    store.setRepoPolicy({
      key: "/repo|https://github.com/example/repo",
      policy: "pr-required",
      repoRoot: "/repo",
      remoteUrl: "https://github.com/example/repo",
      provider: "github",
      createdAt: "2026-06-01T00:00:00.000Z",
      updatedAt: "2026-06-01T00:00:00.000Z",
      source: "stored",
    });

    const restored = new SessionStore({ indexPath });
    const [policy] = restored.listRepoPolicies();

    assert.equal(policy?.policy, "pr-required");
    assert.equal(policy?.repoRoot, "/repo");
    assert.equal(policy?.provider, "github");
  });

  it("cleans up stored repo policies whose repo root no longer exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-policy-cleanup-"));
    const existingRepo = mkdtempSync(join(tmpdir(), "openclaw-store-policy-existing-"));
    try {
      const missingRepo = join(dir, "missing-repo");
      const fileRepo = join(dir, "repo-file");
      writeFileSync(fileRepo, "not a directory\n", "utf-8");
      const indexPath = join(dir, "sessions.json");
      const store = new SessionStore({ indexPath });
      store.setRepoPolicy({
        key: `${existingRepo}|https://github.com/example/existing`,
        policy: "pr-required",
        repoRoot: existingRepo,
        remoteUrl: "https://github.com/example/existing",
        provider: "github",
        createdAt: "2026-06-01T00:00:00.000Z",
        updatedAt: "2026-06-01T00:00:00.000Z",
        source: "stored",
      });
      store.setRepoPolicy({
        key: `${missingRepo}|https://github.com/example/missing`,
        policy: "never-pr",
        repoRoot: missingRepo,
        remoteUrl: "https://github.com/example/missing",
        provider: "github",
        createdAt: "2026-06-01T00:00:00.000Z",
        updatedAt: "2026-06-01T00:00:00.000Z",
        source: "stored",
      });
      store.setRepoPolicy({
        key: `${fileRepo}|https://github.com/example/file`,
        policy: "manual",
        repoRoot: fileRepo,
        remoteUrl: "https://github.com/example/file",
        provider: "github",
        createdAt: "2026-06-01T00:00:00.000Z",
        updatedAt: "2026-06-01T00:00:00.000Z",
        source: "stored",
      });

      const removed = store.cleanupRepoPolicies();
      const restored = new SessionStore({ indexPath });

      assert.deepEqual(removed.map((record) => record.repoRoot).sort(), [fileRepo, missingRepo].sort());
      assert.deepEqual(restored.listRepoPolicies().map((record) => record.repoRoot), [existingRepo]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(existingRepo, { recursive: true, force: true });
    }
  });

  it("preserves repo policies when repo root existence cannot be confirmed", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-policy-stat-error-"));
    try {
      const inaccessibleRepo = join(dir, "inaccessible-repo");
      const missingRepo = join(dir, "missing-repo");
      const indexPath = join(dir, "sessions.json");
      const originalStatSync = sessionStoreInternals.statSync;
      t.mock.method(
        sessionStoreInternals,
        "statSync",
        ((path: Parameters<typeof originalStatSync>[0], options?: Parameters<typeof originalStatSync>[1]) => {
          if (path === inaccessibleRepo) {
            throw Object.assign(new Error("permission denied"), { code: "EACCES" });
          }
          return originalStatSync(path, options as never);
        }) as typeof originalStatSync,
      );

      const store = new SessionStore({ indexPath });
      store.setRepoPolicy({
        key: `${inaccessibleRepo}|https://github.com/example/inaccessible`,
        policy: "pr-required",
        repoRoot: inaccessibleRepo,
        remoteUrl: "https://github.com/example/inaccessible",
        provider: "github",
        createdAt: "2026-06-01T00:00:00.000Z",
        updatedAt: "2026-06-01T00:00:00.000Z",
        source: "stored",
      });
      store.setRepoPolicy({
        key: `${missingRepo}|https://github.com/example/missing`,
        policy: "never-pr",
        repoRoot: missingRepo,
        remoteUrl: "https://github.com/example/missing",
        provider: "github",
        createdAt: "2026-06-01T00:00:00.000Z",
        updatedAt: "2026-06-01T00:00:00.000Z",
        source: "stored",
      });

      const removed = store.cleanupRepoPolicies();
      const restored = new SessionStore({ indexPath });

      assert.deepEqual(removed.map((record) => record.repoRoot), [missingRepo]);
      assert.deepEqual(restored.listRepoPolicies().map((record) => record.repoRoot), [inaccessibleRepo]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips invalid repo policy records without clearing sessions or action tokens", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-invalid-policy-"));
    const indexPath = join(dir, "sessions.json");
    writeStore(
      indexPath,
      [{
        sessionId: "policy-compat",
        harnessSessionId: "h-policy-compat",
        backendRef: { kind: "claude-code", conversationId: "thread-policy-compat" },
        name: "policy-compat",
        prompt: "p",
        workdir: "/tmp",
        status: "completed",
        costUsd: 0,
      }],
      [{
        id: "token-policy-compat",
        sessionId: "policy-compat",
        kind: "worktree-decide-later",
        createdAt: 1700000000000,
      }],
      [
        {
          key: "/repo|https://github.com/example/good",
          policy: "pr-required",
          repoRoot: "/repo",
          remoteUrl: "https://github.com/example/good",
          provider: "github",
          createdAt: "2026-06-01T00:00:00.000Z",
          updatedAt: "2026-06-01T00:00:00.000Z",
          source: "stored",
        },
        {
          key: "/repo|bad",
          policy: "not-a-policy",
          repoRoot: "/repo",
          createdAt: "2026-06-01T00:00:00.000Z",
          updatedAt: "2026-06-01T00:00:00.000Z",
        },
      ],
    );

    const store = new SessionStore({
      env: {
        OPENCLAW_CODE_AGENT_SESSIONS_PATH: indexPath,
      },
    });

    assert.equal(store.getPersistedSession("policy-compat")?.name, "policy-compat");
    assert.equal(store.getActionToken("token-policy-compat")?.kind, "worktree-decide-later");
    assert.equal(store.listRepoPolicies().length, 1);
    assert.equal(store.listRepoPolicies()[0]?.policy, "pr-required");
    assert.equal(readdirSync(dir).some((file) => file.includes(".legacy-")), false);
  });

  it("normalizes legacy direct-telegram approval prompt transport metadata on restore", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-compat-"));
    const indexPath = join(dir, "sessions.json");
    writeStore(indexPath, [{
      id: "sess-compat",
      harnessSessionId: "h-compat",
      backendRef: { kind: "claude-code", conversationId: "thread-compat" },
      name: "compat",
      prompt: "p",
      workdir: "/tmp",
      status: "completed",
      costUsd: 0,
      createdAt: 1,
      completedAt: 2,
      approvalPromptStatus: "delivered",
      approvalPromptTransport: "direct-telegram",
    }]);

    const store = new SessionStore({
      env: {
        OPENCLAW_CODE_AGENT_SESSIONS_PATH: indexPath,
      },
    });
    const persisted = store.listPersistedSessions()[0];

    assert.equal(persisted?.approvalPromptTransport, "direct-message");
  });

  it("normalizes persisted Codex fastMode only when explicitly true", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-fast-mode-"));
    const indexPath = join(dir, "sessions.json");
    writeStore(indexPath, [{
      sessionId: "fast-mode",
      harnessSessionId: "h-fast-mode",
      backendRef: { kind: "codex-app-server", conversationId: "thread-fast-mode" },
      harness: "codex",
      name: "fast-mode",
      prompt: "p",
      workdir: "/tmp",
      model: "gpt-5.5",
      reasoningEffort: "medium",
      fastMode: true,
      status: "completed",
      costUsd: 0,
    }]);

    const store = new SessionStore({
      env: {
        OPENCLAW_CODE_AGENT_SESSIONS_PATH: indexPath,
      },
    });

    assert.equal(store.getPersistedSession("fast-mode")?.fastMode, true);
  });

  it("retains exhausted recovery reads without making the run retryable for submission", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-recovery-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const indexPath = join(dir, "sessions.json");
    writeStore(indexPath, [{
      sessionId: "interrupted", harnessSessionId: "h-interrupted", harness: "codex",
      backendRef: { kind: "codex-app-server", conversationId: "thread-interrupted" },
      name: "interrupted", prompt: "task", workdir: "/tmp", status: "completed", costUsd: 0,
      completionWakeSummaryRequired: true, completionWakeRunId: "saved",
      completionWakeOutcomeKey: "terminal:interrupted", completionWakeSubmissionState: "unknown",
      completionWakePendingReason: "recovery_wait_exhausted",
    }]);
    const store = new SessionStore({ env: { OPENCLAW_CODE_AGENT_SESSIONS_PATH: indexPath } });
    const row = store.getPersistedSession("interrupted");
    assert.equal(row?.completionWakePendingReason, "recovery_wait_exhausted");
    assert.equal(row?.completionWakeSubmissionState, "unknown");
    assert.equal(row?.completionWakeRunId, "saved");
  });

  it("keeps completion summary repair pending on restore when old success records conflict", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-completion-wake-"));
    const indexPath = join(dir, "sessions.json");
    writeStore(indexPath, [{
      sessionId: "merged-followup",
      harnessSessionId: "h-merged-followup",
      backendRef: { kind: "codex-app-server", conversationId: "thread-merged-followup" },
      harness: "codex",
      name: "merged-followup",
      prompt: "p",
      workdir: "/tmp",
      model: "gpt-5.5",
      status: "completed",
      lifecycle: "terminal",
      worktreeState: "merged",
      worktreeMerged: true,
      completionWakeIssuedAt: "2026-06-01T23:26:03.000Z",
      completionWakeSucceededAt: "2026-06-01T23:26:04.000Z",
      completionWakeSummaryRequired: true,
      completionWakeRunId: "accepted-summary-run",
      completionWakeOutcomeKey: "terminal:merged-followup:completed:v1",
      completionWakeRoutedReply: false,
      completionWakeMessage: "Summarize the finished task.",
      completionWakeSubmissionState: "not_submitted",
      completionWakePendingReason: "send_policy_denied",
      completionWakeSummaryFact: { required: true, producer: "legacy", fallbackFingerprint: "the original completion fingerprint" },
      costUsd: 0,
    }]);

    const store = new SessionStore({
      env: {
        OPENCLAW_CODE_AGENT_SESSIONS_PATH: indexPath,
      },
    });

    assert.equal(store.getPersistedSession("merged-followup")?.completionWakeSummaryRequired, true);
    assert.equal(store.getPersistedSession("merged-followup")?.completionWakeRunId, "accepted-summary-run");
    assert.equal(store.getPersistedSession("merged-followup")?.completionWakeOutcomeKey, "terminal:merged-followup:completed:v1");
    assert.equal(store.getPersistedSession("merged-followup")?.completionWakeRoutedReply, false);
    assert.equal(store.getPersistedSession("merged-followup")?.completionWakeMessage, "Summarize the finished task.");
    assert.equal(store.getPersistedSession("merged-followup")?.completionWakeSubmissionState, "not_submitted");
    assert.equal(store.getPersistedSession("merged-followup")?.completionWakePendingReason, "send_policy_denied");
    assert.equal(store.getPersistedSession("merged-followup")?.completionWakeSummaryFact?.producer, "legacy");
    assert.equal(store.getPersistedSession("merged-followup")?.completionWakeSummaryFact?.fallbackFingerprint, "the original completion fingerprint");
    assert.equal(
      store.getPersistedSession("merged-followup")?.completionWakeSucceededAt,
      "2026-06-01T23:26:04.000Z",
    );
  });

  it("clears completion summary repair on restore when an explicit skip reason was recorded", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-completion-wake-skip-"));
    const indexPath = join(dir, "sessions.json");
    writeStore(indexPath, [{
      sessionId: "skipped-followup",
      harnessSessionId: "h-skipped-followup",
      backendRef: { kind: "codex-app-server", conversationId: "thread-skipped-followup" },
      harness: "codex",
      name: "skipped-followup",
      prompt: "p",
      workdir: "/tmp",
      model: "gpt-5.5",
      status: "completed",
      lifecycle: "terminal",
      completionWakeIssuedAt: "2026-06-01T23:26:03.000Z",
      completionWakeSkippedAt: "2026-06-01T23:26:04.000Z",
      completionWakeSkipReason: "internal pipeline continuing",
      completionWakeSummaryRequired: true,
      costUsd: 0,
    }]);

    const store = new SessionStore({
      env: {
        OPENCLAW_CODE_AGENT_SESSIONS_PATH: indexPath,
      },
    });

    assert.equal(store.getPersistedSession("skipped-followup")?.completionWakeSummaryRequired, undefined);
    assert.equal(store.getPersistedSession("skipped-followup")?.completionWakeSkipReason, "internal pipeline continuing");
  });

  it("preserves original resumed identity for relabeled sessions across reload", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-resume-label-"));
    try {
      const indexPath = join(dir, "sessions.json");
      writeStore(indexPath, [{
        sessionId: "_QDNlLZr",
        harnessSessionId: "thread-auto-update-feature",
        backendRef: { kind: "codex-app-server", conversationId: "thread-auto-update-feature" },
        name: "oca-pr-341-bundle-size-fix",
        resumedFromSessionName: "oca-auto-update-feature",
        prompt: "Continue with the bundle size fix",
        workdir: "/repo",
        status: "completed",
        costUsd: 0,
        resumable: true,
      }]);

      const store = new SessionStore({ indexPath });
      const persisted = store.getPersistedSession("_QDNlLZr");
      const text = formatLaunchSummaryFromSession({
        prompt: "Continue again",
        workdir: "/repo",
        harness: "codex",
        permissionMode: "plan",
        planApproval: "delegate",
        resumeSessionId: "_QDNlLZr",
      }, {
        id: persisted?.sessionId ?? "",
        name: persisted?.name ?? "",
        model: persisted?.model,
        resumedFromSessionName: persisted?.resumedFromSessionName,
      });

      assert.equal(persisted?.name, "oca-pr-341-bundle-size-fix");
      assert.equal(persisted?.resumedFromSessionName, "oca-auto-update-feature");
      assert.match(text, /Resumed: oca-auto-update-feature \[_QDNlLZr\] \(now labelled oca-pr-341-bundle-size-fix\)/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("SessionStore path resolution", () => {
  it("preserves explicit plan-offer approval in running and terminal records across reload", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-launch-provenance-"));
    try {
      const indexPath = join(dir, "sessions.json");
      const store = new SessionStore({ indexPath, env: {} });
      const session = new Session({
        prompt: "Investigate only", workdir: dir, route: DEFAULT_ROUTE,
        originSessionKey: "agent:main:cron:investigation-offer",
        launchProvenance: "human-approved-plan-offer",
      }, "approved-investigation");
      session.harnessSessionId = "approved-investigation-backend";
      session.transition("running");
      store.markRunning(session);
      assert.equal(new SessionStore({ indexPath, env: {} }).getPersistedSession(session.id)?.launchProvenance,
        "human-approved-plan-offer");
      session.transition("completed");
      store.persistTerminal(session);
      assert.equal(new SessionStore({ indexPath, env: {} }).getPersistedSession(session.id)?.launchProvenance,
        "human-approved-plan-offer");

      const data = JSON.parse(readFileSync(indexPath, "utf8"));
      for (const invalid of [undefined, true, "system", "human-approved"]) {
        data.sessions[0].launchProvenance = invalid;
        writeFileSync(indexPath, JSON.stringify(data));
        assert.equal(new SessionStore({ indexPath, env: {} }).getPersistedSession(session.id)?.launchProvenance, undefined);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("keeps restored owning PR linkage in running and terminal snapshots across reload", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-owning-pr-"));
    try {
      const indexPath = join(dir, "sessions.json");
      const store = new SessionStore({ indexPath, env: {} });
      const session = new Session({ prompt: "Continue the PR", workdir: dir, harness: "codex", route: DEFAULT_ROUTE }, "owning-pr");
      session.harnessSessionId = "owning-pr-thread";
      Object.assign(session, { worktreePath: dir, worktreeBranch: "agent/helper", worktreePrUrl: "https://github.com/acme/widget/pull/101",
        worktreePrNumber: 101, worktreePrBaseBranch: "main", worktreePrHeadBranch: "dependency/update", worktreePushRemote: "fork" });
      session.transition("running");
      store.markRunning(session);
      session.transition("completed");
      store.persistTerminal(session);
      const restored = new SessionStore({ indexPath, env: {} }).getPersistedSession(session.id)!;
      assert.equal(restored.worktreePrUrl, session.worktreePrUrl);
      assert.equal(restored.worktreePrHeadBranch, "dependency/update");
      assert.equal(restored.worktreePrBaseBranch, "main");
      assert.equal(restored.worktreePushRemote, "fork");
      assert.equal(restored.worktreePrNumber, 101);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("persists the current running Session's goal owner through repeated writes and reload", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-running-goal-owner-"));
    try {
      const indexPath = join(dir, "sessions.json");
      writeStore(indexPath, []);
      const store = new SessionStore({ indexPath, env: {} });
      const session = new Session({
        prompt: "Continue the owned goal", workdir: dir, harness: "codex", route: DEFAULT_ROUTE,
        goalTaskId: "goal-current", goalOwnership: "attached",
      }, "owned-goal");
      session.harnessSessionId = "owned-thread";
      session.on("statusChange", (_session: Session, status: SessionStatus) => { if (status === "running") store.markRunning(session); });
      session.transition("running");
      assert.equal(session.goalTaskId, "goal-current");
      for (let write = 0; write < 2; write++) {
        store.markRunning(session);
        const saved = JSON.parse(readFileSync(indexPath, "utf8")).sessions.find((row: { sessionId: string }) => row.sessionId === session.id);
        assert.equal(saved.status, "running");
        assert.equal(saved.goalTaskId, "goal-current");
        assert.equal(saved.backendRef.conversationId, "owned-thread");
        assert.equal(store.getPersistedSession(session.id)?.goalTaskId, "goal-current");
      }
      const reloaded = new SessionStore({ indexPath, env: {} });
      assert.equal(reloaded.getPersistedSession(session.id)?.goalTaskId, "goal-current");
      assert.equal(reloaded.getPersistedSession(session.id)?.runtimeRecovery?.reason, "persisted-running-without-runtime");
      assert.equal(session.status, "running", "ownership was saved before any terminal serialization");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses the actual current owner rather than borrowing an older row's owner after replacement or detach", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-running-owner-replacement-"));
    try {
      const indexPath = join(dir, "sessions.json");
      writeStore(indexPath, [{
        sessionId: "stable-owner", harnessSessionId: "old-thread", name: "shared-name", prompt: "old goal",
        workdir: dir, status: "completed", costUsd: 0, goalTaskId: "old-goal",
      }]);
      const store = new SessionStore({ indexPath, env: {} });
      const current = new Session({
        sessionIdOverride: "stable-owner", prompt: "new goal", workdir: dir, harness: "codex", route: DEFAULT_ROUTE,
        goalTaskId: "new-goal", goalOwnership: "attached",
      }, "shared-name");
      current.harnessSessionId = "current-thread";
      current.transition("running");
      store.markRunning(current);
      assert.equal(store.getPersistedSession(current.id)?.goalTaskId, "new-goal");
      assert.equal(store.getPersistedSession("old-thread"), undefined);
      assert.equal(new SessionStore({ indexPath, env: {} }).getPersistedSession(current.id)?.goalTaskId, "new-goal");

      const ordinary = new Session({
        sessionIdOverride: current.id, prompt: "ordinary replacement", workdir: dir, harness: "codex", route: DEFAULT_ROUTE,
      }, "shared-name");
      ordinary.harnessSessionId = "ordinary-thread";
      ordinary.transition("running");
      store.markRunning(ordinary);
      const saved = JSON.parse(readFileSync(indexPath, "utf8")).sessions;
      assert.equal(saved.length, 1);
      assert.equal(saved[0].status, "running");
      assert.equal(saved[0].backendRef.conversationId, "ordinary-thread");
      assert.equal(Object.hasOwn(saved[0], "goalTaskId"), false);
      assert.equal(store.getPersistedSession("current-thread"), undefined);
      assert.equal(new SessionStore({ indexPath, env: {} }).getPersistedSession(ordinary.id)?.goalTaskId, undefined);

      store.markRunning(current);
      assert.equal(store.getPersistedSession(current.id)?.goalTaskId, "new-goal");
      current.detachGoal();
      store.markRunning(current);
      const detached = JSON.parse(readFileSync(indexPath, "utf8")).sessions.find((row: { sessionId: string }) => row.sessionId === current.id);
      assert.equal(detached.status, "running");
      assert.equal(Object.hasOwn(detached, "goalTaskId"), false);
      assert.equal(new SessionStore({ indexPath, env: {} }).getPersistedSession(current.id)?.goalTaskId, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function markRunningAt(store: SessionStore, sessionId: string): void {
    store.markRunning({
      id: sessionId,
      name: "test",
      harnessSessionId: `h-${sessionId}`,
      prompt: "p",
      workdir: "/tmp",
      model: undefined,
      startedAt: Date.now(),
      originAgentId: undefined,
      originChannel: undefined,
      originThreadId: undefined,
      originSessionKey: undefined,
      route: DEFAULT_ROUTE,
      harnessName: "codex",
    } as any);
  }

  it("prefers OPENCLAW_CODE_AGENT_SESSIONS_PATH over OPENCLAW_HOME", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-path-"));
    const explicit = join(dir, "explicit-sessions.json");
    const openclawHome = join(dir, "ignored-openclaw-home");
    const homeIndex = join(openclawHome, "code-agent-sessions.json");
    mkdirSync(openclawHome, { recursive: true });
    writeStore(explicit, []);
    writeStore(homeIndex, []);

    const store = new SessionStore({
      env: {
        OPENCLAW_CODE_AGENT_SESSIONS_PATH: explicit,
        OPENCLAW_HOME: openclawHome,
      },
    });
    markRunningAt(store, "explicit");

    assert.equal(existsSync(explicit), true);
    assert.equal(existsSync(homeIndex), true);
    const explicitJson = JSON.parse(readFileSync(explicit, "utf-8"));
    const homeJson = JSON.parse(readFileSync(homeIndex, "utf-8"));
    assert.equal(explicitJson.schemaVersion, STORE_SCHEMA_VERSION);
    assert.equal(explicitJson.sessions.length, 1);
    assert.equal(homeJson.schemaVersion, STORE_SCHEMA_VERSION);
    assert.equal(homeJson.sessions.length, 0);
  });

  it("uses the host state dir (OPENCLAW_STATE_DIR) when explicit sessions path is absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-state-"));
    const sessionsPath = join(dir, "code-agent-sessions.json");
    writeStore(sessionsPath, []);

    const store = new SessionStore({
      env: { OPENCLAW_STATE_DIR: dir },
    });
    markRunningAt(store, "home");

    const persisted = JSON.parse(readFileSync(sessionsPath, "utf-8"));
    assert.equal(persisted.schemaVersion, STORE_SCHEMA_VERSION);
    assert.equal(persisted.sessions.length, 1);
    assert.equal(persisted.sessions[0].sessionId, "home");
  });

  it("resolves OPENCLAW_HOME as the home directory like the Gateway", () => {
    const home = mkdtempSync(join(tmpdir(), "openclaw-home-"));
    const sessionsPath = join(home, ".openclaw", "code-agent-sessions.json");
    mkdirSync(join(home, ".openclaw"), { recursive: true });
    writeStore(sessionsPath, []);

    const store = new SessionStore({
      env: { OPENCLAW_HOME: home },
    });
    markRunningAt(store, "home");

    const persisted = JSON.parse(readFileSync(sessionsPath, "utf-8"));
    assert.equal(persisted.sessions[0].sessionId, "home");
    assert.equal(statSync(sessionsPath).mode & 0o777, 0o600);
  });

  it("allows constructor indexPath override for deterministic callers", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-override-"));
    const indexPath = join(dir, "custom-index.json");
    writeStore(indexPath, []);

    const store = new SessionStore({
      indexPath,
      env: {},
    });

    assert.deepEqual([...store.persisted.keys()], []);
  });

  it("preserves completion summary history when a stable session id starts a resumed lifecycle", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-resumed-summary-"));
    const indexPath = join(dir, "sessions.json");
    const recordedAt = new Date().toISOString();
    writeStore(indexPath, [{
      sessionId: "stable-resumed-session",
      harnessSessionId: "h-stable-resumed-session",
      name: "stable-resumed-session",
      prompt: "first turn",
      workdir: "/tmp",
      status: "completed",
      lifecycle: "terminal",
      costUsd: 0,
      completionSummaryDedupe: [{
        key: "route:cycle-one:outcome",
        recordedAt,
        label: "completed",
      }],
    }]);
    const store = new SessionStore({ indexPath, env: {} });

    store.markRunning({
      id: "stable-resumed-session",
      name: "stable-resumed-session",
      harnessSessionId: "h-stable-resumed-session",
      prompt: "second turn",
      workdir: "/tmp",
      startedAt: Date.now(),
      route: DEFAULT_ROUTE,
      harnessName: "codex",
    } as any);

    assert.deepEqual(
      store.getPersistedSession("stable-resumed-session")?.completionSummaryDedupe,
      [{
        key: "route:cycle-one:outcome",
        linkedKeys: undefined,
        recordedAt,
        label: "completed",
        skipReason: undefined,
      }],
    );
  });

  it("rebuilds short session ID lookup from persisted index after restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-restart-"));
    const indexPath = join(dir, "sessions.json");
    writeStore(indexPath, []);

    const original = new SessionStore({
      indexPath,
      env: {},
    });
    markRunningAt(original, "GccpSIqJ");

    const reloaded = new SessionStore({
      indexPath,
      env: {},
    });

    const persisted = reloaded.getPersistedSession("GccpSIqJ");
    assert.equal(reloaded.resolveBackendConversationId("GccpSIqJ"), "h-GccpSIqJ");
    assert.equal(persisted?.harnessSessionId, "h-GccpSIqJ");
    assert.equal(persisted?.sessionId, "GccpSIqJ");
    assert.equal(persisted?.status, "killed");
    assert.equal(persisted?.lifecycle, "suspended");
    assert.equal(persisted?.runtimeState, "stopped");
    assert.equal(persisted?.runtimeRecovery?.reason, "persisted-running-without-runtime");
    assert.equal(persisted?.outputPath, getSessionOutputFilePath("GccpSIqJ"));
  });

  it("normalizes recovered running rows with active lifecycle to suspended", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-running-lifecycle-"));
    const indexPath = join(dir, "sessions.json");
    writeStore(indexPath, [{
      sessionId: "recovered-active",
      harnessSessionId: "h-recovered-active",
      backendRef: {
        kind: "codex-app-server",
        conversationId: "backend-recovered-active",
      },
      name: "recovered-active",
      prompt: "p",
      workdir: "/tmp",
      status: "running",
      lifecycle: "active",
      runtimeState: "live",
      taskFlowMirror: { flowId: "flow-recovered-active", revision: 4, status: "running" },
      costUsd: 0,
    }]);

    const store = new SessionStore({
      indexPath,
      env: {},
    });

    const persisted = store.getPersistedSession("recovered-active");
    assert.equal(persisted?.status, "killed");
    assert.equal(persisted?.lifecycle, "suspended");
    assert.equal(persisted?.runtimeState, "stopped");
    assert.equal(persisted?.resumable, true);
    assert.equal(persisted?.runtimeRecovery?.reason, "persisted-running-without-runtime");
    assert.equal(persisted?.runtimeRecovery?.rawStatus, "running");
    assert.equal(persisted?.runtimeRecovery?.rawLifecycle, "active");
    assert.equal(persisted?.runtimeRecovery?.rawRuntimeState, "live");
    assert.equal(persisted?.runtimeRecovery?.normalizedStatus, "killed");
    assert.equal(persisted?.runtimeRecovery?.normalizedLifecycle, "suspended");
    assert.equal(persisted?.runtimeRecovery?.normalizedRuntimeState, "stopped");
    assert.deepEqual(persisted?.taskFlowMirror, {
      flowId: "flow-recovered-active",
      revision: 4,
      status: "running",
    });

    const saved = JSON.parse(readFileSync(indexPath, "utf-8"));
    assert.equal(saved.sessions[0].status, "killed");
    assert.equal(saved.sessions[0].lifecycle, "suspended");
    assert.equal(saved.sessions[0].runtimeState, "stopped");
    assert.equal(saved.sessions[0].runtimeRecovery.reason, "persisted-running-without-runtime");
    assert.equal(saved.sessions[0].runtimeRecovery.rawStatus, "running");
    assert.deepEqual(saved.sessions[0].taskFlowMirror, {
      flowId: "flow-recovered-active",
      revision: 4,
      status: "running",
    });
  });

  it("redacts backend identifiers from recovered running-row diagnostics", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-running-redaction-"));
    const indexPath = join(dir, "sessions.json");
    writeStore(indexPath, [{
      sessionId: "recovered-secret",
      harnessSessionId: "harness-session-secret-123",
      backendRef: {
        kind: "codex-app-server",
        conversationId: "conv-secret-456",
        worktreeId: "worktree-secret-789",
        worktreePath: "/private/backend/worktree",
      },
      name: "recovered-secret",
      prompt: "p",
      workdir: "/tmp",
      status: "running",
      lifecycle: "active",
      runtimeState: "live",
      costUsd: 0,
    }]);

    const warnings: string[] = [];
    const originalInfo = console.info;
    console.info = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      new SessionStore({
        indexPath,
        env: {},
      });
    } finally {
      console.info = originalInfo;
    }

    const joined = warnings.join("\n");
    assert.doesNotMatch(joined, /harness-session-secret-123/);
    assert.doesNotMatch(joined, /conv-secret-456/);
    assert.doesNotMatch(joined, /worktree-secret-789/);
    assert.doesNotMatch(joined, /private\/backend\/worktree/);
    assert.doesNotMatch(joined, /"backendRef"/);
    assert.doesNotMatch(joined, /"harnessSessionId"/);

    const recovered = warnings
      .map((warning) => JSON.parse(warning) as Record<string, unknown>)
      .find((entry) => entry.event === "session.recovered_from_running_persisted_row");
    assert.equal(recovered?.hasHarnessSessionId, true);
    assert.equal(recovered?.backendRefKind, "codex-app-server");
    assert.equal(recovered?.hasBackendConversationId, true);
    assert.equal(Object.hasOwn(recovered ?? {}, "hasBackendWorktreeId"), false);
  });

  it("resolves persisted sessions by backend conversation id before legacy harness id", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-backend-ref-"));
    const indexPath = join(dir, "sessions.json");
    writeStore(indexPath, [{
      sessionId: "backend-ref",
      harnessSessionId: "legacy-thread",
      backendRef: {
        kind: "claude-code",
        conversationId: "backend-thread",
      },
      name: "backend-ref",
      prompt: "p",
      workdir: "/tmp",
      status: "completed",
      lifecycle: "terminal",
      costUsd: 0,
    }]);

    const store = new SessionStore({
      indexPath,
      env: {},
    });

    assert.equal(store.resolveBackendConversationId("backend-ref"), "backend-thread");
    assert.equal(store.resolveBackendConversationId("backend-thread"), "backend-thread");
    assert.equal(store.getPersistedSession("backend-thread")?.harnessSessionId, "legacy-thread");
    assert.equal(store.getPersistedSession("legacy-thread")?.sessionId, "backend-ref");
  });

  it("preserves shutdown kill reason when reloading persisted sessions", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-shutdown-"));
    const indexPath = join(dir, "sessions.json");
    writeStore(indexPath, [{
      sessionId: "lWi_9aoa",
      harnessSessionId: "h-shutdown",
      name: "codex-morning-report-telegram-400",
      prompt: "p",
      workdir: "/tmp",
      status: "killed",
      lifecycle: "terminal",
      runtimeState: "stopped",
      killReason: "shutdown",
      completedAt: 200,
      costUsd: 0,
    }]);

    const store = new SessionStore({
      indexPath,
      env: {},
    });

    const persisted = store.getPersistedSession("lWi_9aoa");
    assert.equal(persisted?.killReason, "shutdown");
  });

  it("repairs degraded system routes from origin session metadata on reload", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-route-repair-"));
    const indexPath = join(dir, "sessions.json");
    writeStore(indexPath, [{
      sessionId: "route-repair",
      harnessSessionId: "h-route-repair",
      name: "route-repair",
      prompt: "p",
      workdir: "/tmp",
      status: "completed",
      lifecycle: "terminal",
      costUsd: 0,
      originChannel: "telegram",
      originThreadId: 13832,
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:13832",
      route: {
        provider: "system",
        target: "system",
        sessionKey: "agent:main:telegram:group:-1001234567890:topic:13832",
      },
    }]);

    const store = new SessionStore({
      indexPath,
      env: {},
    });

    const persisted = store.getPersistedSession("route-repair");
    assert.deepEqual(persisted?.route, {
      provider: "telegram",
      target: "-1001234567890",
      threadId: "13832",
      sessionKey: "agent:main:telegram:group:-1001234567890:topic:13832",
    });
  });

  it("repairs persisted Telegram routes whose target drifted to a DM", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-telegram-dm-repair-"));
    const indexPath = join(dir, "sessions.json");
    writeStore(indexPath, [{
      sessionId: "telegram-dm-repair",
      harnessSessionId: "h-telegram-dm-repair",
      name: "telegram-dm-repair",
      prompt: "p",
      workdir: "/tmp",
      status: "completed",
      lifecycle: "terminal",
      costUsd: 0,
      originChannel: "telegram",
      originThreadId: 13832,
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:13832",
      route: {
        provider: "telegram",
        target: "5551234",
        threadId: "13832",
        sessionKey: "agent:main:telegram:group:-1001234567890:topic:13832",
      },
    }]);

    const store = new SessionStore({
      indexPath,
      env: {},
    });

    const persisted = store.getPersistedSession("telegram-dm-repair");
    assert.deepEqual(persisted?.route, {
      provider: "telegram",
      accountId: undefined,
      target: "-1001234567890",
      threadId: "13832",
      sessionKey: "agent:main:telegram:group:-1001234567890:topic:13832",
    });
  });

  it("drops retired plan-context values instead of remapping them", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-plan-context-"));
    const indexPath = join(dir, "sessions.json");
    writeStore(indexPath, [{
      sessionId: "plan-context",
      harnessSessionId: "h-plan-context",
      name: "plan-context",
      prompt: "p",
      workdir: "/tmp",
      status: "completed",
      lifecycle: "awaiting_plan_decision",
      pendingPlanApproval: true,
      planApprovalContext: "soft-plan",
      costUsd: 0,
    }]);

    const store = new SessionStore({
      indexPath,
      env: {},
    });

    const persisted = store.getPersistedSession("plan-context");
    assert.equal(persisted?.lifecycle, "awaiting_plan_decision");
    assert.equal(persisted?.planApprovalContext, undefined);
  });

  it("preserves persisted waiting lifecycles across reload", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-waiting-lifecycle-"));
    const indexPath = join(dir, "sessions.json");
    writeStore(indexPath, [
      {
        sessionId: "awaiting-plan",
        harnessSessionId: "h-awaiting-plan",
        name: "awaiting-plan",
        prompt: "p",
        workdir: "/tmp",
        status: "completed",
        lifecycle: "awaiting_plan_decision",
        pendingPlanApproval: true,
        planApprovalContext: "plan-mode",
        costUsd: 0,
      },
      {
        sessionId: "awaiting-input",
        harnessSessionId: "h-awaiting-input",
        name: "awaiting-input",
        prompt: "p",
        workdir: "/tmp",
        status: "completed",
        lifecycle: "awaiting_user_input",
        costUsd: 0,
      },
      {
        sessionId: "awaiting-worktree",
        harnessSessionId: "h-awaiting-worktree",
        name: "awaiting-worktree",
        prompt: "p",
        workdir: "/tmp",
        status: "completed",
        lifecycle: "awaiting_worktree_decision",
        worktreeState: "pending_decision",
        worktreePath: "/tmp/repo/.worktrees/awaiting-worktree",
        worktreeBranch: "agent/awaiting-worktree",
        costUsd: 0,
      },
    ]);

    const store = new SessionStore({
      indexPath,
      env: {},
    });

    assert.equal(store.getPersistedSession("awaiting-plan")?.lifecycle, "awaiting_plan_decision");
    assert.equal(store.getPersistedSession("awaiting-plan")?.planApprovalContext, "plan-mode");
    assert.equal(store.getPersistedSession("awaiting-input")?.lifecycle, "awaiting_user_input");
    assert.equal(store.getPersistedSession("awaiting-worktree")?.lifecycle, "awaiting_worktree_decision");
    assert.equal(store.getPersistedSession("awaiting-worktree")?.worktreeState, "pending_decision");
  });

  it("archives legacy array stores and starts fresh", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-legacy-"));
    const indexPath = join(dir, "sessions.json");
    writeFileSync(indexPath, JSON.stringify([{
      sessionId: "legacy-session",
      harnessSessionId: "h-legacy",
      name: "legacy",
      prompt: "p",
      workdir: "/tmp",
      status: "completed",
      costUsd: 0,
    }]), "utf-8");

    const store = new SessionStore({
      indexPath,
      env: {},
    });

    assert.equal(store.listPersistedSessions().length, 0);

    const saved = JSON.parse(readFileSync(indexPath, "utf-8"));
    assert.equal(saved.schemaVersion, STORE_SCHEMA_VERSION);
    assert.deepEqual(saved.sessions, []);
    assert.deepEqual(saved.actionTokens, []);

    const archived = readdirSync(dir).filter((name) => name.startsWith("sessions.json.legacy-"));
    assert.equal(archived.length, 1);
  });

  it("archives legacy array stores to a suffixed path when the timestamp target exists", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-legacy-archive-collision-"));
    const indexPath = join(dir, "sessions.json");
    const originalPayload = JSON.stringify([{
      sessionId: "legacy-session",
      harnessSessionId: "h-legacy",
      name: "legacy",
      prompt: "p",
      workdir: "/tmp",
      status: "completed",
      costUsd: 0,
    }]);
    const now = 1700000000000;
    mkdirSync(`${indexPath}.legacy-${now}.json`);
    t.mock.method(Date, "now", () => now);
    writeFileSync(indexPath, originalPayload, "utf-8");

    const store = new SessionStore({
      indexPath,
      env: {},
    });

    assert.equal(store.listPersistedSessions().length, 0);
    const saved = JSON.parse(readFileSync(indexPath, "utf-8"));
    assert.equal(saved.schemaVersion, STORE_SCHEMA_VERSION);
    assert.deepEqual(saved.sessions, []);
    assert.deepEqual(saved.actionTokens, []);
    assert.equal(readFileSync(`${indexPath}.legacy-${now}-1.json`, "utf-8"), originalPayload);
  });

  it("archives corrupt JSON stores and writes a clean current-schema index", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-corrupt-"));
    const indexPath = join(dir, "sessions.json");
    const corruptPayload = "{not-json";
    writeFileSync(indexPath, corruptPayload, "utf-8");

    const store = new SessionStore({
      indexPath,
      env: {},
    });

    assert.equal(store.listPersistedSessions().length, 0);

    const saved = JSON.parse(readFileSync(indexPath, "utf-8"));
    assert.equal(saved.schemaVersion, STORE_SCHEMA_VERSION);
    assert.deepEqual(saved.sessions, []);
    assert.deepEqual(saved.actionTokens, []);
    assert.deepEqual(saved.repoPolicies, []);

    const archived = readdirSync(dir).filter((name) => name.startsWith("sessions.json.legacy-"));
    assert.equal(archived.length, 1);
    assert.equal(readFileSync(join(dir, archived[0]!), "utf-8"), corruptPayload);
  });

  it("keeps missing session index first-run behavior quiet", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-missing-"));
    const indexPath = join(dir, "sessions.json");
    const warn = t.mock.method(console, "warn", () => {});

    const store = new SessionStore({
      indexPath,
      env: {},
    });

    assert.equal(store.listPersistedSessions().length, 0);
    assert.equal(existsSync(indexPath), false);
    assert.equal(readdirSync(dir).some((name) => name.startsWith("sessions.json.legacy-")), false);
    assert.equal(warn.mock.callCount(), 0);
  });

  it("archiveLegacySessionIndex returns false when there is no file to archive", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-missing-archive-"));
    const indexPath = join(dir, "sessions.json");

    const archived = archiveLegacySessionIndex(indexPath, "missing test");

    assert.equal(archived, false);
    assert.equal(existsSync(indexPath), false);
    assert.equal(readdirSync(dir).some((name) => name.startsWith("sessions.json.legacy-")), false);
  });

  it("does not write a replacement empty index when the archive target disappears during recovery", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-missing-during-archive-"));
    const indexPath = join(dir, "sessions.json");
    writeFileSync(indexPath, "{not-json", "utf-8");
    const warn = t.mock.method(console, "warn", () => {});
    t.mock.method(sessionStoreStorageInternals, "archiveLegacySessionIndex", (path: string, reason: string) => {
      rmSync(path, { force: true });
      return archiveLegacySessionIndex(path, reason);
    });

    const store = new SessionStore({
      indexPath,
      env: {},
    });

    assert.equal(store.listPersistedSessions().length, 0);
    assert.equal(existsSync(indexPath), false);
    assert.equal(readdirSync(dir).some((name) => name.startsWith("sessions.json.legacy-")), false);
    assert.equal(warn.mock.callCount(), 0);
  });

  it("archives current-schema stores with a wrong-shaped sessions collection", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-wrong-sessions-"));
    const indexPath = join(dir, "sessions.json");
    const originalPayload = JSON.stringify({
      schemaVersion: STORE_SCHEMA_VERSION,
      sessions: {},
      actionTokens: [],
      repoPolicies: [],
    });
    writeFileSync(indexPath, originalPayload, "utf-8");

    const store = new SessionStore({
      indexPath,
      env: {},
    });

    assert.equal(store.listPersistedSessions().length, 0);
    const saved = JSON.parse(readFileSync(indexPath, "utf-8"));
    assert.equal(saved.schemaVersion, STORE_SCHEMA_VERSION);
    assert.deepEqual(saved.sessions, []);
    assert.deepEqual(saved.actionTokens, []);
    assert.deepEqual(saved.repoPolicies, []);
    const archived = readdirSync(dir).filter((name) => name.startsWith("sessions.json.legacy-"));
    assert.equal(archived.length, 1);
    assert.equal(readFileSync(join(dir, archived[0]!), "utf-8"), originalPayload);
  });

  it("archives current-schema stores with a wrong-shaped actionTokens collection", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-wrong-action-tokens-"));
    const indexPath = join(dir, "sessions.json");
    const originalPayload = JSON.stringify({
      schemaVersion: STORE_SCHEMA_VERSION,
      sessions: [],
      actionTokens: {},
      repoPolicies: [],
    });
    writeFileSync(indexPath, originalPayload, "utf-8");

    const store = new SessionStore({
      indexPath,
      env: {},
    });

    assert.equal(store.listPersistedSessions().length, 0);
    const saved = JSON.parse(readFileSync(indexPath, "utf-8"));
    assert.equal(saved.schemaVersion, STORE_SCHEMA_VERSION);
    assert.deepEqual(saved.sessions, []);
    assert.deepEqual(saved.actionTokens, []);
    assert.deepEqual(saved.repoPolicies, []);
    const archived = readdirSync(dir).filter((name) => name.startsWith("sessions.json.legacy-"));
    assert.equal(archived.length, 1);
    assert.equal(readFileSync(join(dir, archived[0]!), "utf-8"), originalPayload);
  });

  it("archives current-schema stores with a present wrong-shaped repoPolicies collection", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-wrong-repo-policies-"));
    const indexPath = join(dir, "sessions.json");
    const originalPayload = JSON.stringify({
      schemaVersion: STORE_SCHEMA_VERSION,
      sessions: [],
      actionTokens: [],
      repoPolicies: {},
    });
    writeFileSync(indexPath, originalPayload, "utf-8");

    const store = new SessionStore({
      indexPath,
      env: {},
    });

    assert.equal(store.listPersistedSessions().length, 0);
    assert.deepEqual(store.listRepoPolicies(), []);
    const saved = JSON.parse(readFileSync(indexPath, "utf-8"));
    assert.equal(saved.schemaVersion, STORE_SCHEMA_VERSION);
    assert.deepEqual(saved.sessions, []);
    assert.deepEqual(saved.actionTokens, []);
    assert.deepEqual(saved.repoPolicies, []);
    const archived = readdirSync(dir).filter((name) => name.startsWith("sessions.json.legacy-"));
    assert.equal(archived.length, 1);
    assert.equal(readFileSync(join(dir, archived[0]!), "utf-8"), originalPayload);
  });

  it("drops native Codex backend worktree metadata so plugin cleanup never touches Codex-owned checkouts (B6)", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-native-worktree-"));
    const indexPath = join(dir, "sessions.json");
    writeStore(indexPath, [
      {
        sessionId: "native-codex",
        harnessSessionId: "h-native",
        backendRef: { kind: "codex-app-server", conversationId: "h-native", worktreeId: "abcd", worktreePath: "/home/u/.codex/worktrees/abcd/repo" },
        name: "native-codex",
        prompt: "p",
        workdir: "/repo",
        status: "completed",
        lifecycle: "terminal",
        costUsd: 0,
        harness: "codex",
        worktreePath: "/home/u/.codex/worktrees/abcd/repo",
        worktreeBranch: "codex/abcd",
        worktreeState: "pending_decision",
      },
      {
        sessionId: "managed-codex",
        harnessSessionId: "h-managed",
        backendRef: { kind: "codex-app-server", conversationId: "h-managed" },
        name: "managed-codex",
        prompt: "p",
        workdir: "/repo",
        status: "completed",
        lifecycle: "terminal",
        costUsd: 0,
        harness: "codex",
        worktreePath: "/repo/.worktrees/openclaw-worktree-managed",
        worktreeBranch: "agent/managed",
      },
    ]);

    const store = new SessionStore({ indexPath, env: {} });
    const native = store.getPersistedSession("native-codex");
    assert.equal(native?.worktreePath, undefined);
    assert.equal(native?.worktreeBranch, undefined);
    assert.equal(native?.worktreeLifecycle, undefined);
    assert.deepEqual(native?.backendRef, { kind: "codex-app-server", conversationId: "h-native", runId: undefined });
    assert.equal(store.getPersistedSession("managed-codex")?.worktreePath, "/repo/.worktrees/openclaw-worktree-managed");
  });

  it("drops legacy Codex SDK session rows without archiving and keeps App Server-backed sessions (B7)", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-codex-upgrade-"));
    const indexPath = join(dir, "sessions.json");
    writeStore(indexPath, [
      {
        sessionId: "legacy-codex",
        harnessSessionId: "h-legacy-codex",
        name: "legacy-codex",
        prompt: "p",
        workdir: "/tmp",
        status: "completed",
        costUsd: 0,
        harness: "codex",
      },
      {
        sessionId: "current-codex",
        harnessSessionId: "h-current-codex",
        backendRef: {
          kind: "codex-app-server",
          conversationId: "h-current-codex",
        },
        name: "current-codex",
        prompt: "p",
        workdir: "/tmp",
        status: "completed",
        lifecycle: "terminal",
        runtimeState: "stopped",
        costUsd: 0,
        harness: "codex",
      },
    ]);

    const store = new SessionStore({
      indexPath,
      env: {},
    });

    assert.equal(store.getPersistedSession("legacy-codex"), undefined);
    assert.equal(store.getPersistedSession("current-codex")?.backendRef?.kind, "codex-app-server");

    assert.deepEqual(readdirSync(dir).filter((name) => name.includes("legacy")), []);
    const saved = JSON.parse(readFileSync(indexPath, "utf-8")) as { sessions: Array<{ sessionId: string }> };
    assert.deepEqual(saved.sessions.map((entry) => entry.sessionId), ["current-codex"]);
  });

  it("normalizes and indexes OpenCode backend refs", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-opencode-"));
    const indexPath = join(dir, "sessions.json");
    writeStore(indexPath, [
      {
        sessionId: "opencode-session",
        harnessSessionId: "compat-opencode",
        backendRef: {
          kind: "opencode-server",
          conversationId: "ses_opencode",
        },
        name: "opencode-session",
        prompt: "p",
        workdir: "/tmp",
        status: "completed",
        lifecycle: "terminal",
        runtimeState: "stopped",
        costUsd: 0,
        harness: "opencode",
      },
    ]);

    const store = new SessionStore({
      indexPath,
      env: {},
    });

    assert.equal(store.getPersistedSession("opencode-session")?.backendRef?.kind, "opencode-server");
    assert.equal(store.getPersistedSession("ses_opencode")?.harness, "opencode");
  });

  it("normalizes and indexes new OpenCode v2 backend refs", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-opencode-"));
    const indexPath = join(dir, "sessions.json");
    writeStore(indexPath, [
      {
        sessionId: "opencode-session",
        harnessSessionId: "compat-opencode",
        backendRef: {
          kind: "opencode-v2",
          conversationId: "ses_opencode",
        },
        name: "opencode-session",
        prompt: "p",
        workdir: "/tmp",
        status: "completed",
        lifecycle: "terminal",
        runtimeState: "stopped",
        costUsd: 0,
        harness: "opencode",
      },
    ]);

    const store = new SessionStore({
      indexPath,
      env: {},
    });

    assert.equal(store.getPersistedSession("opencode-session")?.backendRef?.kind, "opencode-v2");
    assert.equal(store.getPersistedSession("ses_opencode")?.harness, "opencode");
  });

  it("backs up and drops current-schema sessions that are missing route metadata", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-legacy-route-"));
    const indexPath = join(dir, "sessions.json");
    writeFileSync(indexPath, JSON.stringify({
      schemaVersion: STORE_SCHEMA_VERSION,
      sessions: [{
      sessionId: "legacy-route",
      harnessSessionId: "h-legacy-route",
      name: "legacy-route",
      prompt: "p",
      workdir: "/tmp",
      status: "completed",
      costUsd: 0,
      }],
      actionTokens: [],
    }), "utf-8");

    const store = new SessionStore({
      indexPath,
      env: {},
    });

    assert.equal(store.listPersistedSessions().length, 0);
    const archived = readdirSync(dir).filter((name) => name.startsWith("sessions.json.legacy-"));
    assert.equal(archived.length, 1);
  });

  it("backs up stores with unreadable rows to a suffixed path and keeps valid sessions", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-invalid-archive-collision-"));
    const indexPath = join(dir, "sessions.json");
    const originalPayload = JSON.stringify({
      schemaVersion: STORE_SCHEMA_VERSION,
      sessions: [
        {
          sessionId: "valid-route",
          harnessSessionId: "h-valid-route",
          backendRef: { kind: "claude-code", conversationId: "thread-valid-route" },
          name: "valid-route",
          prompt: "p",
          workdir: "/tmp",
          status: "completed",
          costUsd: 0,
          route: DEFAULT_ROUTE,
        },
        {
          sessionId: "legacy-route",
          harnessSessionId: "h-legacy-route",
          name: "legacy-route",
          prompt: "p",
          workdir: "/tmp",
          status: "completed",
          costUsd: 0,
        },
      ],
      actionTokens: [],
    });
    const now = 1700000000000;
    mkdirSync(`${indexPath}.legacy-${now}.json`);
    t.mock.method(Date, "now", () => now);
    writeFileSync(indexPath, originalPayload, "utf-8");

    const store = new SessionStore({
      indexPath,
      env: {},
    });

    assert.deepEqual(store.listPersistedSessions().map((session) => session.sessionId), ["valid-route"]);
    const saved = JSON.parse(readFileSync(indexPath, "utf-8"));
    assert.equal(saved.schemaVersion, STORE_SCHEMA_VERSION);
    assert.deepEqual(saved.sessions.map((session: { sessionId: string }) => session.sessionId), ["valid-route"]);
    assert.deepEqual(saved.actionTokens, []);
    assert.equal(readFileSync(`${indexPath}.legacy-${now}-1.json`, "utf-8"), originalPayload);
  });

  it("archives the whole store when unreadable rows cannot be backed up", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-invalid-no-backup-"));
    const indexPath = join(dir, "sessions.json");
    t.mock.method(sessionStoreStorageInternals, "backupSessionIndex", () => false);
    writeStore(indexPath, [
      { sessionId: "valid", harnessSessionId: "h-valid", name: "valid", prompt: "p", workdir: "/tmp", status: "completed", costUsd: 0 },
      { sessionId: "broken", name: "broken", prompt: "p", workdir: "/tmp", status: "completed", costUsd: 0 },
    ]);

    const store = new SessionStore({ indexPath, env: {} });

    assert.equal(store.listPersistedSessions().length, 0);
    assert.equal(readdirSync(dir).filter((name) => name.startsWith("sessions.json.legacy-")).length, 1);
  });

  it("backs up stores with unreadable action tokens and keeps valid sessions", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-invalid-token-archive-collision-"));
    const indexPath = join(dir, "sessions.json");
    const originalPayload = JSON.stringify({
      schemaVersion: STORE_SCHEMA_VERSION,
      sessions: [
        {
          sessionId: "valid-route",
          harnessSessionId: "h-valid-route",
          backendRef: { kind: "claude-code", conversationId: "thread-valid-route" },
          name: "valid-route",
          prompt: "p",
          workdir: "/tmp",
          status: "completed",
          costUsd: 0,
          route: DEFAULT_ROUTE,
        },
      ],
      actionTokens: [
        {
          id: "invalid-token",
          kind: "worktree-decide-later",
          sessionId: "valid-route",
        },
      ],
    });
    const now = 1700000000000;
    mkdirSync(`${indexPath}.legacy-${now}.json`);
    t.mock.method(Date, "now", () => now);
    writeFileSync(indexPath, originalPayload, "utf-8");

    const store = new SessionStore({
      indexPath,
      env: {},
    });

    assert.deepEqual(store.listPersistedSessions().map((session) => session.sessionId), ["valid-route"]);
    assert.equal(store.getActionToken("invalid-token"), undefined);
    const saved = JSON.parse(readFileSync(indexPath, "utf-8"));
    assert.equal(saved.schemaVersion, STORE_SCHEMA_VERSION);
    assert.deepEqual(saved.sessions.map((session: { sessionId: string }) => session.sessionId), ["valid-route"]);
    assert.deepEqual(saved.actionTokens, []);
    assert.equal(readFileSync(`${indexPath}.legacy-${now}-1.json`, "utf-8"), originalPayload);
  });

  it("backs up and drops worktree sessions that are missing worktreeBranch metadata", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-legacy-branch-"));
    const indexPath = join(dir, "sessions.json");
    writeFileSync(indexPath, JSON.stringify({
      schemaVersion: STORE_SCHEMA_VERSION,
      sessions: [{
      sessionId: "legacy-branch",
      harnessSessionId: "h-legacy-branch",
      name: "legacy-branch",
      prompt: "p",
      workdir: "/tmp/repo",
      status: "completed",
      costUsd: 0,
      route: DEFAULT_ROUTE,
      worktreePath: "/tmp/repo/.worktrees/legacy-branch",
      }],
      actionTokens: [],
    }), "utf-8");

    const store = new SessionStore({
      indexPath,
      env: {},
    });

    assert.equal(store.listPersistedSessions().length, 0);
    const archived = readdirSync(dir).filter((name) => name.startsWith("sessions.json.legacy-"));
    assert.equal(archived.length, 1);
  });
});

// =========================================================================
// New worktree fields persistence
// =========================================================================

describe("SessionStore new worktree lifecycle fields", () => {
  let indexPath: string;
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "store-test-"));
    indexPath = join(tmpDir, "sessions.json");
  });

  it("persists and reloads 'delegate' worktree strategy", () => {
    writeStore(indexPath, [{
      harnessSessionId: "h-delegate",
      name: "delegate-session",
      prompt: "p",
      workdir: "/tmp",
      status: "completed",
      lifecycle: "terminal",
      costUsd: 0,
      worktreeStrategy: "delegate",
    }]);

    const store = new SessionStore({ indexPath, env: {} });
    const persisted = store.getPersistedSession("h-delegate");
    assert.equal(persisted?.worktreeStrategy, "delegate");
  });

  it("persists and reloads worktreeBaseBranch", () => {
    writeStore(indexPath, [{
      harnessSessionId: "h-base",
      name: "base-session",
      prompt: "p",
      workdir: "/tmp",
      status: "completed",
      lifecycle: "terminal",
      costUsd: 0,
      worktreeBaseBranch: "develop",
    }]);

    const store = new SessionStore({ indexPath, env: {} });
    const persisted = store.getPersistedSession("h-base");
    assert.equal(persisted?.worktreeBaseBranch, "develop");
  });

  it("persists and reloads worktreeParentBranch", () => {
    writeStore(indexPath, [{
      harnessSessionId: "h-parent-branch",
      name: "parent-branch-session",
      prompt: "p",
      workdir: "/tmp",
      status: "completed",
      lifecycle: "terminal",
      costUsd: 0,
      worktreeParentBranch: "agent/existing-pr",
    }]);

    const store = new SessionStore({ indexPath, env: {} });
    const persisted = store.getPersistedSession("h-parent-branch");
    assert.equal(persisted?.worktreeParentBranch, "agent/existing-pr");
  });

  it("persists and reloads pendingWorktreeDecisionSince", () => {
    const ts = new Date().toISOString();
    writeStore(indexPath, [{
      harnessSessionId: "h-pending",
      name: "pending-session",
      prompt: "p",
      workdir: "/tmp",
      status: "completed",
      lifecycle: "awaiting_worktree_decision",
      worktreeState: "pending_decision",
      costUsd: 0,
      pendingWorktreeDecisionSince: ts,
    }]);

    const store = new SessionStore({ indexPath, env: {} });
    const persisted = store.getPersistedSession("h-pending");
    assert.equal(persisted?.pendingWorktreeDecisionSince, ts);
    assert.equal(persisted?.worktreeLifecycle?.state, "pending_decision");
  });

  it("persists and reloads planApproval", () => {
    writeStore(indexPath, [{
      harnessSessionId: "h-plan-approval",
      name: "plan-approval-session",
      prompt: "p",
      workdir: "/tmp",
      status: "completed",
      lifecycle: "terminal",
      costUsd: 0,
      planApproval: "approve",
    }]);

    const store = new SessionStore({ indexPath, env: {} });
    const persisted = store.getPersistedSession("h-plan-approval");
    assert.equal(persisted?.planApproval, "approve");
  });

  it("persists and reloads notification dedupe records", () => {
    const recordedAt = new Date().toISOString();
    writeStore(indexPath, [{
      harnessSessionId: "h-notification-dedupe",
      name: "notification-dedupe-session",
      prompt: "p",
      workdir: "/tmp",
      status: "completed",
      lifecycle: "terminal",
      costUsd: 0,
      notificationDedupe: [
        {
          key: "notification:key",
          status: "delivered",
          recordedAt,
          label: "plan-approval",
        },
        {
          key: "",
          status: "delivered",
          recordedAt,
        },
      ],
    }]);

    const store = new SessionStore({ indexPath, env: {} });
    const persisted = store.getPersistedSession("h-notification-dedupe");
    assert.deepEqual(persisted?.notificationDedupe, [{
      key: "notification:key",
      status: "delivered",
      recordedAt,
      label: "plan-approval",
    }]);
  });

  it("persists and reloads completion summary dedupe records", () => {
    const recordedAt = new Date().toISOString();
    writeStore(indexPath, [{
      harnessSessionId: "h-completion-summary-dedupe",
      name: "completion-summary-dedupe-session",
      prompt: "p",
      workdir: "/tmp",
      status: "completed",
      lifecycle: "terminal",
      costUsd: 0,
      completionSummaryDedupe: [
        {
          key: "route:key:outcome",
          linkedKeys: ["route:key:alias", "", "route:key:outcome", "route:key:alias"],
          recordedAt,
          label: "worktree-outcome",
          skipReason: "prior human-visible summary already delivered",
        },
        {
          key: "",
          recordedAt,
        },
      ],
    }]);

    const store = new SessionStore({ indexPath, env: {} });
    const persisted = store.getPersistedSession("h-completion-summary-dedupe");
    assert.deepEqual(persisted?.completionSummaryDedupe, [{
      key: "route:key:outcome",
      linkedKeys: ["route:key:alias"],
      recordedAt,
      label: "worktree-outcome",
      skipReason: "prior human-visible summary already delivered",
    }]);
  });

  it("persists and reloads deterministic approval/execution context separately from effective mode", () => {
    writeStore(indexPath, [{
      harnessSessionId: "h-approval-state",
      name: "approval-state-session",
      prompt: "p",
      workdir: "/tmp",
      status: "completed",
      lifecycle: "terminal",
      costUsd: 0,
      requestedPermissionMode: "plan",
      currentPermissionMode: "bypassPermissions",
      approvalExecutionState: "approved_then_implemented",
      planModeApproved: true,
    }]);

    const store = new SessionStore({ indexPath, env: {} });
    const persisted = store.getPersistedSession("h-approval-state");
    assert.equal(persisted?.requestedPermissionMode, "plan");
    assert.equal(persisted?.currentPermissionMode, "bypassPermissions");
    assert.equal(persisted?.approvalExecutionState, "approved_then_implemented");
    assert.equal(persisted?.planModeApproved, true);
  });

  it("persists and reloads worktreeDisposition", () => {
    writeStore(indexPath, [{
      harnessSessionId: "h-disp",
      name: "disp-session",
      prompt: "p",
      workdir: "/tmp",
      status: "completed",
      lifecycle: "terminal",
      costUsd: 0,
      worktreeDisposition: "pr-opened",
    }]);

    const store = new SessionStore({ indexPath, env: {} });
    const persisted = store.getPersistedSession("h-disp");
    assert.equal(persisted?.worktreeDisposition, "pr-opened");
    assert.equal(persisted?.worktreeLifecycle?.state, "pr_open");
  });

  it("normalizes merged worktreeDisposition to a resolved lifecycle", () => {
    writeStore(indexPath, [{
      harnessSessionId: "h-merged-disp",
      name: "merged-disp-session",
      prompt: "p",
      workdir: "/tmp",
      status: "completed",
      lifecycle: "terminal",
      costUsd: 0,
      worktreeDisposition: "merged",
      worktreeMergedAt: "2026-04-10T10:10:00.000Z",
    }]);

    const store = new SessionStore({ indexPath, env: {} });
    const persisted = store.getPersistedSession("h-merged-disp");
    assert.equal(persisted?.worktreeDisposition, "merged");
    assert.equal(persisted?.worktreeLifecycle?.state, "merged");
    assert.equal(persisted?.worktreeLifecycle?.resolvedAt, "2026-04-10T10:10:00.000Z");
  });

  it("normalizes persisted worktreeLifecycle objects", () => {
    const updatedAt = new Date().toISOString();
    writeStore(indexPath, [{
      harnessSessionId: "h-lifecycle",
      name: "lifecycle-session",
      prompt: "p",
      workdir: "/tmp",
      status: "completed",
      lifecycle: "terminal",
      costUsd: 0,
      worktreeLifecycle: {
        state: "released",
        updatedAt,
        resolvedAt: updatedAt,
        resolutionSource: "lifecycle_resolver",
        baseBranch: "main",
      },
    }]);

    const store = new SessionStore({ indexPath, env: {} });
    const persisted = store.getPersistedSession("h-lifecycle");
    assert.equal(persisted?.worktreeLifecycle?.state, "released");
    assert.equal(persisted?.worktreeLifecycle?.resolutionSource, "lifecycle_resolver");
    assert.equal(persisted?.worktreeLifecycle?.baseBranch, "main");
  });

  it("normalizes unknown worktreeDisposition to undefined", () => {
    writeStore(indexPath, [{
      harnessSessionId: "h-bad-disp",
      name: "bad-disp-session",
      prompt: "p",
      workdir: "/tmp",
      status: "completed",
      lifecycle: "terminal",
      costUsd: 0,
      worktreeDisposition: "unknown-value",
    }]);

    const store = new SessionStore({ indexPath, env: {} });
    const persisted = store.getPersistedSession("h-bad-disp");
    assert.equal(persisted?.worktreeDisposition, undefined);
  });
});

describe("SessionStore retention", () => {
  it("never evicts running rows, even when they alone exceed the cap", () => {
    const store = new SessionStore();
    store.persisted.clear();
    for (const [id, status, completedAt] of [["run-1", "running"], ["run-2", "running"], ["done", "completed", 100]] as const) {
      store.persisted.set(`thread-${id}`, {
        sessionId: id, harnessSessionId: `thread-${id}`, backendRef: { kind: "claude-code", conversationId: `thread-${id}` },
        name: id, prompt: "p", workdir: "/tmp", status, costUsd: 0, createdAt: 1, ...(completedAt ? { completedAt } : {}),
      } as any);
    }
    (store as any).saveIndex = () => {};

    const evicted = store.evictOldestPersisted(1).map((info) => info.sessionId);

    assert.deepEqual(evicted, ["done"]);
    assert.equal(store.persisted.size, 2);
  });

  it("evicts the oldest completed rows and keeps rows that have not completed", () => {
    const dir = mkdtempSync(join(tmpdir(), "openclaw-store-retention-"));
    try {
      const indexPath = join(dir, "sessions.json");
      const row = (id: string, status: SessionStatus, completedAt?: number) => ({
        sessionId: id,
        harnessSessionId: `thread-${id}`,
        backendRef: { kind: "claude-code", conversationId: `thread-${id}` },
        name: id,
        prompt: "p",
        workdir: "/tmp",
        status,
        costUsd: 0,
        createdAt: 1,
        ...(completedAt === undefined ? {} : { completedAt }),
      });
      writeStore(indexPath, [
        row("old", "completed", 100),
        row("mid", "completed", 200),
        row("new", "completed", 300),
        row("open", "running"),
      ]);
      const store = new SessionStore({ indexPath, env: {} });
      assert.equal(store.listPersistedSessions().length, 4);

      const evicted = store.evictOldestPersisted(2).map((info) => info.sessionId).sort();

      assert.deepEqual(evicted, ["mid", "old"]);
      assert.ok(store.getPersistedSession("open"), "a row without completedAt is not the oldest");
      assert.ok(store.getPersistedSession("new"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

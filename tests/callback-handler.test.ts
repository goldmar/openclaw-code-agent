import "./test-env";
import { setPluginRuntime } from "../src/runtime-store";
import { StatusCards } from "../src/status-card";
import { afterEach, beforeEach, describe, it } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reviewedTaskFixture } from "./task-outcome-fixture";
import assert from "node:assert/strict";
import { createCallbackHandler } from "../src/callback-handler";
import { SessionActionTokenStore } from "../src/session-action-token-store";
import { setAutoUpdateService, setSessionManager } from "../src/singletons";
import { setPluginConfig } from "../src/config";
import { createStubSession } from "./helpers";
import type { PluginInteractiveTelegramHandlerContext } from "../api";
import type { SessionManager } from "../src/session-manager";

const TELEGRAM_FORUM_TARGET = "-1001234567890";
const TELEGRAM_FORUM_THREAD_ID = "42";
const TELEGRAM_FORUM_SESSION_KEY = `agent:main:telegram:group:${TELEGRAM_FORUM_TARGET}:topic:${TELEGRAM_FORUM_THREAD_ID}`;

function createCtx(
  payload: string,
  channel: "telegram" | "discord" = "telegram",
  options: {
    telegramCallback?: Record<string, unknown>;
    authorized?: boolean;
    replyError?: Error;
    clearButtonsError?: Error;
    editButtonsError?: Error;
    editMessageError?: Error;
  } = {},
) {
  const replies: string[] = [];
  const replyButtons: unknown[] = [];
  const editedMessages: string[] = [];
  const events: string[] = [];
  let callbacksAcknowledged = 0;
  let buttonsCleared = 0;
  let buttonMarkupEdits = 0;
  let componentsCleared = 0;
  const ctx = channel === "telegram"
    ? {
        channel,
        accountId: "default",
        callbackId: "callback-1",
        conversationId: `${TELEGRAM_FORUM_TARGET}:topic:${TELEGRAM_FORUM_THREAD_ID}`,
        parentConversationId: TELEGRAM_FORUM_TARGET,
        senderId: "12345",
        senderUsername: "alice",
        threadId: Number(TELEGRAM_FORUM_THREAD_ID),
        isGroup: true,
        isForum: true,
        auth: { isAuthorizedSender: options.authorized ?? true },
        callback: {
          data: `code-agent:${payload}`,
          namespace: "code-agent",
          payload,
          messageId: 99,
          chatId: TELEGRAM_FORUM_TARGET,
          messageText: "Release monitor plan offer",
          ...options.telegramCallback,
        },
        respond: {
          acknowledge: async () => { callbacksAcknowledged++; events.push("acknowledge"); },
          reply: async ({ text, buttons }: { text: string; buttons?: unknown[] }) => {
            if (options.replyError) throw options.replyError;
            replies.push(text);
            if (buttons) replyButtons.push(buttons);
            events.push("reply");
          },
          clearButtons: async () => {
            buttonsCleared++;
            events.push("clearButtons");
            if (options.clearButtonsError) throw options.clearButtonsError;
          },
          editButtons: async () => {
            buttonMarkupEdits++;
            events.push("editButtons");
            if (options.editButtonsError) throw options.editButtonsError;
          },
          editMessage: async ({ text }: { text: string }) => {
            events.push("editMessage");
            if (options.editMessageError) throw options.editMessageError;
            editedMessages.push(text);
          },
        },
      }
    : {
        channel,
        auth: { isAuthorizedSender: options.authorized ?? true },
        interaction: { payload },
        respond: {
          acknowledge: async () => { callbacksAcknowledged++; events.push("acknowledge"); },
          reply: async ({ text }: { text: string }) => { replies.push(text); events.push("reply"); },
          followUp: async ({ text }: { text: string }) => { replies.push(text); events.push("followUp"); },
          editMessage: async ({ text }: { text?: string }) => {
            if (typeof text === "string") editedMessages.push(text);
            events.push("editMessage");
          },
          clearComponents: async ({ text }: { text?: string } = {}) => {
            componentsCleared++;
            if (typeof text === "string") editedMessages.push(text);
            events.push("clearComponents");
          },
        },
      };
  return {
    ctx,
    replies,
    replyButtons,
    editedMessages,
    get buttonsCleared() {
      return buttonsCleared;
    },
    get callbacksAcknowledged() {
      return callbacksAcknowledged;
    },
    get buttonMarkupEdits() {
      return buttonMarkupEdits;
    },
    get componentsCleared() {
      return componentsCleared;
    },
    events,
  };
}

/** `outcomeNotified`: the tool posted its own outcome notice (the default for a success). */
function createToolResult(text: string, success: boolean, outcomeNotified = success) {
  return {
    content: [{ type: "text", text }],
    meta: { success, outcomeNotified },
  };
}

const reviewedCallbackRoots: string[] = [];

/** Explicit completed-task setup for callback behavior tests; other tests keep
 * their missing/invalid evidence and never receive a default success report. */
function setReviewedWorktreeSessionManager(manager: Record<string, unknown>): void {
  const workdir = mkdtempSync(join(tmpdir(), "oca-reviewed-callback-"));
  reviewedCallbackRoots.push(workdir);
  const git = (...args: string[]) => execFileSync("git", ["-C", workdir, ...args], { stdio: "ignore" });
  git("init", "-b", "main");
  git("config", "user.name", "Fixture User");
  git("config", "user.email", "fixture@example.com");
  writeFileSync(join(workdir, "task.txt"), "reviewed fixture task\n");
  git("add", "task.txt");
  git("commit", "-m", "reviewed callback task");
  const reviewed = reviewedTaskFixture({ status: "completed", createdAt: 1, workdir });
  for (const key of ["resolve", "getPersistedSession"] as const) {
    const original = manager[key] as ((...args: unknown[]) => Record<string, unknown> | undefined) | undefined;
    manager[key] = (...args: unknown[]) => {
      const selected = original?.(...args);
      return selected ? { ...reviewed, ...selected, taskOutcome: reviewed.taskOutcome } : undefined;
    };
  }
  for (const key of ["getActionToken", "consumeActionToken"] as const) {
    const original = manager[key] as ((...args: unknown[]) => Record<string, unknown> | undefined) | undefined;
    manager[key] = (...args: unknown[]) => {
      const selected = original?.(...args);
      return selected ? { ...selected, worktreeDecisionCycle: reviewed.startedAt } : undefined;
    };
  }
  // This boundary intentionally supplies only methods exercised by callbacks.
  setSessionManager(manager as unknown as SessionManager);
}

describe("createCallbackHandler()", () => {
  beforeEach(() => {
    setPluginRuntime({}, { agents: { defaults: { userTimezone: "America/Los_Angeles" } } });
    setSessionManager(null);
    setAutoUpdateService(null);
  });

  afterEach(() => {
    for (const root of reviewedCallbackRoots.splice(0)) rmSync(root, { recursive: true, force: true });
    setPluginRuntime(undefined);
    delete process.env.OPENCLAW_CODE_AGENT_BUTTON_DIAGNOSTICS;
    setAutoUpdateService(null);
  });

  it("runs plugin update confirmation without restarting the Gateway", async () => {
    const calls: string[] = [];
    setAutoUpdateService({
      installConfirmed: async () => {
        calls.push("install");
        return "updated; restart prompt sent";
      },
      restartConfirmed: async () => {
        calls.push("restart");
        return "restarted";
      },
      dismiss: () => "dismissed",
    } as any);
    setSessionManager({
      getActionToken: () => ({
        sessionId: "plugin:auto-update",
        kind: "plugin-update-install",
        pluginUpdateVersion: "4.6.1",
      }),
      consumeActionToken: () => ({
        sessionId: "plugin:auto-update",
        kind: "plugin-update-install",
        pluginUpdateVersion: "4.6.1",
      }),
      resolve: (): undefined => undefined,
      getPersistedSession: (): undefined => undefined,
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("token-update");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.deepEqual(calls, ["install"]);
    assert.match(state.replies[0] ?? "", /restart prompt sent/);
  });

  it("reports a disabled self-updater for update buttons when autoUpdate is false", async () => {
    setPluginConfig({ autoUpdate: false });
    try {
      for (const kind of ["plugin-update-install", "plugin-update-restart"] as const) {
        setSessionManager({
          getActionToken: () => ({ sessionId: "plugin:auto-update", kind, pluginUpdateVersion: "5.0.1" }),
          consumeActionToken: () => ({ sessionId: "plugin:auto-update", kind, pluginUpdateVersion: "5.0.1" }),
          resolve: (): undefined => undefined,
          getPersistedSession: (): undefined => undefined,
        } as any);
        const state = createCtx(`token-${kind}`);
        const result = await createCallbackHandler().handler(state.ctx as any);

        assert.deepEqual(result, { handled: true });
        assert.match(state.replies.at(-1) ?? "", /self-update is disabled \(plugin config `autoUpdate: false`\)/);
      }
    } finally {
      setPluginConfig({});
    }
  });

  it("visibly rejects a stale Telegram callback even when control cleanup fails", async (t) => {
    t.mock.method(console, "warn", (() => {}) as typeof console.warn);
    setSessionManager({
      getActionToken: (): undefined => undefined,
    } as any);

    const state = createCtx("expired-token", "telegram", {
      clearButtonsError: new Error("Telegram cleanup unavailable"),
    });
    const result = await createCallbackHandler().handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(state.callbacksAcknowledged, 1);
    assert.equal(state.replies[0], "⚠️ This button has expired or was already used.");
  });

  it("finishes rejecting a stale callback when its visible response cannot be delivered", async (t) => {
    const warnings: string[] = [];
    t.mock.method(console, "warn", ((message?: unknown) => {
      warnings.push(String(message));
    }) as typeof console.warn);
    setSessionManager({
      getActionToken: (): undefined => undefined,
    } as any);

    const state = createCtx("expired-token", "telegram", {
      replyError: new Error("Telegram reply unavailable"),
    });
    const result = await createCallbackHandler().handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.match(warnings.join("\n"), /Failed to report stale callback: Telegram reply unavailable/);
  });

  it("visibly rejects a raced Telegram update approval without running it", async () => {
    let installs = 0;
    setAutoUpdateService({
      installConfirmed: async () => {
        installs++;
        return "updated";
      },
    } as any);
    setSessionManager({
      getActionToken: () => ({
        sessionId: "plugin:auto-update",
        kind: "plugin-update-install",
        pluginUpdateVersion: "4.6.1",
      }),
      consumeActionToken: (): undefined => undefined,
      resolve: (): undefined => undefined,
      getPersistedSession: (): undefined => undefined,
    } as any);

    const state = createCtx("raced-update-token");
    const result = await createCallbackHandler().handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(installs, 0);
    assert.equal(state.replies[0], "⚠️ This button has expired or was already used.");
  });

  it("runs the plugin update from a Telegram callback payload and emits action diagnostics", async (t) => {
    process.env.OPENCLAW_CODE_AGENT_BUTTON_DIAGNOSTICS = "1";
    const logs: string[] = [];
    t.mock.method(console, "info", ((message?: unknown) => { logs.push(String(message)); }) as typeof console.info);
    let installs = 0;
    setAutoUpdateService({
      installConfirmed: async () => {
        installs++;
        return "OpenClaw Code Agent 4.6.1 installation was verified.";
      },
    } as any);
    setSessionManager({
      getActionToken: () => ({
        id: "native-update-token",
        sessionId: "plugin:auto-update",
        kind: "plugin-update-install",
        pluginUpdateVersion: "4.6.1",
      }),
      consumeActionToken: () => ({
        id: "native-update-token",
        sessionId: "plugin:auto-update",
        kind: "plugin-update-install",
        pluginUpdateVersion: "4.6.1",
      }),
      resolve: (): undefined => undefined,
      getPersistedSession: (): undefined => undefined,
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("native-update-token");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(installs, 1);
    assert.equal(state.callbacksAcknowledged, 1);
    assert.match(state.replies[0] ?? "", /installation was verified/);
    const joined = logs.join("\n");
    assert.match(joined, /"event":"callback_received"/);
    assert.match(joined, /"event":"callback_update_action_started"/);
    assert.match(joined, /"event":"callback_update_action_completed"/);
    assert.doesNotMatch(joined, /native-update-token/);
  });

  it("starts an approved update even when Telegram button cleanup throws", async (t) => {
    const warnings: string[] = [];
    t.mock.method(console, "warn", ((message?: unknown) => { warnings.push(String(message)); }) as typeof console.warn);
    let installs = 0;
    let consumes = 0;
    setAutoUpdateService({
      installConfirmed: async () => {
        installs++;
        return "OCA 4.6.1 installation was verified.";
      },
    } as any);
    setSessionManager({
      getActionToken: () => ({
        id: "cleanup-failure-token",
        sessionId: "plugin:auto-update",
        kind: "plugin-update-install",
        pluginUpdateVersion: "4.6.1",
      }),
      consumeActionToken: () => {
        consumes++;
        return {
          id: "cleanup-failure-token",
          sessionId: "plugin:auto-update",
          kind: "plugin-update-install",
          pluginUpdateVersion: "4.6.1",
        };
      },
      resolve: (): undefined => undefined,
      getPersistedSession: (): undefined => undefined,
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("cleanup-failure-token", "telegram", {
      clearButtonsError: new Error("Telegram cleanup unavailable"),
    });
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(consumes, 1);
    assert.equal(installs, 1);
    assert.match(state.replies[0] ?? "", /installation was verified/);
    assert.match(warnings.join("\n"), /continuing approved action/);
  });

  it("sends a normal-message update result when editing the original Telegram message fails", async () => {
    let installs = 0;
    setAutoUpdateService({
      installConfirmed: async () => {
        installs++;
        return "OCA 4.6.1 installation was verified.";
      },
    } as any);
    setSessionManager({
      getActionToken: () => ({
        id: "edit-failure-token",
        sessionId: "plugin:auto-update",
        kind: "plugin-update-install",
        pluginUpdateVersion: "4.6.1",
      }),
      consumeActionToken: () => ({
        id: "edit-failure-token",
        sessionId: "plugin:auto-update",
        kind: "plugin-update-install",
        pluginUpdateVersion: "4.6.1",
      }),
      resolve: (): undefined => undefined,
      getPersistedSession: (): undefined => undefined,
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("edit-failure-token", "telegram", {
      editButtonsError: new Error("Telegram markup edit unavailable"),
      editMessageError: new Error("Telegram message edit unavailable"),
    });
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(installs, 1);
    assert.deepEqual(state.editedMessages, []);
    assert.match(state.replies[0] ?? "", /installation was verified/);
  });

  it("reports an installer failure after Telegram cleanup fails", async (t) => {
    t.mock.method(console, "warn", (() => {}) as typeof console.warn);
    setAutoUpdateService({
      installConfirmed: async () => {
        throw new Error("package install exited 1");
      },
    } as any);
    setSessionManager({
      getActionToken: () => ({
        id: "install-failure-token",
        sessionId: "plugin:auto-update",
        kind: "plugin-update-install",
        pluginUpdateVersion: "4.6.1",
      }),
      consumeActionToken: () => ({
        id: "install-failure-token",
        sessionId: "plugin:auto-update",
        kind: "plugin-update-install",
        pluginUpdateVersion: "4.6.1",
      }),
      resolve: (): undefined => undefined,
      getPersistedSession: (): undefined => undefined,
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("install-failure-token", "telegram", {
      clearButtonsError: new Error("Telegram cleanup unavailable"),
    });
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.match(state.replies[0] ?? "", /^❌ Code Agent update failed: package install exited 1/);
  });

  it("does not relabel a verified install as failed when its Telegram confirmation reply fails", async (t) => {
    process.env.OPENCLAW_CODE_AGENT_BUTTON_DIAGNOSTICS = "1";
    const logs: string[] = [];
    const warnings: string[] = [];
    t.mock.method(console, "info", ((message?: unknown) => { logs.push(String(message)); }) as typeof console.info);
    t.mock.method(console, "warn", ((message?: unknown) => { warnings.push(String(message)); }) as typeof console.warn);
    setAutoUpdateService({
      installConfirmed: async () => "OpenClaw Code Agent 4.6.1 installation was verified.",
    } as any);
    setSessionManager({
      getActionToken: () => ({
        id: "reply-failure-token",
        sessionId: "plugin:auto-update",
        kind: "plugin-update-install",
        pluginUpdateVersion: "4.6.1",
      }),
      consumeActionToken: () => ({
        id: "reply-failure-token",
        sessionId: "plugin:auto-update",
        kind: "plugin-update-install",
        pluginUpdateVersion: "4.6.1",
      }),
      resolve: (): undefined => undefined,
      getPersistedSession: (): undefined => undefined,
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("reply-failure-token", "telegram", {
      replyError: new Error("Telegram message unavailable"),
    });
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    const joined = logs.join("\n");
    assert.match(joined, /"event":"callback_update_action_completed"/);
    assert.match(joined, /"event":"callback_update_confirmation_failed"/);
    assert.doesNotMatch(joined, /"event":"callback_update_action_failed"/);
    assert.match(warnings.join("\n"), /update succeeded, but the confirmation reply failed/);
  });

  it("restarts the Gateway only from explicit plugin restart confirmation", async () => {
    const calls: string[] = [];
    setAutoUpdateService({
      installConfirmed: async () => {
        calls.push("install");
        return "updated";
      },
      restartConfirmed: async () => {
        calls.push("restart");
        return "Gateway restart requested for OpenClaw Code Agent 4.6.1.";
      },
      dismiss: () => "dismissed",
    } as any);
    setSessionManager({
      getActionToken: () => ({
        sessionId: "plugin:auto-update",
        kind: "plugin-update-restart",
        pluginUpdateVersion: "4.6.1",
      }),
      consumeActionToken: () => ({
        sessionId: "plugin:auto-update",
        kind: "plugin-update-restart",
        pluginUpdateVersion: "4.6.1",
      }),
      resolve: (): undefined => undefined,
      getPersistedSession: (): undefined => undefined,
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("token-restart");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.deepEqual(calls, ["restart"]);
    assert.match(state.replies[0] ?? "", /Gateway restart requested/);
  });

  it("records remind-later update callbacks without update or restart commands", async () => {
    const calls: string[] = [];
    setAutoUpdateService({
      installConfirmed: async () => {
        calls.push("install");
        return "updated";
      },
      restartConfirmed: async () => {
        calls.push("restart");
        return "restarted";
      },
      remindLater: () => {
        calls.push("remind-later");
        return "Will remind later about OpenClaw Code Agent 4.6.1 update reminder.";
      },
      dismiss: () => "dismissed",
    } as any);
    setSessionManager({
      getActionToken: () => ({
        sessionId: "plugin:auto-update",
        kind: "plugin-update-remind-later",
        pluginUpdateVersion: "4.6.1",
      }),
      consumeActionToken: () => ({
        sessionId: "plugin:auto-update",
        kind: "plugin-update-remind-later",
        pluginUpdateVersion: "4.6.1",
      }),
      resolve: (): undefined => undefined,
      getPersistedSession: (): undefined => undefined,
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("token-remind-later");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.deepEqual(calls, ["remind-later"]);
    assert.match(state.replies[0] ?? "", /remind later/i);
  });

  it("answers a goal verifier button with the standard line while the goal controller is not running", async () => {
    const token = { id: "token-goal", sessionId: "goal-1", kind: "goal-verifiers-confirm" };
    setSessionManager({
      getActionToken: () => token,
      consumeActionToken: () => token,
      getPersistedSession: (): undefined => undefined,
    } as any);

    const state = createCtx("token-goal");
    const result = await createCallbackHandler().handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.deepEqual(state.replies, ["⚠️ The code agent is not running right now. Try again in a moment."]);
  });

  it("surfaces PR URLs through explicit view-pr actions", async () => {
    setSessionManager({
      getActionToken: () => ({
        sessionId: "sess-1",
        kind: "worktree-view-pr",
        targetUrl: "https://github.com/example/repo/pull/123",
      }),
      consumeActionToken: () => ({
        sessionId: "sess-1",
        kind: "worktree-view-pr",
        targetUrl: "https://github.com/example/repo/pull/123",
      }),
      getPersistedSession: () => ({ name: "pr-session", worktreePrUrl: "https://github.com/example/repo/pull/123" }),
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("token-1");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    // A legacy View PR callback is read-only: the other buttons stay (N47).
    assert.equal(state.buttonsCleared, 0);
    assert.equal(state.replies[0], "ℹ️ [pr-session] PR: https://github.com/example/repo/pull/123");
  });

  it("emits callback diagnostics without logging full token payloads", async (t) => {
    process.env.OPENCLAW_CODE_AGENT_BUTTON_DIAGNOSTICS = "1";
    const logs: string[] = [];
    t.mock.method(console, "info", ((message?: unknown) => {
      logs.push(String(message));
    }) as typeof console.info);
    setSessionManager({
      getActionToken: () => ({
        sessionId: "sess-1",
        kind: "plan-reject",
        planDecisionVersion: 7,
      }),
      consumeActionToken: () => ({
        sessionId: "sess-1",
        kind: "plan-reject",
        planDecisionVersion: 7,
      }),
      resolve: () => ({
        id: "sess-1",
        name: "diagnostic-session",
        pendingPlanApproval: true,
        planDecisionVersion: 7,
        actionablePlanDecisionVersion: 7,
      }),
      clearPlanDecisionTokens: () => {},
      kill: () => true,
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("code-agent:secret-callback-token");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    const joined = logs.join("\n");
    assert.match(joined, /"event":"callback_handler_registered"/);
    assert.match(joined, /"event":"callback_received"/);
    assert.match(joined, /"event":"callback_token_lookup_completed"/);
    assert.match(joined, /"event":"callback_token_consume_completed"/);
    assert.match(joined, /"tokenHash":"[a-f0-9]{12}"/);
    assert.doesNotMatch(joined, /secret-callback-token/);
  });

  it("approves pending plans through executeRespond", async () => {
    let switchedTo: string | undefined;
    const session = createStubSession({
      pendingPlanApproval: true,
      actionablePlanDecisionVersion: 1,
      sendMessage: async () => {},
      switchPermissionMode: (mode: string) => { switchedTo = mode; },
    });

    setSessionManager({
      getActionToken: () => ({ sessionId: "test-id", kind: "plan-approve" }),
      consumeActionToken: () => ({ sessionId: "test-id", kind: "plan-approve" }),
      resolve: () => session,
      getPersistedSession: (): undefined => undefined,
      notifySession: () => {},
      clearPlanDecisionTokens: () => {},
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("token-approve");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(state.callbacksAcknowledged, 1);
    assert.deepEqual(state.events.slice(0, 3), ["acknowledge", "editButtons", "clearButtons"]);
    assert.equal(switchedTo, "bypassPermissions");
    assert.deepEqual(state.replies, ["👍 [test-session] Plan approved"]);
  });

  for (const failed of [false, true]) {
    it(`preserves the plan and ${failed ? "falls back when its edit fails" : "appends an approval footer"}`, async () => {
      const session = createStubSession({ pendingPlanApproval: true, actionablePlanDecisionVersion: 1,
        sendMessage: async () => {}, switchPermissionMode: () => {} });
      const cards = new StatusCards(() => new Date("2026-10-31T16:40:00Z"));
      const token = { sessionId: "test-id", kind: "plan-approve", planDecisionVersion: 1 };
      setSessionManager({ getActionToken: () => token, consumeActionToken: () => token,
        resolve: () => session, getPersistedSession: (): undefined => undefined,
        registerStatusCard: (ref: string, edit: (text: string) => Promise<void>, text: string, identity: any) => { cards.register(ref, edit, text, identity); },
        updateStatusCard: (ref: string, version: number) => cards.approve(ref, version),
        notifySession: () => assert.fail("callback owns its confirmation"), clearPlanDecisionTokens: () => {} } as any);
      const plan = "📋 [test] Plan v1 ready for approval\n\nKeep this reviewed plan.";
      const state = createCtx("token-approve", "telegram", { telegramCallback: { messageText: plan },
        ...(failed ? { editMessageError: new Error("deleted message") } : {}) });
      await createCallbackHandler().handler(state.ctx as any);
      if (failed) {
        assert.equal(state.replies.length, 1);
        assert.match(state.replies[0], /👍 .*Plan approved/);
      } else {
        assert.deepEqual(state.editedMessages, [plan + "\n\n👍 Approved 2026-10-31 09:40 PDT"]);
        assert.deepEqual(state.replies, []);
      }
    });
  }

  it("acknowledges and clears Telegram plan approval buttons before agent work", async () => {
    const events: string[] = [];
    const session = createStubSession({
      pendingPlanApproval: true,
      actionablePlanDecisionVersion: 1,
      sendMessage: async () => { events.push("sendMessage"); },
      switchPermissionMode: () => { events.push("switchPermissionMode"); },
    });

    setSessionManager({
      getActionToken: () => {
        events.push("getActionToken");
        return { sessionId: "test-id", kind: "plan-approve" };
      },
      consumeActionToken: () => {
        events.push("consumeActionToken");
        return { sessionId: "test-id", kind: "plan-approve" };
      },
      resolve: () => session,
      getPersistedSession: (): undefined => undefined,
      notifySession: () => { events.push("notifySession"); },
      clearPlanDecisionTokens: () => { events.push("clearPlanDecisionTokens"); },
    } as any);

    const replies: string[] = [];
    const ctx = {
      channel: "telegram" as const,
      auth: { isAuthorizedSender: true },
      callback: { payload: "token-approve" },
      respond: {
        acknowledge: async () => { events.push("acknowledge"); },
        clearButtons: async () => { events.push("clearButtons"); },
        reply: async ({ text }: { text: string }) => { replies.push(text); events.push("reply"); },
      },
    };

    const handler = createCallbackHandler();
    const result = await handler.handler(ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.deepEqual(events.slice(0, 2), ["acknowledge", "getActionToken"]);
    assert.ok(events.indexOf("clearButtons") < events.indexOf("switchPermissionMode"));
    assert.ok(events.indexOf("clearButtons") < events.indexOf("sendMessage"));
    assert.ok(events.indexOf("sendMessage") < events.indexOf("consumeActionToken"));
    assert.deepEqual(replies, ["👍 [test-session] Plan approved"]);
  });

  it("markup-clears Telegram plan approval buttons before blocking approval work finishes", async () => {
    let releaseSend: (() => void) | undefined;
    const sendMayFinish = new Promise<void>((resolve) => { releaseSend = resolve; });
    let sendStarted: (() => void) | undefined;
    const sendHasStarted = new Promise<void>((resolve) => { sendStarted = resolve; });
    const session = createStubSession({
      pendingPlanApproval: true,
      approvalState: "pending",
      planDecisionVersion: 1,
      actionablePlanDecisionVersion: 1,
      sendMessage: async () => {
        sendStarted?.();
        await sendMayFinish;
      },
      switchPermissionMode: () => {},
    });

    setSessionManager({
      getActionToken: () => ({
        sessionId: "test-id",
        kind: "plan-approve",
        planDecisionVersion: 1,
      }),
      consumeActionToken: () => ({
        sessionId: "test-id",
        kind: "plan-approve",
        planDecisionVersion: 1,
      }),
      resolve: () => session,
      getPersistedSession: (): undefined => undefined,
      notifySession: () => {},
      clearPlanDecisionTokens: () => {},
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("token-approve");
    const resultPromise = handler.handler(state.ctx as any);
    await sendHasStarted;

    assert.deepEqual(state.events.slice(0, 3), ["acknowledge", "editButtons", "clearButtons"]);
    assert.equal(state.buttonMarkupEdits, 1);
    assert.equal(state.buttonsCleared, 1);
    assert.deepEqual(state.replies, []);

    releaseSend?.();
    assert.deepEqual(await resultPromise, { handled: true });
  });

  it("continues Telegram plan approval when markup cleanup is already applied", async () => {
    const events: string[] = [];
    const session = createStubSession({
      pendingPlanApproval: true,
      approvalState: "pending",
      planDecisionVersion: 1,
      actionablePlanDecisionVersion: 1,
      sendMessage: async () => { events.push("sendMessage"); },
      switchPermissionMode: () => { events.push("switchPermissionMode"); },
    });

    setSessionManager({
      getActionToken: () => {
        events.push("getActionToken");
        return {
          sessionId: "test-id",
          kind: "plan-approve",
          planDecisionVersion: 1,
        };
      },
      consumeActionToken: () => {
        events.push("consumeActionToken");
        return {
          sessionId: "test-id",
          kind: "plan-approve",
          planDecisionVersion: 1,
        };
      },
      resolve: () => session,
      getPersistedSession: (): undefined => undefined,
      notifySession: () => { events.push("notifySession"); },
      clearPlanDecisionTokens: () => { events.push("clearPlanDecisionTokens"); },
    } as any);

    const replies: string[] = [];
    const ctx = {
      channel: "telegram" as const,
      auth: { isAuthorizedSender: true },
      callback: {
        data: "code-agent:token-approve",
        namespace: "code-agent",
        payload: "token-approve",
        messageText: "Plan approval prompt",
      },
      respond: {
        acknowledge: async () => { events.push("acknowledge"); },
        editButtons: async () => {
          events.push("editButtons");
          throw new Error("GrammyError: 400 Bad Request: message is not modified");
        },
        clearButtons: async () => {
          events.push("clearButtons");
          throw new Error("GrammyError: 400 Bad Request: message is not modified");
        },
        reply: async ({ text }: { text: string }) => { replies.push(text); events.push("reply"); },
      },
    };

    const handler = createCallbackHandler();
    const result = await handler.handler(ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.deepEqual(replies, ["👍 [test-session] Plan approved"]);
    assert.ok(events.indexOf("editButtons") < events.indexOf("switchPermissionMode"));
    assert.ok(events.indexOf("clearButtons") < events.indexOf("switchPermissionMode"));
    assert.ok(events.indexOf("switchPermissionMode") < events.indexOf("sendMessage"));
    assert.ok(events.indexOf("sendMessage") < events.indexOf("consumeActionToken"));
  });

  it("continues Telegram plan approval when structured markup cleanup reports no change", async () => {
    const events: string[] = [];
    const session = createStubSession({
      pendingPlanApproval: true,
      approvalState: "pending",
      planDecisionVersion: 1,
      actionablePlanDecisionVersion: 1,
      sendMessage: async () => { events.push("sendMessage"); },
      switchPermissionMode: () => { events.push("switchPermissionMode"); },
    });

    setSessionManager({
      getActionToken: () => {
        events.push("getActionToken");
        return {
          sessionId: "test-id",
          kind: "plan-approve",
          planDecisionVersion: 1,
        };
      },
      consumeActionToken: () => {
        events.push("consumeActionToken");
        return {
          sessionId: "test-id",
          kind: "plan-approve",
          planDecisionVersion: 1,
        };
      },
      resolve: () => session,
      getPersistedSession: (): undefined => undefined,
      notifySession: () => { events.push("notifySession"); },
      clearPlanDecisionTokens: () => { events.push("clearPlanDecisionTokens"); },
    } as any);

    const replies: string[] = [];
    const telegramNoChange = {
      error_code: 400,
      response: {
        description: "Bad Request: message is not modified: specified new message content and reply markup are exactly the same",
      },
    };
    const ctx = {
      channel: "telegram" as const,
      auth: { isAuthorizedSender: true },
      callback: {
        data: "code-agent:token-approve",
        namespace: "code-agent",
        payload: "token-approve",
        messageText: "Plan approval prompt",
      },
      respond: {
        acknowledge: async () => { events.push("acknowledge"); },
        editButtons: async () => {
          events.push("editButtons");
          throw telegramNoChange;
        },
        clearButtons: async () => {
          events.push("clearButtons");
          throw telegramNoChange;
        },
        reply: async ({ text }: { text: string }) => { replies.push(text); events.push("reply"); },
      },
    };

    const handler = createCallbackHandler();
    const result = await handler.handler(ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.deepEqual(replies, ["👍 [test-session] Plan approved"]);
    assert.ok(events.indexOf("editButtons") < events.indexOf("switchPermissionMode"));
    assert.ok(events.indexOf("clearButtons") < events.indexOf("switchPermissionMode"));
    assert.ok(events.indexOf("switchPermissionMode") < events.indexOf("sendMessage"));
    assert.ok(events.indexOf("sendMessage") < events.indexOf("consumeActionToken"));
  });

  it("does not consume plan approval tokens when approval fails before applying", async () => {
    let consumed = 0;
    const tokens = [
      {
        id: "approve-token",
        sessionId: "test-id",
        kind: "plan-approve" as const,
        label: "Approve",
        planDecisionVersion: 1,
        createdAt: Date.now(),
      },
      {
        id: "revise-token",
        sessionId: "test-id",
        kind: "plan-request-changes" as const,
        label: "Revise",
        planDecisionVersion: 1,
        createdAt: Date.now(),
      },
      {
        id: "reject-token",
        sessionId: "test-id",
        kind: "plan-reject" as const,
        label: "Reject",
        planDecisionVersion: 1,
        createdAt: Date.now(),
      },
    ];
    const session = createStubSession({
      pendingPlanApproval: true,
      approvalState: "pending",
      planDecisionVersion: 1,
      actionablePlanDecisionVersion: 1,
      sendMessage: async () => {
        throw new Error("backend unavailable");
      },
      switchPermissionMode: () => {},
    });

    setSessionManager({
      getActionToken: () => tokens[0],
      consumeActionToken: () => {
        consumed++;
        return tokens[0];
      },
      listActiveActionTokens: (kind: string) => tokens.filter((token) => token.kind === kind),
      resolve: () => session,
      getPersistedSession: (): undefined => undefined,
      notifySession: () => {},
      clearPlanDecisionTokens: () => {},
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("token-approve");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(consumed, 0);
    assert.equal(state.buttonMarkupEdits, 1);
    assert.equal(state.buttonsCleared, 1);
    assert.match(state.replies[0], /backend unavailable/);
    assert.match(state.replies[0], /Approval is still pending/);
    assert.deepEqual(state.replyButtons[0], [[
      { label: "Approve", callbackData: "code-agent:approve-token", style: "primary" },
      { label: "Revise", callbackData: "code-agent:revise-token", style: "secondary" },
      { label: "Reject", callbackData: "code-agent:reject-token", style: "danger" },
    ]]);
  });

  it("consumes a retried plan approval token from the callback payload", async () => {
    const session = createStubSession({
      pendingPlanApproval: true,
      approvalState: "pending",
      planDecisionVersion: 1,
      actionablePlanDecisionVersion: 1,
      sendMessage: async (message: string) => {
        session.approvalState = "approved";
        session.pendingPlanApproval = false;
        session.actionablePlanDecisionVersion = undefined;
        assert.equal(message, "Approved. Go ahead.");
      },
      switchPermissionMode: (mode: string) => {
        session.currentPermissionMode = mode;
      },
    });
    const token = {
      id: "approve-token",
      sessionId: "test-id",
      kind: "plan-approve" as const,
      label: "Approve",
      planDecisionVersion: 1,
      createdAt: Date.now(),
    };
    let consumed = 0;

    setSessionManager({
      getActionToken: (tokenId: string) => tokenId === token.id ? token : undefined,
      consumeActionToken: (tokenId: string) => {
        assert.equal(tokenId, token.id);
        consumed++;
        return token;
      },
      resolve: () => session,
      getPersistedSession: (): undefined => undefined,
      notifySession: () => {},
      clearPlanDecisionTokens: () => {},
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("approve-token");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(consumed, 1);
    assert.equal(state.buttonMarkupEdits, 1);
    assert.equal(state.buttonsCleared, 1);
    assert.deepEqual(state.replies, ["👍 [test-session] Plan approved"]);
  });

  it("consumes and clears plan approval tokens when an approval error follows applied state", async () => {
    let consumed = 0;
    const session = createStubSession({
      pendingPlanApproval: true,
      approvalState: "pending",
      planDecisionVersion: 1,
      actionablePlanDecisionVersion: 1,
      sendMessage: async () => {
        session.pendingPlanApproval = false;
        session.approvalState = "approved";
        session.actionablePlanDecisionVersion = undefined;
        throw new Error("stream failed after approval");
      },
      switchPermissionMode: (mode: string) => {
        session.currentPermissionMode = mode;
      },
    });

    setSessionManager({
      getActionToken: () => ({
        sessionId: "test-id",
        kind: "plan-approve",
        planDecisionVersion: 1,
      }),
      consumeActionToken: () => {
        consumed++;
        return {
          sessionId: "test-id",
          kind: "plan-approve",
          planDecisionVersion: 1,
        };
      },
      resolve: () => session,
      getPersistedSession: (): undefined => undefined,
      notifySession: () => {},
      clearPlanDecisionTokens: () => {},
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("token-approve");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(consumed, 1);
    assert.equal(state.buttonsCleared, 1);
    assert.match(state.replies[0], /stream failed after approval/);
  });

  it("reports duplicate plan approval clicks as an idempotent applied approval", async () => {
    let consumed = false;
    const token = {
      sessionId: "test-id",
      kind: "plan-approve" as const,
      planDecisionVersion: 1,
    };
    const session = createStubSession({
      pendingPlanApproval: true,
      approvalState: "pending",
      planDecisionVersion: 1,
      actionablePlanDecisionVersion: 1,
      sendMessage: async () => {
        session.pendingPlanApproval = false;
        session.approvalState = "approved";
        session.planDecisionVersion = 2;
        session.actionablePlanDecisionVersion = undefined;
      },
      switchPermissionMode: (mode: string) => {
        session.currentPermissionMode = mode;
      },
    });

    setSessionManager({
      getActionToken: () => consumed ? { ...token, consumedAt: Date.now() } : token,
      consumeActionToken: () => {
        if (consumed) return undefined;
        consumed = true;
        return { ...token, consumedAt: Date.now() };
      },
      resolve: () => session,
      getPersistedSession: (): undefined => undefined,
      notifySession: () => {},
      clearPlanDecisionTokens: () => {},
    } as any);

    const handler = createCallbackHandler();
    const first = createCtx("token-approve");
    const firstResult = await handler.handler(first.ctx as any);
    const second = createCtx("token-approve");
    const secondResult = await handler.handler(second.ctx as any);

    assert.deepEqual(firstResult, { handled: true });
    assert.deepEqual(secondResult, { handled: true });
    assert.equal(first.buttonsCleared, 1);
    assert.equal(second.buttonsCleared, 1);
    assert.equal(first.buttonMarkupEdits, 1);
    assert.equal(second.buttonMarkupEdits, 1);
    assert.deepEqual(first.replies, ["👍 [test-session] Plan approved"]);
    assert.equal(second.replies[0], "👍 [test-session] Plan v1 was already approved; the session is resuming or running.");
  });

  it("approves and resumes an idle-timeout suspended persisted plan", async () => {
    const token = {
      id: "approve-suspended",
      sessionId: "stable-plan",
      kind: "plan-approve" as const,
      planDecisionVersion: 6,
      createdAt: Date.now(),
    };
    const persisted = {
      sessionId: "stable-plan",
      harnessSessionId: "backend-plan",
      backendRef: { kind: "codex-app-server", conversationId: "backend-plan" },
      name: "suspended-plan",
      prompt: "Create the plan.",
      workdir: "/tmp",
      status: "killed",
      lifecycle: "suspended",
      runtimeState: "stopped",
      killReason: "idle-timeout",
      resumable: true,
      pendingPlanApproval: true,
      approvalState: "pending",
      planApprovalContext: "plan-mode",
      planDecisionVersion: 6,
      actionablePlanDecisionVersion: 6,
      currentPermissionMode: "plan",
      requestedPermissionMode: "plan",
      planApproval: "ask",
      costUsd: 0,
      route: { provider: "telegram", target: "1" },
      harness: "codex",
    };
    let resumedConfig: any;
    let active: any;
    let consumed = 0;
    setSessionManager({
      getActionToken: () => token,
      getPersistedSession: () => persisted,
      resolve: () => active,
      launchAndAwaitRunning: async (config: any) => {
        resumedConfig = config;
        active = createStubSession({
          id: "stable-plan",
          name: "suspended-plan",
          status: "running",
          pendingPlanApproval: false,
          approvalState: "approved",
          planDecisionVersion: 7,
          currentPermissionMode: "bypassPermissions",
          startedAt: Date.now(),
        });
        return active;
      },
      consumeActionToken: () => { consumed++; return token; },
      notifySession: () => {},
      clearPlanDecisionTokens: () => {},
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("approve-suspended");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(consumed, 1);
    assert.equal(resumedConfig.sessionIdOverride, "stable-plan");
    assert.equal(resumedConfig.resumeSessionId, "backend-plan");
    assert.equal(resumedConfig.permissionMode, "bypassPermissions");
    assert.equal(resumedConfig.planDecisionVersion, 7);
    assert.equal(resumedConfig.approvalState, "approved");
    assert.equal(state.buttonsCleared, 1);
  });

  it("clears Telegram plan approval buttons and reports when the token is missing after successful approval", async () => {
    let sendCount = 0;
    const token = {
      sessionId: "test-id",
      kind: "plan-approve" as const,
      planDecisionVersion: 1,
    };
    const session = createStubSession({
      pendingPlanApproval: true,
      approvalState: "pending",
      planDecisionVersion: 1,
      actionablePlanDecisionVersion: 1,
      sendMessage: async () => {
        sendCount++;
        session.pendingPlanApproval = false;
        session.approvalState = "approved";
        session.actionablePlanDecisionVersion = undefined;
      },
      switchPermissionMode: (mode: string) => {
        session.currentPermissionMode = mode;
      },
    });

    setSessionManager({
      getActionToken: () => token,
      consumeActionToken: (): undefined => undefined,
      resolve: () => session,
      getPersistedSession: (): undefined => undefined,
      notifySession: () => {},
      clearPlanDecisionTokens: () => {},
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("token-approve");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(sendCount, 1);
    assert.equal(state.buttonsCleared, 1);
    assert.equal(state.buttonMarkupEdits, 1);
    assert.equal(state.replies[0], "⚠️ This button has expired or was already used.");
  });

  it("serializes concurrent plan approval clicks so approval is sent once", async () => {
    let consumed = false;
    let sendCount = 0;
    let notifyCount = 0;
    let switchCount = 0;
    let releaseSend: (() => void) | undefined;
    const sendMayFinish = new Promise<void>((resolve) => { releaseSend = resolve; });
    let sendStarted: (() => void) | undefined;
    const sendHasStarted = new Promise<void>((resolve) => { sendStarted = resolve; });
    const token = {
      sessionId: "test-id",
      kind: "plan-approve" as const,
      planDecisionVersion: 1,
    };
    const session = createStubSession({
      pendingPlanApproval: true,
      approvalState: "pending",
      planDecisionVersion: 1,
      actionablePlanDecisionVersion: 1,
      sendMessage: async () => {
        sendCount++;
        sendStarted?.();
        await sendMayFinish;
        session.pendingPlanApproval = false;
        session.approvalState = "approved";
        session.actionablePlanDecisionVersion = undefined;
      },
      switchPermissionMode: (mode: string) => {
        switchCount++;
        session.currentPermissionMode = mode;
      },
    });

    setSessionManager({
      getActionToken: () => consumed ? { ...token, consumedAt: Date.now() } : token,
      consumeActionToken: () => {
        if (consumed) return undefined;
        consumed = true;
        return { ...token, consumedAt: Date.now() };
      },
      resolve: () => session,
      getPersistedSession: (): undefined => undefined,
      notifySession: () => { notifyCount++; },
      clearPlanDecisionTokens: () => {},
    } as any);

    const handler = createCallbackHandler();
    const first = createCtx("token-approve");
    const firstResultPromise = handler.handler(first.ctx as any);
    await sendHasStarted;

    const second = createCtx("token-approve");
    const secondResultPromise = handler.handler(second.ctx as any);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(second.replies[0], "⚠️ [test-session] This plan decision is already being processed.");
    releaseSend?.();

    const [firstResult, secondResult] = await Promise.all([firstResultPromise, secondResultPromise]);

    assert.deepEqual(firstResult, { handled: true });
    assert.deepEqual(secondResult, { handled: true });
    assert.equal(sendCount, 1);
    assert.equal(switchCount, 1);
    assert.equal(notifyCount, 0);
    assert.equal(first.buttonsCleared, 1);
    assert.equal(second.buttonsCleared, 1);
    assert.equal(first.buttonMarkupEdits, 1);
    assert.equal(second.buttonMarkupEdits, 1);
    assert.deepEqual(first.replies, ["👍 [test-session] Plan approved"]);
    assert.equal(second.replies[0], "⚠️ [test-session] This plan decision is already being processed.");
  });

  it("serializes sibling plan decision callbacks while approval is in flight", async () => {
    let approveConsumed = 0;
    let rejectConsumed = 0;
    let sendCount = 0;
    let killCount = 0;
    let releaseSend: (() => void) | undefined;
    const sendMayFinish = new Promise<void>((resolve) => { releaseSend = resolve; });
    let sendStarted: (() => void) | undefined;
    const sendHasStarted = new Promise<void>((resolve) => { sendStarted = resolve; });
    const approveToken = {
      sessionId: "test-id",
      kind: "plan-approve" as const,
      planDecisionVersion: 1,
    };
    const rejectToken = {
      sessionId: "test-id",
      kind: "plan-reject" as const,
      planDecisionVersion: 1,
    };
    const session = createStubSession({
      pendingPlanApproval: true,
      approvalState: "pending",
      planDecisionVersion: 1,
      actionablePlanDecisionVersion: 1,
      sendMessage: async () => {
        sendCount++;
        sendStarted?.();
        await sendMayFinish;
        session.pendingPlanApproval = false;
        session.approvalState = "approved";
        session.actionablePlanDecisionVersion = undefined;
      },
      switchPermissionMode: (mode: string) => {
        session.currentPermissionMode = mode;
      },
    });

    setSessionManager({
      getActionToken: (tokenId: string) => {
        if (tokenId === "token-approve") return approveToken;
        if (tokenId === "token-reject") return rejectToken;
        return undefined;
      },
      consumeActionToken: (tokenId: string) => {
        if (tokenId === "token-approve") {
          approveConsumed++;
          return approveToken;
        }
        if (tokenId === "token-reject") {
          rejectConsumed++;
          return rejectToken;
        }
        return undefined;
      },
      resolve: () => session,
      getPersistedSession: (): undefined => undefined,
      notifySession: () => {},
      clearPlanDecisionTokens: () => {},
      kill: () => { killCount++; },
    } as any);

    const handler = createCallbackHandler();
    const approve = createCtx("token-approve");
    const approveResultPromise = handler.handler(approve.ctx as any);
    await sendHasStarted;

    const reject = createCtx("token-reject");
    const rejectResultPromise = handler.handler(reject.ctx as any);
    releaseSend?.();

    const [approveResult, rejectResult] = await Promise.all([approveResultPromise, rejectResultPromise]);

    assert.deepEqual(approveResult, { handled: true });
    assert.deepEqual(rejectResult, { handled: true });
    assert.equal(sendCount, 1);
    assert.equal(approveConsumed, 1);
    assert.equal(rejectConsumed, 0);
    assert.equal(killCount, 0);
    assert.deepEqual(approve.replies, ["👍 [test-session] Plan approved"]);
    assert.equal(reject.replies[0], "⚠️ [test-session] This plan is no longer awaiting approval.");
  });

  it("revalidates sibling plan decision callbacks after a failed in-flight approval", async () => {
    let rejectConsumed = 0;
    let sendCount = 0;
    let killCount = 0;
    let releaseSend: (() => void) | undefined;
    const sendMayFinish = new Promise<void>((resolve) => { releaseSend = resolve; });
    let sendStarted: (() => void) | undefined;
    const sendHasStarted = new Promise<void>((resolve) => { sendStarted = resolve; });
    const approveToken = {
      sessionId: "test-id",
      kind: "plan-approve" as const,
      planDecisionVersion: 1,
    };
    const rejectToken = {
      sessionId: "test-id",
      kind: "plan-reject" as const,
      planDecisionVersion: 1,
    };
    const session = createStubSession({
      pendingPlanApproval: true,
      approvalState: "pending",
      planDecisionVersion: 1,
      actionablePlanDecisionVersion: 1,
      sendMessage: async () => {
        sendCount++;
        sendStarted?.();
        await sendMayFinish;
        throw new Error("button cleanup failed");
      },
      switchPermissionMode: (mode: string) => {
        session.currentPermissionMode = mode;
      },
    });

    setSessionManager({
      getActionToken: (tokenId: string) => {
        if (tokenId === "token-approve") return approveToken;
        if (tokenId === "token-reject") return rejectToken;
        return undefined;
      },
      consumeActionToken: (tokenId: string) => {
        if (tokenId === "token-reject") {
          rejectConsumed++;
          return rejectToken;
        }
        return undefined;
      },
      resolve: () => session,
      getPersistedSession: (): undefined => undefined,
      notifySession: () => {},
      clearPlanDecisionTokens: () => {},
      kill: () => { killCount++; },
    } as any);

    const handler = createCallbackHandler();
    const approve = createCtx("token-approve");
    const approveResultPromise = handler.handler(approve.ctx as any);
    await sendHasStarted;

    const reject = createCtx("token-reject");
    const rejectResultPromise = handler.handler(reject.ctx as any);
    releaseSend?.();

    const [approveResult, rejectResult] = await Promise.all([approveResultPromise, rejectResultPromise]);

    assert.deepEqual(approveResult, { handled: true });
    assert.deepEqual(rejectResult, { handled: true });
    assert.equal(sendCount, 1);
    assert.equal(rejectConsumed, 1);
    assert.equal(killCount, 1);
    assert.equal(approve.buttonMarkupEdits, 1);
    assert.equal(approve.buttonsCleared, 1);
    assert.match(approve.replies[0], /button cleanup failed/);
    assert.equal(reject.buttonMarkupEdits, 1);
    assert.equal(reject.buttonsCleared, 1);
    // The reply is the stop's terminal line: it carries the stats footer when the session has stats.
    assert.match(reject.replies[0] ?? "", /^⛔ \[test-session\] Plan rejected\. Session stopped\.( \| [^\n]+)?$/);
  });

  it("serializes concurrent revise and reject plan decision callbacks", async () => {
    let reviseConsumed = 0;
    let rejectConsumed = 0;
    let clearPlanDecisionTokenCount = 0;
    let killCount = 0;
    let releaseReviseClear: (() => void) | undefined;
    const reviseClearMayFinish = new Promise<void>((resolve) => { releaseReviseClear = resolve; });
    let reviseClearStarted: (() => void) | undefined;
    const reviseClearHasStarted = new Promise<void>((resolve) => { reviseClearStarted = resolve; });
    const reviseToken = {
      sessionId: "test-id",
      kind: "plan-request-changes" as const,
      planDecisionVersion: 1,
    };
    const rejectToken = {
      sessionId: "test-id",
      kind: "plan-reject" as const,
      planDecisionVersion: 1,
    };
    const session = createStubSession({
      pendingPlanApproval: true,
      approvalState: "pending",
      planDecisionVersion: 1,
      actionablePlanDecisionVersion: 1,
    });

    setSessionManager({
      getActionToken: (tokenId: string) => {
        if (tokenId === "token-revise") return reviseToken;
        if (tokenId === "token-reject") return rejectToken;
        return undefined;
      },
      consumeActionToken: (tokenId: string) => {
        if (tokenId === "token-revise") {
          reviseConsumed++;
          return reviseToken;
        }
        if (tokenId === "token-reject") {
          rejectConsumed++;
          return rejectToken;
        }
        return undefined;
      },
      resolve: () => session,
      getPersistedSession: (): undefined => undefined,
      updatePersistedSession: (_sessionId: string, patch: Record<string, unknown>) => {
        Object.assign(session, patch);
      },
      clearPlanDecisionTokens: () => { clearPlanDecisionTokenCount++; },
      kill: () => { killCount++; },
    } as any);

    const handler = createCallbackHandler();
    const revise = createCtx("token-revise");
    (revise.ctx as any).respond.clearButtons = async () => {
      reviseClearStarted?.();
      await reviseClearMayFinish;
    };
    const reviseResultPromise = handler.handler(revise.ctx as any);
    await reviseClearHasStarted;

    const reject = createCtx("token-reject");
    const rejectResultPromise = handler.handler(reject.ctx as any);
    releaseReviseClear?.();

    const [reviseResult, rejectResult] = await Promise.all([reviseResultPromise, rejectResultPromise]);

    assert.deepEqual(reviseResult, { handled: true });
    assert.deepEqual(rejectResult, { handled: true });
    assert.equal(reviseConsumed, 1);
    assert.equal(rejectConsumed, 0);
    assert.equal(clearPlanDecisionTokenCount, 1);
    assert.equal(killCount, 0);
    assert.equal(session.pendingPlanApproval, false);
    assert.equal(session.approvalState, "changes_requested");
    assert.equal(revise.replies[0], "✏️ [test-session] Reply with the changes you want; they go to the agent.");
    assert.equal(reject.replies[0], "⚠️ [test-session] This plan decision is stale because a newer plan review state already exists.");
  });

  it("accepts Discord interaction payloads and clears components", async () => {
    let switchedTo: string | undefined;
    const session = createStubSession({
      pendingPlanApproval: true,
      actionablePlanDecisionVersion: 1,
      sendMessage: async () => {},
      switchPermissionMode: (mode: string) => { switchedTo = mode; },
    });

    let buttonsCleared = 0;
    const replies: string[] = [];
    const ctx = {
      channel: "discord" as const,
      auth: { isAuthorizedSender: true },
      interaction: { kind: "button", data: "code-agent:token-approve", namespace: "code-agent", payload: "token-approve" },
      respond: {
        clearComponents: async () => { buttonsCleared++; },
        reply: async ({ text }: { text: string }) => { replies.push(text); },
      },
    };

    setSessionManager({
      getActionToken: () => ({ sessionId: "test-id", kind: "plan-approve" }),
      consumeActionToken: () => ({ sessionId: "test-id", kind: "plan-approve" }),
      resolve: () => session,
      getPersistedSession: (): undefined => undefined,
      notifySession: () => {},
      clearPlanDecisionTokens: () => {},
    } as any);

    const handler = createCallbackHandler("discord");
    const result = await handler.handler(ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(switchedTo, "bypassPermissions");
    assert.equal(buttonsCleared, 1);
    assert.deepEqual(replies, ["👍 [test-session] Plan approved"]);
  });

  it("rejects plans even when Discord clearComponents falls back to acknowledge", async () => {
    let killed: { id: string; reason: string } | undefined;
    let acknowledged = 0;
    const session = createStubSession({
      id: "test-id",
      name: "reject-me",
      pendingPlanApproval: true,
      approvalState: "pending",
      planDecisionVersion: 1,
    });

    setSessionManager({
      getActionToken: () => ({ sessionId: "test-id", kind: "plan-reject" }),
      consumeActionToken: () => ({ sessionId: "test-id", kind: "plan-reject" }),
      resolve: () => session,
      getPersistedSession: (): undefined => undefined,
      clearPlanDecisionTokens: () => {},
      kill: (id: string, reason: string) => {
        killed = { id, reason };
      },
    } as any);

    const replies: string[] = [];
    const ctx = {
      channel: "discord" as const,
      auth: { isAuthorizedSender: true },
      interaction: { payload: "token-reject" },
      respond: {
        clearComponents: async () => {
          throw new Error("Cannot send an empty message");
        },
        acknowledge: async () => { acknowledged++; },
        reply: async ({ text }: { text: string }) => { replies.push(text); },
      },
    };

    const handler = createCallbackHandler("discord");
    const result = await handler.handler(ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.deepEqual(killed, { id: "test-id", reason: "user" });
    assert.equal(acknowledged, 1);
    // The reply is the stop's terminal line: it carries the stats footer when the session has stats.
    assert.match(replies[0] ?? "", /^⛔ \[reject-me\] Plan rejected\. Session stopped\.( \| [^\n]+)?$/);
  });

  it("warns when Discord clearComponents fails and no acknowledge fallback is available", async () => {
    let killed: { id: string; reason: string } | undefined;
    const session = createStubSession({
      id: "test-id",
      name: "warn-me",
      pendingPlanApproval: true,
      approvalState: "pending",
      planDecisionVersion: 1,
    });

    setSessionManager({
      getActionToken: () => ({ sessionId: "test-id", kind: "plan-reject" }),
      consumeActionToken: () => ({ sessionId: "test-id", kind: "plan-reject" }),
      resolve: () => session,
      getPersistedSession: (): undefined => undefined,
      clearPlanDecisionTokens: () => {},
      kill: (id: string, reason: string) => {
        killed = { id, reason };
      },
    } as any);

    const replies: string[] = [];
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => { warnings.push(String(message)); };

    try {
      const ctx = {
        channel: "discord" as const,
        auth: { isAuthorizedSender: true },
        interaction: { payload: "token-reject" },
        respond: {
          clearComponents: async () => {
            throw new Error("Cannot send an empty message");
          },
          reply: async ({ text }: { text: string }) => { replies.push(text); },
        },
      };

      const handler = createCallbackHandler("discord");
      const result = await handler.handler(ctx as any);

      assert.deepEqual(result, { handled: true });
      assert.deepEqual(killed, { id: "test-id", reason: "user" });
      // The reply is the stop's terminal line: it carries the stats footer when the session has stats.
    assert.match(replies[0] ?? "", /^⛔ \[warn-me\] Plan rejected\. Session stopped\.( \| [^\n]+)?$/);
      assert.match(warnings[0], /no acknowledge fallback available/i);
    } finally {
      console.warn = originalWarn;
    }
  });

  it("marks request-changes immediately so stale approvals are blocked", async () => {
    const session = createStubSession({ id: "test-id", name: "revise-me", pendingPlanApproval: true, approvalState: "pending", planDecisionVersion: 4 });
    const patches: Array<Record<string, unknown>> = [];
    setSessionManager({
      getActionToken: () => ({
        sessionId: "test-id",
        kind: "plan-request-changes",
        planDecisionVersion: 4,
      }),
      consumeActionToken: () => ({
        sessionId: "test-id",
        kind: "plan-request-changes",
        planDecisionVersion: 4,
      }),
      resolve: () => session,
      getPersistedSession: (): undefined => undefined,
      clearPlanDecisionTokens: () => {},
      updatePersistedSession: (_ref: string, patch: Record<string, unknown>) => {
        patches.push(patch);
        return true;
      },
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("token-revise");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(state.buttonsCleared, 1);
    assert.match(state.replies[0], /Reply with the changes you want/);
    assert.deepEqual(patches[0], {
      approvalState: "changes_requested",
      lifecycle: "awaiting_user_input",
      pendingPlanApproval: false,
      planDecisionVersion: 5,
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
    });
  });

  it("tells the orchestrator, for its next turn, that the user's next message is Revise feedback (N35)", async () => {
    const session = createStubSession({ id: "test-id", name: "revise-me", pendingPlanApproval: true, approvalState: "pending", planDecisionVersion: 4 });
    const queued: Array<{ ref: string; label: string; text: string; key?: string }> = [];
    setSessionManager({
      getActionToken: () => ({ sessionId: "test-id", kind: "plan-request-changes", planDecisionVersion: 4 }),
      consumeActionToken: () => ({ sessionId: "test-id", kind: "plan-request-changes", planDecisionVersion: 4 }),
      resolve: () => session,
      getPersistedSession: (): undefined => undefined,
      clearPlanDecisionTokens: () => {},
      updatePersistedSession: () => true,
      queueOrchestratorContext: (ref: string, label: string, text: string, key?: string) => {
        queued.push({ ref, label, text, key });
        return true;
      },
    } as any);

    const state = createCtx("token-revise");
    await createCallbackHandler().handler(state.ctx as any);

    assert.equal(queued.length, 1, "4.x never told the orchestrator about a Revise press");
    assert.equal(queued[0]!.ref, "test-id");
    assert.equal(queued[0]!.label, "plan-revise-requested");
    assert.match(queued[0]!.text, /^\[revise-me\] The user asked to revise plan v4\./);
    assert.match(queued[0]!.text, /agent_respond\(ocaSessionId='test-id', message='<their words>', userInitiated=true\)/);
  });

  it("queues a note that the prompt's earlier next-turn notes no longer apply after a decision button", async () => {
    const queued: Array<{ label: string; text: string }> = [];
    setSessionManager({
      getActionToken: () => ({ sessionId: "test-id", kind: "plan-reject", planDecisionVersion: 4 }),
      consumeActionToken: () => ({ sessionId: "test-id", kind: "plan-reject", planDecisionVersion: 4 }),
      resolve: (): undefined => undefined,
      getPersistedSession: () => ({ id: "test-id", name: "ux-plan", pendingPlanApproval: true, approvalState: "pending", planDecisionVersion: 4 }),
      updatePersistedSession: () => true,
      clearPlanDecisionTokens: () => {},
      queueOrchestratorContext: (_ref: string, label: string, text: string) => { queued.push({ label, text }); return true; },
    } as any);

    await createCallbackHandler().handler(createCtx("token-reject").ctx as any);

    assert.deepEqual(queued.map((entry) => entry.label), ["decision-button-pressed"]);
    assert.equal(queued[0]!.text, "[ux-plan] The user pressed Reject for the plan; earlier notes about that pending decision no longer apply.");
  });

  it("rejects timed-out pending plans without leaving them pending in persisted state", async () => {
    const patches: Array<Record<string, unknown>> = [];
    setSessionManager({
      getActionToken: () => ({
        sessionId: "test-id",
        kind: "plan-reject",
        planDecisionVersion: 4,
      }),
      consumeActionToken: () => ({
        sessionId: "test-id",
        kind: "plan-reject",
        planDecisionVersion: 4,
      }),
      resolve: (): undefined => undefined,
      getPersistedSession: () => ({
        id: "test-id",
        name: "spellcast-release-readiness-plan",
        pendingPlanApproval: true,
        approvalState: "pending",
        planDecisionVersion: 4,
      }),
      updatePersistedSession: (_ref: string, patch: Record<string, unknown>) => {
        patches.push(patch);
        return true;
      },
      clearPlanDecisionTokens: () => {},
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("token-reject");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(state.buttonsCleared, 1);
    assert.match(state.replies[0], /⛔ \[spellcast-release-readiness-plan\] Plan rejected\. Session remains stopped\./);
    assert.deepEqual(patches[0], {
      approvalState: "rejected",
      lifecycle: "terminal",
      runtimeState: "stopped",
      pendingPlanApproval: false,
      planApprovalContext: undefined,
      planDecisionVersion: 5,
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
    });
  });

  it("accepts delivered plan prompt tokens when the actionable version is missing from session state", async () => {
    let killed: { id: string; reason: string } | undefined;
    setSessionManager({
      getActionToken: () => ({
        sessionId: "test-id",
        kind: "plan-reject",
        planDecisionVersion: 4,
      }),
      consumeActionToken: () => ({
        sessionId: "test-id",
        kind: "plan-reject",
        planDecisionVersion: 4,
      }),
      resolve: () => createStubSession({
        id: "test-id",
        name: "restored-plan",
        pendingPlanApproval: true,
        approvalState: "pending",
        planDecisionVersion: 5,
        approvalPromptRequiredVersion: 4,
        approvalPromptVersion: 4,
        canonicalPlanPromptVersion: 4,
      }),
      getPersistedSession: (): undefined => undefined,
      clearPlanDecisionTokens: () => {},
      kill: (id: string, reason: string) => {
        killed = { id, reason };
      },
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("token-reject");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.deepEqual(killed, { id: "test-id", reason: "user" });
    assert.equal(state.buttonsCleared, 1);
    // The reply is the stop's terminal line: it carries the stats footer when the session has stats.
    assert.match(state.replies[0] ?? "", /^⛔ \[restored-plan\] Plan rejected\. Session stopped\.( \| [^\n]+)?$/);
  });

  it("uses the newer current delivery version when approval prompt metadata diverges", async () => {
    setSessionManager({
      getActionToken: () => ({
        sessionId: "test-id",
        kind: "plan-reject",
        planDecisionVersion: 4,
      }),
      consumeActionToken: () => ({
        sessionId: "test-id",
        kind: "plan-reject",
        planDecisionVersion: 4,
      }),
      resolve: () => createStubSession({
        id: "test-id",
        name: "planner",
        pendingPlanApproval: true,
        approvalState: "pending",
        planDecisionVersion: 4,
        approvalPromptRequiredVersion: 4,
        approvalPromptVersion: 5,
        canonicalPlanPromptVersion: 4,
      }),
      getPersistedSession: (): undefined => undefined,
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("token-stale-reject");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(state.buttonsCleared, 1);
    assert.match(state.replies[0], /stale/i);
  });

  it("uses canonical plan prompt version before plan decision version when delivery fields are absent", async () => {
    let killed: { id: string; reason: string } | undefined;
    setSessionManager({
      getActionToken: () => ({
        sessionId: "test-id",
        kind: "plan-reject",
        planDecisionVersion: 4,
      }),
      consumeActionToken: () => ({
        sessionId: "test-id",
        kind: "plan-reject",
        planDecisionVersion: 4,
      }),
      resolve: () => createStubSession({
        id: "test-id",
        name: "canonical-plan",
        pendingPlanApproval: true,
        approvalState: "pending",
        planDecisionVersion: 5,
        canonicalPlanPromptVersion: 4,
      }),
      getPersistedSession: (): undefined => undefined,
      clearPlanDecisionTokens: () => {},
      kill: (id: string, reason: string) => {
        killed = { id, reason };
      },
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("token-reject");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.deepEqual(killed, { id: "test-id", reason: "user" });
    assert.equal(state.buttonsCleared, 1);
    // The reply is the stop's terminal line: it carries the stats footer when the session has stats.
    assert.match(state.replies[0] ?? "", /^⛔ \[canonical-plan\] Plan rejected\. Session stopped\.( \| [^\n]+)?$/);
  });

  it("rejects stale plan approval callbacks from an older plan-decision version", async () => {
    setSessionManager({
      getActionToken: () => ({
        sessionId: "test-id",
        kind: "plan-approve",
        planDecisionVersion: 2,
      }),
      consumeActionToken: () => ({
        sessionId: "test-id",
        kind: "plan-approve",
        planDecisionVersion: 2,
      }),
      resolve: () => createStubSession({
        id: "test-id",
        name: "planner",
        pendingPlanApproval: true,
        approvalState: "pending",
        planDecisionVersion: 3,
        actionablePlanDecisionVersion: 3,
      }),
      getPersistedSession: (): undefined => undefined,
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("token-stale-approve");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(state.buttonsCleared, 1);
    assert.match(state.replies[0], /stale/i);
  });

  it("rejects older plan callbacks when current delivery metadata supersedes prior canonical metadata", async () => {
    setSessionManager({
      getActionToken: () => ({
        sessionId: "test-id",
        kind: "plan-reject",
        planDecisionVersion: 4,
      }),
      consumeActionToken: () => ({
        sessionId: "test-id",
        kind: "plan-reject",
        planDecisionVersion: 4,
      }),
      resolve: () => createStubSession({
        id: "test-id",
        name: "planner",
        pendingPlanApproval: true,
        approvalState: "pending",
        planDecisionVersion: 5,
        approvalPromptRequiredVersion: 5,
        approvalPromptVersion: 5,
        canonicalPlanPromptVersion: 4,
      }),
      getPersistedSession: (): undefined => undefined,
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("token-stale-reject");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(state.buttonsCleared, 1);
    assert.match(state.replies[0], /stale/i);
  });

  it("clears Telegram buttons and reports duplicate consumed callbacks", async () => {
    let consumes = 0;
    setSessionManager({
      getActionToken: (): undefined => undefined,
      consumeActionToken: (): undefined => {
        consumes++;
        return undefined;
      },
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("already-used-token");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(state.callbacksAcknowledged, 1);
    assert.equal(state.buttonsCleared, 1);
    assert.equal(consumes, 0);
    assert.equal(state.replies[0], "⚠️ This button has expired or was already used.");
    assert.deepEqual(state.events, ["acknowledge", "clearButtons", "reply"]);
  });

  it("View output neither consumes its button nor clears the message's other buttons (N47)", async () => {
    let consumes = 0;
    setSessionManager({
      getActionToken: () => ({ id: "tok-output", sessionId: "sess-view", kind: "view-output" }),
      consumeActionToken: () => { consumes++; return { sessionId: "sess-view", kind: "view-output" }; },
      resolve: (): undefined => undefined,
      getPersistedSession: (): undefined => undefined,
      isSessionOwnedElsewhere: () => false,
    } as any);

    const handler = createCallbackHandler();
    for (let press = 0; press < 2; press++) {
      const state = createCtx("tok-output");
      const result = await handler.handler(state.ctx as any);
      assert.deepEqual(result, { handled: true });
      assert.equal(state.buttonsCleared, 0, "4.x cleared every other button of the message");
      assert.equal(state.replies.length, 1);
      assert.doesNotMatch(state.replies[0]!, /expired|stale/);
    }
    assert.equal(consumes, 0, "the button stays usable");
  });

  it("does not echo raw malformed Telegram callback text", async () => {
    let lookups = 0;
    let consumes = 0;
    setSessionManager({
      getActionToken: () => {
        lookups++;
        return { sessionId: "stale-session", kind: "view-output" };
      },
      consumeActionToken: () => {
        consumes++;
        return { sessionId: "stale-session", kind: "view-output" };
      },
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("ignored", "telegram", {
      telegramCallback: {
        data: "code-agent:",
        payload: "",
      },
    });
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(state.callbacksAcknowledged, 1);
    assert.equal(lookups, 0);
    assert.equal(consumes, 0);
    assert.deepEqual(state.replies, ["⚠️ This button is not recognized. Use the buttons on the latest message."]);
    assert.doesNotMatch(state.replies.join("\n"), /code-agent:/);
  });

  it("resolves question-answer callbacks by session and option index", async () => {
    const resolved: Array<{ sessionId: string; optionIndex: number }> = [];
    let consumed = 0;
    setSessionManager({
      getActionToken: () => ({ sessionId: "sess-42", kind: "question-answer", optionIndex: 1 }),
      consumeActionToken: () => {
        consumed++;
        return { sessionId: "sess-42", kind: "question-answer", optionIndex: 1 };
      },
      resolvePendingInputOption: (sessionId: string, optionIndex: number) => {
        resolved.push({ sessionId, optionIndex });
        return true;
      },
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("token-question");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.deepEqual(resolved, [{ sessionId: "sess-42", optionIndex: 1 }]);
    assert.equal(consumed, 1);
    assert.equal(state.buttonsCleared, 1);
    assert.equal(state.replies[0], "💬 [sess-42] Answer sent.");
  });

  for (const scheduledNotifications of [undefined, "quiet"] as const) {
    for (const moreInputRequired of [false, true]) {
      it(`acknowledges a scheduled answer and preserves any next question (${scheduledNotifications ?? "default chat"}, more input: ${moreInputRequired})`, async () => {
        setPluginConfig({ scheduledNotifications });
        const token = { sessionId: "scheduled-question", kind: "question-answer", optionIndex: 1 };
        setSessionManager({
          getActionToken: () => token,
          consumeActionToken: () => token,
          resolve: () => ({ name: "scheduled-question", originSessionKey: "agent:main:cron:scheduled-check" }),
          resolvePendingInputOption: () => true,
          pendingInputSubmissionRequiresMore: () => moreInputRequired,
        } as any);

        const state = createCtx("scheduled-question-answer");
        assert.deepEqual(await createCallbackHandler().handler(state.ctx as any), { handled: true });
        assert.equal(state.callbacksAcknowledged, 1);
        assert.equal(state.buttonsCleared, 1);
        const expectedReply = moreInputRequired ? "💬 [scheduled-question] Answer sent. Next question below."
          : scheduledNotifications === "quiet" ? undefined : "💬 [scheduled-question] Answer sent.";
        assert.deepEqual(state.replies, expectedReply ? [expectedReply] : []);
      });
    }
  }

  it("does not consume or clear active question buttons when answer submission fails", async () => {
    let consumed = 0;
    setSessionManager({
      getActionToken: () => ({ sessionId: "sess-42", kind: "question-answer", optionIndex: 1 }),
      consumeActionToken: () => {
        consumed++;
        return { sessionId: "sess-42", kind: "question-answer", optionIndex: 1 };
      },
      resolvePendingInputOption: () => false,
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("token-question-stale");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(consumed, 0);
    assert.equal(state.buttonsCleared, 0);
    assert.match(state.replies[0] ?? "", /^❌ \[[^\]]+\] Could not submit that answer\. The question prompt is still active; try again or reply with the answer\.$/);
  });

  it("resumes a persisted suspended runtime and forwards the clicked answer", async () => {
    const token = {
      id: "token-question-restart",
      sessionId: "sess-42",
      kind: "question-answer",
      optionIndex: 0,
      pendingInputRequestId: "backend-42-request-7",
      pendingInputQuestionId: "narration_model",
      label: "OpenAI model (Recommended)",
    };
    let resumeConfig: any;
    let consumedRequestId: string | undefined;
    const resumedNoticeSends: Array<boolean | undefined> = [];
    setSessionManager({
      getActionToken: () => token,
      resolve: (): undefined => undefined,
      getPersistedSession: () => ({
        sessionId: "sess-42",
        harnessSessionId: "backend-42",
        backendRef: { kind: "codex-app-server", conversationId: "backend-42" },
        name: "review-morning-audio-brief",
        prompt: "Review the morning brief",
        workdir: "/tmp/repo",
        status: "killed",
        lifecycle: "suspended",
        runtimeState: "stopped",
        runtimeRecovery: { rawStatus: "running", rawLifecycle: "active", rawResumable: true },
        resumable: true,
        harness: "codex",
        worktreeStrategy: "off",
      }),
      resolvePendingInputOption: () => false,
      canSubmitPendingInputOption: () => false,
      launchAndAwaitRunning: async (config: any) => {
        resumeConfig = config;
        return createStubSession({ id: "sess-42", name: "review-morning-audio-brief" });
      },
      // One message: the answer confirmation replaces the `▶️ Resumed` notice.
      notifyResumedLaunch: (_session: unknown, send?: boolean) => { resumedNoticeSends.push(send); },
      consumeQuestionAnswerTokens: (_sessionId: string, requestId: string) => {
        consumedRequestId = requestId;
        return [token];
      },
      consumeActionToken: (): undefined => undefined,
    } as any);

    const state = createCtx(token.id);
    const result = await createCallbackHandler().handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.deepEqual(resumedNoticeSends, [false], "the Resumed notice is not sent as a second message");
    assert.deepEqual(state.replies, ["💬 [review-morning-audio-brief] Answer sent: OpenAI model (Recommended). The session resumed."]);
    assert.equal(resumeConfig.resumeSessionId, "backend-42");
    assert.equal(resumeConfig.sessionIdOverride, "sess-42");
    assert.match(resumeConfig.prompt, /interrupted by an OpenClaw Gateway restart/);
    assert.doesNotMatch(resumeConfig.prompt, /\[SYSTEM:/);
    assert.match(resumeConfig.prompt, /Question ID: narration_model/);
    assert.match(resumeConfig.prompt, /Selected answer: OpenAI model \(Recommended\)/);
    assert.equal(consumedRequestId, "backend-42-request-7");
    assert.equal(state.callbacksAcknowledged, 1);
    assert.equal(state.buttonsCleared, 1);
    assert.equal(state.replies[0], "💬 [review-morning-audio-brief] Answer sent: OpenAI model (Recommended). The session resumed.");
  });

  it("serializes sibling answer buttons for the same persisted question", async () => {
    let releaseResume!: () => void;
    let resumeCalls = 0;
    const tokens: Record<string, any> = {
      first: { id: "first", sessionId: "sess-42", kind: "question-answer", optionIndex: 0, pendingInputRequestId: "request-7", label: "First" },
      second: { id: "second", sessionId: "sess-42", kind: "question-answer", optionIndex: 1, pendingInputRequestId: "request-7", label: "Second" },
    };
    setSessionManager({
      getActionToken: (id: string) => tokens[id],
      resolve: (): undefined => undefined,
      getPersistedSession: () => ({
        sessionId: "sess-42", harnessSessionId: "backend-42",
        backendRef: { kind: "codex-app-server", conversationId: "backend-42" }, name: "restart-race",
        prompt: "task", workdir: "/tmp/repo", status: "killed", lifecycle: "suspended",
        runtimeState: "stopped", runtimeRecovery: { rawStatus: "running", rawLifecycle: "active", rawResumable: true },
        resumable: true, harness: "codex", worktreeStrategy: "off",
      }),
      resolvePendingInputOption: () => false,
      canSubmitPendingInputOption: () => false,
      launchAndAwaitRunning: async () => {
        resumeCalls++;
        await new Promise<void>((resolve) => { releaseResume = resolve; });
        return createStubSession({ id: "sess-42", name: "restart-race" });
      },
      notifyResumedLaunch: () => {},
      consumeQuestionAnswerTokens: () => Object.values(tokens),
      consumeActionToken: (): undefined => undefined,
    } as any);

    const firstState = createCtx("first");
    const first = createCallbackHandler().handler(firstState.ctx as any);
    await new Promise((resolve) => setImmediate(resolve));
    const secondState = createCtx("second");
    const second = await createCallbackHandler().handler(secondState.ctx as any);

    assert.equal(resumeCalls, 1);
    assert.equal(secondState.replies[0], "⚠️ [restart-race] That answer is already being submitted. If the question remains active, try again.");
    releaseResume();
    assert.deepEqual(await first, { handled: true });
    assert.deepEqual(second, { handled: true });
  });

  it("does not consume or clear active question buttons when answer submission throws", async (t) => {
    let consumed = 0;
    const warnings: string[] = [];
    t.mock.method(console, "warn", ((message?: unknown) => {
      warnings.push(String(message));
    }) as typeof console.warn);

    setSessionManager({
      getActionToken: () => ({ sessionId: "sess-42", kind: "question-answer", optionIndex: 1 }),
      consumeActionToken: () => {
        consumed++;
        return { sessionId: "sess-42", kind: "question-answer", optionIndex: 1 };
      },
      resolvePendingInputOption: async () => {
        throw new Error("backend submit failed");
      },
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("token-question-throws");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(consumed, 0);
    assert.equal(state.buttonsCleared, 0);
    assert.match(state.replies[0] ?? "", /^❌ \[[^\]]+\] Could not submit that answer\. The question prompt is still active; try again or reply with the answer\.$/);
    assert.match(warnings[0], /backend submit failed/);
  });

  it("does not submit duplicate in-flight question-answer callbacks", async () => {
    let resolveSubmit!: (value: boolean) => void;
    let submitCalls = 0;
    let consumeCalls = 0;
    setSessionManager({
      getActionToken: () => ({ sessionId: "sess-42", kind: "question-answer", optionIndex: 1 }),
      consumeActionToken: () => {
        consumeCalls++;
        return { sessionId: "sess-42", kind: "question-answer", optionIndex: 1 };
      },
      resolvePendingInputOption: () => {
        submitCalls++;
        return new Promise<boolean>((resolve) => {
          resolveSubmit = resolve;
        });
      },
    } as any);

    const handler = createCallbackHandler();
    const firstState = createCtx("token-question-race");
    const firstResult = handler.handler(firstState.ctx as any);
    const secondState = createCtx("token-question-race");
    const secondResult = await handler.handler(secondState.ctx as any);

    assert.deepEqual(secondResult, { handled: true });
    assert.equal(submitCalls, 1);
    assert.equal(consumeCalls, 0);
    assert.equal(secondState.buttonsCleared, 0);
    assert.equal(secondState.replies[0], "⚠️ That answer is already being submitted. If the question remains active, try again.");

    resolveSubmit(true);
    assert.deepEqual(await firstResult, { handled: true });
    assert.equal(submitCalls, 1);
    assert.equal(consumeCalls, 1);
    assert.equal(firstState.buttonsCleared, 1);
    assert.equal(firstState.replies[0], "💬 [sess-42] Answer sent.");
  });

  it("reports duplicate question-answer callbacks as stale after a successful answer", async () => {
    const token = {
      sessionId: "sess-42",
      kind: "question-answer",
      optionIndex: 1,
    };
    let submitted = false;
    let consumed = false;
    setSessionManager({
      getActionToken: () => consumed ? { ...token, consumedAt: 123 } : token,
      consumeActionToken: () => {
        consumed = true;
        return token;
      },
      resolvePendingInputOption: () => {
        assert.equal(submitted, false);
        submitted = true;
        return true;
      },
    } as any);

    const handler = createCallbackHandler();
    const firstState = createCtx("token-question-duplicate");
    const firstResult = await handler.handler(firstState.ctx as any);
    const secondState = createCtx("token-question-duplicate");
    const secondResult = await handler.handler(secondState.ctx as any);

    assert.deepEqual(firstResult, { handled: true });
    assert.deepEqual(secondResult, { handled: true });
    assert.equal(submitted, true);
    assert.equal(firstState.replies[0], "💬 [sess-42] Answer sent.");
    assert.equal(secondState.replies[0], "⚠️ This question was already answered or replaced.");
  });

  it("reports success when question-answer submission succeeds but token consumption misses", async () => {
    let submitted = false;
    let consumes = 0;
    setSessionManager({
      getActionToken: () => ({ sessionId: "sess-42", kind: "question-answer", optionIndex: 1 }),
      consumeActionToken: (): undefined => {
        consumes++;
        return undefined;
      },
      resolvePendingInputOption: () => {
        submitted = true;
        return true;
      },
    } as any);

    const handler = createCallbackHandler("discord");
    const state = createCtx("token-question-consume-miss", "discord");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(submitted, true);
    assert.equal(consumes, 1);
    assert.equal(state.componentsCleared, 1);
    assert.equal(state.replies[0], "💬 [sess-42] Answer sent.");
  });

  it("rejects integration controls when execution ended without reviewed task evidence", async () => {
    let toolCalls = 0;
    let consumed = 0;
    setSessionManager({
      getActionToken: () => ({ sessionId: "sess-42", kind: "worktree-merge", worktreeDecisionCycle: 1 }),
      consumeActionToken: (): undefined => { consumed++; return undefined; },
      resolve: (): undefined => undefined,
      getPersistedSession: () => ({ name: "unverified-task", status: "completed", createdAt: 1 }),
    } as any);
    const handler = createCallbackHandler("telegram", {
      makeAgentMergeTool: () => ({ execute: async () => { toolCalls++; return createToolResult("Unexpected merge", true); } }) as any,
    });
    const state = createCtx("token-unverified-merge");
    assert.deepEqual(await handler.handler(state.ctx as any), { handled: true });
    assert.equal(toolCalls, 0);
    assert.equal(consumed, 1);
    assert.match(state.replies[0]!, /no longer ready.*worktree is preserved/);
    assert.equal(state.buttonsCleared, 1);
  });

  it("rejects a previous execution's integration token despite current verified evidence", async () => {
    let toolCalls = 0;
    const manager = {
      getActionToken: () => ({ sessionId: "sess-42", kind: "worktree-merge", worktreeDecisionCycle: 2 }),
      consumeActionToken: () => ({ sessionId: "sess-42", kind: "worktree-merge" }),
      resolve: (): undefined => undefined,
      getPersistedSession: () => ({ name: "verified-new-run" }),
    };
    setReviewedWorktreeSessionManager(manager);
    // The reviewed fixture is cycle 1; this control belongs to a different run.
    manager.getActionToken = () => ({ sessionId: "sess-42", kind: "worktree-merge", worktreeDecisionCycle: 2 });
    const handler = createCallbackHandler("telegram", {
      makeAgentMergeTool: () => ({ execute: async () => { toolCalls++; return createToolResult("Unexpected merge", true); } }) as any,
    });
    const state = createCtx("token-old-run-merge");
    assert.deepEqual(await handler.handler(state.ctx as any), { handled: true });
    assert.equal(toolCalls, 0);
    assert.match(state.replies[0]!, /no longer ready.*worktree is preserved/);
  });

  it("clears worktree merge buttons without replying when agent_merge succeeds", async () => {
    setReviewedWorktreeSessionManager({
      getActionToken: () => ({ sessionId: "sess-42", kind: "worktree-merge" }),
      consumeActionToken: () => ({ sessionId: "sess-42", kind: "worktree-merge" }),
      resolve: (): undefined => undefined,
      getPersistedSession: () => ({ name: "ux-fix" }),
    } as any);

    const handler = createCallbackHandler("telegram", {
      makeAgentMergeTool: () => ({
        execute: async (_id: string, params: unknown) => {
          assert.deepEqual(params, { ocaSessionId: "sess-42" });
          return createToolResult("✅ Merged branch agent/ux-fix into main.", true);
        },
      }) as any,
    });
    const state = createCtx("token-merge");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.deepEqual(state.editedMessages, []);
    assert.equal(state.buttonMarkupEdits, 1);
    assert.equal(state.buttonsCleared, 1);
    assert.deepEqual(state.replies, []);
    assert.deepEqual(state.events, ["acknowledge", "editButtons", "clearButtons"]);
  });

  it("clears worktree PR buttons without replying when agent_pr succeeds", async () => {
    for (const kind of ["worktree-create-pr", "worktree-update-pr"] as const) {
      setReviewedWorktreeSessionManager({
        getActionToken: () => ({ sessionId: "sess-42", kind }),
        consumeActionToken: () => ({ sessionId: "sess-42", kind }),
        resolve: (): undefined => undefined,
        getPersistedSession: () => ({ name: "ux-fix" }),
      } as any);

      const handler = createCallbackHandler("telegram", {
        makeAgentPrTool: () => ({
          execute: async (_id: string, params: unknown) => {
            assert.deepEqual(params, { ocaSessionId: "sess-42" });
            return createToolResult("✅ PR opened: https://github.com/example/repo/pull/42", true);
          },
        }) as any,
      });
      const state = createCtx(`token-${kind}`);
      const result = await handler.handler(state.ctx as any);

      assert.deepEqual(result, { handled: true }, kind);
      assert.deepEqual(state.editedMessages, [], kind);
      assert.equal(state.buttonMarkupEdits, 1, kind);
      assert.equal(state.buttonsCleared, 1, kind);
      assert.deepEqual(state.replies, [], kind);
      assert.deepEqual(state.events, ["acknowledge", "editButtons", "clearButtons"], kind);
    }
  });

  it("replies with the tool text when a successful merge or PR posted no outcome notice", async () => {
    const cases = [
      { kind: "worktree-create-pr" as const, text: "ℹ️ [ux-fix] PR was already merged: https://github.com/example/repo/pull/42" },
      { kind: "worktree-update-pr" as const, text: "ℹ️ [ux-fix] PR is up to date: https://github.com/example/repo/pull/42" },
      { kind: "worktree-merge" as const, text: "ℹ️ [ux-fix] Already merged." },
      // Only the first line is for the user: the rest instructs the orchestrator.
      {
        kind: "worktree-create-pr" as const,
        text: "ℹ️ [ux-fix] PR was already merged: https://github.com/example/repo/pull/43\n\nThe worktree branch `agent/ux-fix` can be cleaned up with agent_merge(delete_branch=true).",
        reply: "ℹ️ [ux-fix] PR was already merged: https://github.com/example/repo/pull/43",
      },
    ];
    for (const testCase of cases) {
      setReviewedWorktreeSessionManager({
        getActionToken: () => ({ sessionId: "sess-42", kind: testCase.kind }),
        consumeActionToken: () => ({ sessionId: "sess-42", kind: testCase.kind }),
        resolve: (): undefined => undefined,
        getPersistedSession: () => ({ name: "ux-fix" }),
      } as any);
      const tool = () => ({ execute: async () => createToolResult(testCase.text, true, false) }) as any;
      const handler = createCallbackHandler("telegram", { makeAgentPrTool: tool, makeAgentMergeTool: tool });
      const state = createCtx(`token-${testCase.kind}`);

      assert.deepEqual(await handler.handler(state.ctx as any), { handled: true }, testCase.kind);
      assert.equal(state.buttonsCleared, 1, testCase.kind);
      assert.deepEqual(state.replies, ["reply" in testCase ? testCase.reply : testCase.text], testCase.kind);
    }
  });

  it("keeps worktree merge and PR buttons while replying when the tool fails", async () => {
    const cases = [
      {
        kind: "worktree-merge" as const,
        // One line for the user: no orchestrator instruction, no session id.
        text: "❌ [ux-fix] Merge blocked: repo policy requires a pull request for /repo.",
        dependencies: {
          makeAgentMergeTool: () => ({
            execute: async () => createToolResult("❌ Merge blocked: repo policy requires a pull request for /repo. Use agent_pr if PR automation is available.\nSession ux-fix [sess-42]", false),
          }) as any,
        },
      },
      {
        kind: "worktree-create-pr" as const,
        text: "❌ [ux-fix] PR failed: GitHub CLI is not authenticated.",
        dependencies: {
          makeAgentPrTool: () => ({
            execute: async () => createToolResult("Error: GitHub CLI is not authenticated.", false),
          }) as any,
        },
      },
      {
        kind: "worktree-merge" as const,
        // The detail of a rebase conflict is kept, in one line, with the checkout to resolve it in.
        text: "❌ [ux-fix] Merge failed: rebase of `agent/ux-fix` onto `main` hit conflicts; resolve them manually in `/repo`.",
        dependencies: {
          makeAgentMergeTool: () => ({
            execute: async () => createToolResult("⚠️ Rebase conflicts — manual resolution required:\n\nRebase of agent/ux-fix onto main hit conflicts.\nTo resolve manually:\n  cd /repo", false),
          }) as any,
        },
      },
      {
        kind: "worktree-create-pr" as const,
        text: "❌ [ux-fix] PR failed: could not push `agent/ux-fix` — cannot create/update PR.",
        dependencies: {
          makeAgentPrTool: () => ({
            execute: async () => createToolResult("❌ Failed to push `agent/ux-fix` — cannot create/update PR", false),
          }) as any,
        },
      },
      {
        kind: "worktree-update-pr" as const,
        text: "❌ [ux-fix] PR failed: the earlier PR was closed without merging: https://github.com/example/repo/pull/42",
        dependencies: {
          makeAgentPrTool: () => ({
            execute: async () => createToolResult("⚠️ A PR exists but was closed without merging: https://github.com/example/repo/pull/42\n\nWhat would you like to do?", false),
          }) as any,
        },
      },
    ];

    for (const testCase of cases) {
      const queued: string[] = [];
      setReviewedWorktreeSessionManager({
        getActionToken: () => ({ sessionId: "sess-42", kind: testCase.kind }),
        consumeActionToken: () => ({ sessionId: "sess-42", kind: testCase.kind }),
        resolve: (): undefined => undefined,
        getPersistedSession: () => ({ name: "ux-fix" }),
        queueOrchestratorContext: (_ref: string, label: string) => { queued.push(label); return true; },
      } as any);

      const handler = createCallbackHandler("telegram", testCase.dependencies);
      const state = createCtx(`token-${testCase.kind}`);
      const result = await handler.handler(state.ctx as any);

      assert.deepEqual(result, { handled: true }, testCase.kind);
      assert.deepEqual(state.editedMessages, [], testCase.kind);
      assert.equal(state.buttonMarkupEdits, 0, testCase.kind);
      assert.equal(state.buttonsCleared, 0, testCase.kind);
      assert.deepEqual(state.replies, [testCase.text], testCase.kind);
      assert.deepEqual(state.events, ["acknowledge", "reply"], testCase.kind);
      assert.deepEqual(queued, [], `failed ${testCase.kind} must leave its decision pending`);
    }
  });

  it("clears worktree decision buttons while preserving the original prompt text", async () => {
    const snoozeCalls: Array<{ sessionId: string; notifyUser?: boolean }> = [];
    setReviewedWorktreeSessionManager({
      getActionToken: () => ({ sessionId: "sess-42", kind: "worktree-decide-later" }),
      consumeActionToken: () => ({ sessionId: "sess-42", kind: "worktree-decide-later" }),
      resolve: (): undefined => undefined,
      getPersistedSession: () => ({ name: "ux-fix" }),
      snoozeWorktreeDecision: (sessionId: string, options?: { notifyUser?: boolean }) => {
        snoozeCalls.push({ sessionId, notifyUser: options?.notifyUser });
        return "⏭️ [ux-fix] Reminder snoozed 24h for `agent/ux-fix`.";
      },
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("token-snooze");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.deepEqual(snoozeCalls, [{ sessionId: "sess-42", notifyUser: false }]);
    assert.deepEqual(state.editedMessages, []);
    assert.equal(state.buttonMarkupEdits, 1);
    assert.equal(state.buttonsCleared, 1);
    assert.deepEqual(state.replies, ["⏭️ [ux-fix] Reminder snoozed 24h for `agent/ux-fix`."]);
    assert.deepEqual(state.events, ["acknowledge", "editButtons", "clearButtons", "reply"]);
  });

  it("keeps Telegram worktree decision buttons when the action fails", async () => {
    const queued: string[] = [];
    setReviewedWorktreeSessionManager({
      getActionToken: () => ({ sessionId: "sess-42", kind: "worktree-decide-later" }),
      consumeActionToken: () => ({ sessionId: "sess-42", kind: "worktree-decide-later" }),
      resolve: (): undefined => undefined,
      getPersistedSession: () => ({ name: "ux-fix" }),
      snoozeWorktreeDecision: () => "Error: session no longer has a pending worktree decision.",
      queueOrchestratorContext: (_ref: string, label: string) => { queued.push(label); return true; },
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("token-snooze");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.deepEqual(state.editedMessages, []);
    assert.equal(state.buttonsCleared, 0);
    assert.equal(state.replies[0], "❌ [ux-fix] session no longer has a pending worktree decision.");
    assert.deepEqual(state.events, ["acknowledge", "reply"]);
    assert.deepEqual(queued, []);
  });

  it("uses the same text-result predicate for snooze prompt cleanup and replies", async () => {
    const cases = [
      { result: "Error: session no longer has a pending worktree decision.", success: false, reply: "❌ [ux-fix] session no longer has a pending worktree decision." },
      { result: "Error without colon still comes from an internal failure path.", success: false, reply: "❌ [ux-fix] Error without colon still comes from an internal failure path." },
      { result: "❌ Snooze failed because persisted state is unavailable.", success: false, reply: "❌ [ux-fix] Snooze failed because persisted state is unavailable." },
      { result: "⚠️ Snooze skipped because reminders are disabled.", success: false, reply: "❌ [ux-fix] Snooze skipped because reminders are disabled." },
    ];

    for (const testCase of cases) {
      setReviewedWorktreeSessionManager({
        getActionToken: () => ({ sessionId: "sess-42", kind: "worktree-decide-later" }),
        consumeActionToken: () => ({ sessionId: "sess-42", kind: "worktree-decide-later" }),
        resolve: (): undefined => undefined,
        getPersistedSession: () => ({ name: "ux-fix" }),
        snoozeWorktreeDecision: () => testCase.result,
      } as any);

      const handler = createCallbackHandler();
      const state = createCtx("token-snooze");
      const result = await handler.handler(state.ctx as any);

      assert.deepEqual(result, { handled: true });
      assert.equal(state.buttonsCleared, testCase.success ? 1 : 0, testCase.result);
      assert.deepEqual(state.editedMessages, testCase.success ? ["⏭️ [ux-fix] Reminder snoozed 24h for `agent/ux-fix`."] : [], testCase.result);
      assert.equal(state.replies[0], testCase.reply);
    }
  });

  it("uses a friendly success reply for discard while preserving raw dismiss errors", async () => {
    let shouldFail = false;
    setReviewedWorktreeSessionManager({
      getActionToken: () => ({ sessionId: "sess-42", kind: "worktree-dismiss" }),
      consumeActionToken: () => ({ sessionId: "sess-42", kind: "worktree-dismiss" }),
      resolve: (): undefined => undefined,
      getPersistedSession: () => ({ name: "ux-fix" }),
      dismissWorktree: async () => shouldFail
        ? "Error: branch deletion failed."
        : "🗑️ [ux-fix] Discarded: branch `agent/ux-fix` and its worktree were permanently deleted.",
    } as any);

    const handler = createCallbackHandler();
    const success = createCtx("token-dismiss");
    const successResult = await handler.handler(success.ctx as any);

    assert.deepEqual(successResult, { handled: true });
    assert.deepEqual(success.editedMessages, []);
    assert.equal(success.buttonMarkupEdits, 1);
    assert.equal(success.buttonsCleared, 1);
    // The 🗑️ notice is the one answer: no extra reply.
    assert.deepEqual(success.replies, []);

    shouldFail = true;
    const failure = createCtx("token-dismiss");
    const failureResult = await handler.handler(failure.ctx as any);

    assert.deepEqual(failureResult, { handled: true });
    assert.deepEqual(failure.editedMessages, []);
    assert.equal(failure.buttonsCleared, 0);
    assert.deepEqual(failure.replies, ["❌ [ux-fix] Discard failed: branch deletion failed."]);
  });

  it("answers and re-offers the decision when a button action throws after its token was spent", async () => {
    const reoffers: string[] = [];
    setReviewedWorktreeSessionManager({
      getActionToken: () => ({ sessionId: "sess-42", kind: "worktree-dismiss" }),
      consumeActionToken: () => ({ sessionId: "sess-42", kind: "worktree-dismiss" }),
      resolve: (): undefined => undefined,
      getPersistedSession: () => ({ name: "ux-fix" }),
      dismissWorktree: async () => { throw new Error("index.lock exists"); },
      reofferWorktreeDecision: async (_ref: string, failure: string) => { reoffers.push(failure); return false; },
    } as any);

    const state = createCtx("token-dismiss-throws");
    const result = await createCallbackHandler().handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.deepEqual(reoffers, ["Discard failed: index.lock exists."]);
    assert.deepEqual(state.replies, ["❌ [ux-fix] Discard failed: index.lock exists."]);
  });

  it("keeps a successful merge a success when only its confirmation reply fails", async () => {
    const reoffers: string[] = [];
    setReviewedWorktreeSessionManager({
      getActionToken: () => ({ sessionId: "sess-42", kind: "worktree-merge" }),
      consumeActionToken: () => ({ sessionId: "sess-42", kind: "worktree-merge" }),
      resolve: (): undefined => undefined,
      getPersistedSession: () => ({ name: "ux-fix" }),
      queueOrchestratorContext: () => true,
      reofferWorktreeDecision: async (_ref: string, failure: string) => { reoffers.push(failure); return true; },
    } as any);
    const handler = createCallbackHandler("telegram", {
      makeAgentMergeTool: () => ({
        // Nothing was posted, so the handler replies with the first line itself.
        execute: async () => createToolResult("ℹ️ [ux-fix] Already merged.", true, false),
      }) as any,
    });

    const state = createCtx("token-merge-reply-fails", "telegram", { replyError: new Error("chat unavailable") });
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.deepEqual(reoffers, [], "no \"Merge failed\" re-offer for a merge that succeeded");
  });

  it("answers when a non-worktree button action throws after its token was spent", async () => {
    setReviewedWorktreeSessionManager({
      getActionToken: () => ({ sessionId: "sess-42", kind: "worktree-decide-later" }),
      consumeActionToken: () => ({ sessionId: "sess-42", kind: "worktree-decide-later" }),
      resolve: (): undefined => undefined,
      getPersistedSession: () => ({ name: "ux-fix" }),
      snoozeWorktreeDecision: () => { throw new Error("store unavailable"); },
    } as any);

    const state = createCtx("token-snooze-throws");
    const result = await createCallbackHandler().handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(state.replies.length, 1);
    assert.match(state.replies[0] ?? "", /^❌ \[ux-fix\] .*store unavailable/);
  });

  it("offers New PR after a PR button found its PR closed, and the New PR button opens a fresh one", async () => {
    const reoffers: Array<{ failure: string; closedPr?: boolean }> = [];
    const prCalls: Array<Record<string, unknown>> = [];
    let token: Record<string, unknown> = { sessionId: "sess-42", kind: "worktree-update-pr" };
    setReviewedWorktreeSessionManager({
      getActionToken: () => token,
      consumeActionToken: () => token,
      resolve: (): undefined => undefined,
      getPersistedSession: () => ({ name: "ux-fix" }),
      queueOrchestratorContext: () => true,
      reofferWorktreeDecision: async (_ref: string, failure: string, options: { closedPr?: boolean }) => {
        reoffers.push({ failure, closedPr: options.closedPr });
        return true;
      },
    } as any);
    const closed = createToolResult("⚠️ A PR exists but was closed without merging: https://github.com/example/repo/pull/42\n\nWhat would you like to do?", false);
    const handler = createCallbackHandler("telegram", {
      makeAgentPrTool: () => ({
        execute: async (_id: string, params: Record<string, unknown>) => {
          prCalls.push(params);
          return params.force_new ? createToolResult("ℹ️ [ux-fix] PR opened: https://github.com/example/repo/pull/43", true) : closed;
        },
      }) as any,
    });

    const sync = createCtx("token-sync-pr");
    assert.deepEqual(await handler.handler(sync.ctx as any), { handled: true });
    assert.deepEqual(reoffers, [{ failure: "PR failed: the earlier PR was closed without merging: https://github.com/example/repo/pull/42", closedPr: true }]);
    assert.deepEqual(sync.replies, [], "the re-offered prompt is the one message");
    assert.deepEqual(prCalls, [{ ocaSessionId: "sess-42" }]);

    // The re-offered prompt's New PR button carries `prForceNew`.
    token = { sessionId: "sess-42", kind: "worktree-create-pr", prForceNew: true };
    const fresh = createCtx("token-new-pr");
    assert.deepEqual(await handler.handler(fresh.ctx as any), { handled: true });
    assert.deepEqual(prCalls[1], { ocaSessionId: "sess-42", force_new: true });
    assert.equal(reoffers.length, 1, "a successful New PR re-offers nothing");
  });

  it("turns a New PR press into a normal PR action when the PR was reopened or merged meanwhile", async () => {
    const prCalls: Array<Record<string, unknown>> = [];
    let reoffers = 0;
    const token = { sessionId: "sess-42", kind: "worktree-create-pr", prForceNew: true };
    setReviewedWorktreeSessionManager({
      getActionToken: () => token,
      consumeActionToken: () => token,
      resolve: (): undefined => undefined,
      getPersistedSession: () => ({ name: "ux-fix" }),
      queueOrchestratorContext: () => true,
      reofferWorktreeDecision: async () => { reoffers += 1; return true; },
    } as any);
    const handler = createCallbackHandler("telegram", {
      makeAgentPrTool: () => ({
        execute: async (_id: string, params: Record<string, unknown>) => {
          prCalls.push(params);
          return params.force_new
            ? { content: [{ type: "text", text: "⚠️ Cannot create new PR: A PR already exists for `agent/ux-fix` (open).\n\nExisting PR: https://github.com/example/repo/pull/42" }], meta: { success: false, state: "force_new_refused", prState: "open" } }
            : createToolResult("ℹ️ [ux-fix] PR updated: https://github.com/example/repo/pull/42", true);
        },
      }) as any,
    });

    const state = createCtx("token-new-pr");
    assert.deepEqual(await handler.handler(state.ctx as any), { handled: true });

    assert.deepEqual(prCalls, [{ ocaSessionId: "sess-42", force_new: true }, { ocaSessionId: "sess-42" }]);
    assert.equal(reoffers, 0, "the press ends as a sync, not as a failure");
    assert.deepEqual(state.replies, [], "the PR outcome notice is the one message");
    assert.equal(state.buttonsCleared, 1);
  });

  it("sends nothing while a re-offered prompt is still being delivered, and reports a late failure once", async () => {
    let lateResult: ((delivered: boolean) => void) | undefined;
    setReviewedWorktreeSessionManager({
      getActionToken: () => ({ sessionId: "sess-42", kind: "worktree-merge" }),
      consumeActionToken: () => ({ sessionId: "sess-42", kind: "worktree-merge" }),
      resolve: (): undefined => undefined,
      getPersistedSession: () => ({ name: "ux-fix" }),
      queueOrchestratorContext: () => true,
      reofferWorktreeDecision: async (_ref: string, _failure: string, options: { onLateResult?: (delivered: boolean) => void }) => {
        lateResult = options.onLateResult;
        return "pending";
      },
    } as any);
    const handler = createCallbackHandler("telegram", {
      makeAgentMergeTool: () => ({ execute: async () => createToolResult("❌ Merge failed: the base moved.", false) }) as any,
    });

    const state = createCtx("token-merge");
    assert.deepEqual(await handler.handler(state.ctx as any), { handled: true });
    assert.deepEqual(state.replies, [], "the prompt in flight is the answer");
    assert.equal(state.buttonsCleared, 0);

    // The delivery fails after the handler answered: the plain line is sent then.
    assert.ok(lateResult);
    lateResult(false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(state.replies, ["❌ [ux-fix] Merge failed: the base moved."]);

    // A late success clears the spent controls instead and sends nothing more.
    const slow = createCtx("token-merge");
    assert.deepEqual(await handler.handler(slow.ctx as any), { handled: true });
    lateResult!(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(slow.replies, []);
    assert.equal(slow.buttonsCleared, 1);
  });

  it("answers a Resume button on a session that already runs without sending it a message", async () => {
    const sent: string[] = [];
    const running = createStubSession({ id: "sess-42", name: "ux-fix", status: "running", sendMessage: async (text: string) => { sent.push(text); } });
    let token: Record<string, unknown> = { sessionId: "sess-42", kind: "session-resume" };
    setSessionManager({
      getActionToken: () => token,
      consumeActionToken: () => token,
      resolve: () => running,
      getPersistedSession: (): undefined => undefined,
      notifySession: () => {},
    } as any);

    const plain = createCtx("token-resume");
    assert.deepEqual(await createCallbackHandler().handler(plain.ctx as any), { handled: true });
    assert.deepEqual(plain.replies, ["ℹ️ [ux-fix] Already running."]);
    assert.deepEqual(sent, [], "no \"Continue where you left off.\" for a session that runs");

    // A button with its own instruction (Commit changes) still delivers it.
    token = { sessionId: "sess-42", kind: "session-resume", launchPrompt: "Commit your changes." };
    const commit = createCtx("token-commit");
    assert.deepEqual(await createCallbackHandler().handler(commit.ctx as any), { handled: true });
    assert.deepEqual(sent, ["Commit your changes."]);
    assert.deepEqual(commit.replies, ["💬 [ux-fix] Message sent."]);
  });

  it("answers a second Discard button with the already-resolved reply and re-offers nothing", async () => {
    let reoffers = 0;
    let discarded = false;
    setReviewedWorktreeSessionManager({
      getActionToken: () => ({ sessionId: "sess-42", kind: "worktree-dismiss" }),
      consumeActionToken: () => ({ sessionId: "sess-42", kind: "worktree-dismiss" }),
      resolve: (): undefined => undefined,
      // Discarded by another writer between the button's own check and the discard.
      getPersistedSession: () => ({ name: "ux-fix", ...(discarded ? { worktreeLifecycle: { state: "dismissed" } } : {}) }),
      dismissWorktree: async () => {
        discarded = true;
        return "⚠️ [ux-fix] This decision was already resolved (discarded). Nothing was changed.";
      },
      reofferWorktreeDecision: async () => { reoffers += 1; return true; },
    } as any);

    const state = createCtx("token-dismiss");
    assert.deepEqual(await createCallbackHandler().handler(state.ctx as any), { handled: true });

    assert.deepEqual(state.replies, ["⚠️ [ux-fix] This decision was already resolved (discarded). Nothing was changed."]);
    assert.equal(state.buttonsCleared, 1, "the spent Discard button is removed");
    assert.equal(reoffers, 0);
  });

  it("answers a second Discard button that hits a raw error in user terms", async () => {
    let discarded = false;
    setReviewedWorktreeSessionManager({
      getActionToken: () => ({ sessionId: "sess-42", kind: "worktree-dismiss" }),
      consumeActionToken: () => ({ sessionId: "sess-42", kind: "worktree-dismiss" }),
      resolve: (): undefined => undefined,
      // Discarded by another writer between the button's own check and the discard.
      getPersistedSession: () => ({ name: "ux-fix", ...(discarded ? { worktreeLifecycle: { state: "dismissed" } } : {}) }),
      dismissWorktree: async () => {
        discarded = true;
        return "Error: The session's repository was not found.";
      },
      reofferWorktreeDecision: async () => { throw new Error("nothing is left to re-offer"); },
    } as any);

    const state = createCtx("token-dismiss");
    assert.deepEqual(await createCallbackHandler().handler(state.ctx as any), { handled: true });

    assert.deepEqual(state.replies, ["❌ [ux-fix] The session's repository was not found."]);
    assert.equal(state.buttonsCleared, 1);
  });

  it("uses the same text-result predicate for discard prompt cleanup and replies", async () => {
    const cases = [
      { result: "Error: branch deletion failed.", success: false, reply: "❌ [ux-fix] Discard failed: branch deletion failed." },
      { result: "Error without colon still comes from an internal failure path.", success: false, reply: "❌ [ux-fix] Discard failed: Error without colon still comes from an internal failure path." },
      { result: "❌ Branch deletion failed.", success: false, reply: "❌ [ux-fix] Discard failed: Branch deletion failed." },
      { result: "⚠️ Discard skipped because worktree state changed.", success: false, reply: "❌ [ux-fix] Discard failed: Discard skipped because worktree state changed." },
    ];

    for (const testCase of cases) {
      setReviewedWorktreeSessionManager({
        getActionToken: () => ({ sessionId: "sess-42", kind: "worktree-dismiss" }),
        consumeActionToken: () => ({ sessionId: "sess-42", kind: "worktree-dismiss" }),
        resolve: (): undefined => undefined,
        getPersistedSession: () => ({ name: "ux-fix" }),
        dismissWorktree: async () => testCase.result,
      } as any);

      const handler = createCallbackHandler();
      const state = createCtx("token-dismiss");
      const result = await handler.handler(state.ctx as any);

      assert.deepEqual(result, { handled: true });
      assert.equal(state.buttonsCleared, testCase.success ? 1 : 0, testCase.result);
      assert.deepEqual(state.editedMessages, testCase.success ? ["🗑️ Discarded for [ux-fix]"] : [], testCase.result);
      assert.equal(state.replies[0], testCase.reply);
    }
  });

  it("clears Discord worktree components without replacing the prompt text", async () => {
    setReviewedWorktreeSessionManager({
      getActionToken: () => ({ sessionId: "sess-42", kind: "worktree-decide-later" }),
      consumeActionToken: () => ({ sessionId: "sess-42", kind: "worktree-decide-later" }),
      resolve: (): undefined => undefined,
      getPersistedSession: () => ({ name: "ux-fix" }),
      snoozeWorktreeDecision: () => "⏭️ [ux-fix] Reminder snoozed 24h for `agent/ux-fix`.",
    } as any);

    const clearedMessages: Array<{ text?: string }> = [];
    const replies: Array<{ text: string; ephemeral?: boolean }> = [];
    const ctx = {
      channel: "discord" as const,
      auth: { isAuthorizedSender: true },
      interaction: { payload: "token-snooze" },
      respond: {
        clearComponents: async ({ text }: { text?: string } = {}) => {
          clearedMessages.push({ text });
        },
        reply: async ({ text, ephemeral }: { text: string; ephemeral?: boolean }) => {
          replies.push({ text, ephemeral });
        },
      },
    };

    const handler = createCallbackHandler("discord");
    const result = await handler.handler(ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.deepEqual(clearedMessages, [{ text: undefined }]);
    assert.deepEqual(replies, [{ text: "⏭️ [ux-fix] Reminder snoozed 24h for `agent/ux-fix`.", ephemeral: true }]);
  });

  it("clears Telegram worktree buttons without editing prompt text when markup edit is unavailable", async () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => { warnings.push(String(message)); };

    try {
      setReviewedWorktreeSessionManager({
        getActionToken: () => ({ sessionId: "sess-42", kind: "worktree-decide-later" }),
        consumeActionToken: () => ({ sessionId: "sess-42", kind: "worktree-decide-later" }),
        resolve: (): undefined => undefined,
        getPersistedSession: () => ({ name: "ux-fix" }),
        snoozeWorktreeDecision: () => "⏭️ [ux-fix] Reminder snoozed 24h for `agent/ux-fix`.",
      } as any);

      const replies: string[] = [];
      let buttonsCleared = 0;
      const ctx = {
        channel: "telegram" as const,
        auth: { isAuthorizedSender: true },
        callback: { payload: "token-snooze" },
        respond: {
          editMessage: async () => {
            throw new Error("telegram edit failed");
          },
          clearButtons: async () => { buttonsCleared++; },
          reply: async ({ text }: { text: string }) => { replies.push(text); },
        },
      };

      const handler = createCallbackHandler();
      const result = await handler.handler(ctx as any);

      assert.deepEqual(result, { handled: true });
      assert.equal(buttonsCleared, 1);
      assert.deepEqual(replies, ["⏭️ [ux-fix] Reminder snoozed 24h for `agent/ux-fix`."]);
      assert.deepEqual(warnings, []);
    } finally {
      console.warn = originalWarn;
    }
  });

  it("still replies when clearing Discord worktree components fails", async () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => { warnings.push(String(message)); };

    try {
      setReviewedWorktreeSessionManager({
        getActionToken: () => ({ sessionId: "sess-42", kind: "worktree-decide-later" }),
        consumeActionToken: () => ({ sessionId: "sess-42", kind: "worktree-decide-later" }),
        resolve: (): undefined => undefined,
        getPersistedSession: () => ({ name: "ux-fix" }),
        snoozeWorktreeDecision: () => "⏭️ [ux-fix] Reminder snoozed 24h for `agent/ux-fix`.",
      } as any);

      const replies: string[] = [];
      let buttonsCleared = 0;
      const ctx = {
        channel: "discord" as const,
        auth: { isAuthorizedSender: true },
        interaction: { kind: "button", data: "code-agent:token-snooze", namespace: "code-agent", payload: "token-snooze" },
        respond: {
          clearComponents: async () => {
            buttonsCleared++;
            throw new Error("clearComponents failed");
          },
          reply: async ({ text }: { text: string }) => { replies.push(text); },
        },
      };

      const handler = createCallbackHandler("discord");
      const result = await handler.handler(ctx as any);

      assert.deepEqual(result, { handled: true });
      assert.equal(buttonsCleared, 1);
      assert.deepEqual(replies, ["⏭️ [ux-fix] Reminder snoozed 24h for `agent/ux-fix`."]);
      assert.match(warnings[0], /Failed to clear Discord worktree components: clearComponents failed/);
    } finally {
      console.warn = originalWarn;
    }
  });

  it("ignores Discord editMessage failures because worktree cleanup does not edit message text", async () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => { warnings.push(String(message)); };

    try {
      setReviewedWorktreeSessionManager({
        getActionToken: () => ({ sessionId: "sess-42", kind: "worktree-decide-later" }),
        consumeActionToken: () => ({ sessionId: "sess-42", kind: "worktree-decide-later" }),
        resolve: (): undefined => undefined,
        getPersistedSession: () => ({ name: "ux-fix" }),
        snoozeWorktreeDecision: () => "⏭️ [ux-fix] Reminder snoozed 24h for `agent/ux-fix`.",
      } as any);

      const replies: string[] = [];
      let buttonsCleared = 0;
      const ctx = {
        channel: "discord" as const,
        auth: { isAuthorizedSender: true },
        interaction: { kind: "button", data: "code-agent:token-snooze", namespace: "code-agent", payload: "token-snooze" },
        respond: {
          editMessage: async () => {
            throw new Error("edit failed");
          },
          clearComponents: async () => { buttonsCleared++; },
          reply: async ({ text }: { text: string }) => { replies.push(text); },
        },
      };

      const handler = createCallbackHandler("discord");
      const result = await handler.handler(ctx as any);

      assert.deepEqual(result, { handled: true });
      assert.equal(buttonsCleared, 1);
      assert.deepEqual(replies, ["⏭️ [ux-fix] Reminder snoozed 24h for `agent/ux-fix`."]);
      assert.deepEqual(warnings, []);
    } finally {
      console.warn = originalWarn;
    }
  });

  it("does not edit Discord worktree prompt text when button clearing fails", async () => {
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (message?: unknown) => { warnings.push(String(message)); };

    try {
      setReviewedWorktreeSessionManager({
        getActionToken: () => ({ sessionId: "sess-42", kind: "worktree-decide-later" }),
        consumeActionToken: () => ({ sessionId: "sess-42", kind: "worktree-decide-later" }),
        resolve: (): undefined => undefined,
        getPersistedSession: () => ({ name: "ux-fix" }),
        snoozeWorktreeDecision: () => "⏭️ [ux-fix] Reminder snoozed 24h for `agent/ux-fix`.",
      } as any);

      const replies: string[] = [];
      const editedMessages: string[] = [];
      let clearAttempts = 0;
      const ctx = {
        channel: "discord" as const,
        auth: { isAuthorizedSender: true },
        interaction: { kind: "button", data: "code-agent:token-snooze", namespace: "code-agent", payload: "token-snooze" },
        respond: {
          editMessage: async ({ text }: { text: string }) => { editedMessages.push(text); },
          clearComponents: async () => {
            clearAttempts++;
            throw new Error("clear failed");
          },
          reply: async ({ text }: { text: string }) => { replies.push(text); },
        },
      };

      const handler = createCallbackHandler("discord");
      const result = await handler.handler(ctx as any);

      assert.deepEqual(result, { handled: true });
      assert.deepEqual(editedMessages, []);
      assert.equal(clearAttempts, 1);
      assert.deepEqual(replies, ["⏭️ [ux-fix] Reminder snoozed 24h for `agent/ux-fix`."]);
      assert.match(warnings[0], /Failed to clear Discord worktree components: clear failed/);
    } finally {
      console.warn = originalWarn;
    }
  });

  it("can be registered for Discord with the same action-token contract", async () => {
    setSessionManager({
      getActionToken: () => ({
        sessionId: "sess-discord",
        kind: "worktree-view-pr",
        targetUrl: "https://github.com/example/repo/pull/999",
      }),
      consumeActionToken: () => ({
        sessionId: "sess-discord",
        kind: "worktree-view-pr",
        targetUrl: "https://github.com/example/repo/pull/999",
      }),
      getPersistedSession: () => ({ worktreePrUrl: "https://github.com/example/repo/pull/999" }),
    } as any);

    const handler = createCallbackHandler("discord");
    const state = createCtx("discord-token", "discord");
    const result = await handler.handler(state.ctx as any);

    assert.equal(handler.channel, "discord");
    assert.deepEqual(result, { handled: true });
    assert.equal(state.componentsCleared, 0);
    assert.equal(state.replies[0], "ℹ️ PR: https://github.com/example/repo/pull/999");
  });

  it("launches a plan-only session from plan-offer actions", async () => {
    const launches: Array<Record<string, unknown>> = [];
    setSessionManager({
      getActionToken: () => ({
        sessionId: "plugin-readiness-v2026.5.18",
        kind: "plan-offer-start",
        route: {
          provider: "telegram",
          target: TELEGRAM_FORUM_TARGET,
          threadId: TELEGRAM_FORUM_THREAD_ID,
          sessionKey: TELEGRAM_FORUM_SESSION_KEY,
        },
        launchName: "plugin-readiness-v2026.5.18",
        launchPrompt: "Plan the required follow-up.",
        launchWorkdir: "/home/alice/workspace/openclaw-code-agent",
        launchWorktreeStrategy: "auto-pr",
      }),
      consumeActionToken: () => ({
        sessionId: "plugin-readiness-v2026.5.18",
        kind: "plan-offer-start",
        route: {
          provider: "telegram",
          target: TELEGRAM_FORUM_TARGET,
          threadId: TELEGRAM_FORUM_THREAD_ID,
          sessionKey: TELEGRAM_FORUM_SESSION_KEY,
        },
        launchName: "plugin-readiness-v2026.5.18",
        launchPrompt: "Plan the required follow-up.",
        launchWorkdir: "/home/alice/workspace/openclaw-code-agent",
        launchWorktreeStrategy: "auto-pr",
      }),
      launchPlanOffer: (args: Record<string, unknown>) => {
        launches.push(args);
        return { id: "sess-plan", name: "plugin-readiness-v2026.5.18" };
      },
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("token-plan-offer-start");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(state.buttonsCleared, 1);
    assert.equal(state.buttonMarkupEdits, 1);
    assert.equal((launches[0]?.route as { threadId?: string })?.threadId, TELEGRAM_FORUM_THREAD_ID);
    assert.equal((launches[0]?.route as { sessionKey?: string })?.sessionKey, TELEGRAM_FORUM_SESSION_KEY);
    assert.equal(launches[0]?.name, "plugin-readiness-v2026.5.18");
    assert.equal(launches[0]?.prompt, "Plan the required follow-up.");
    assert.equal(launches[0]?.workdir, "/home/alice/workspace/openclaw-code-agent");
    assert.equal(launches[0]?.worktreeStrategy, "auto-pr");
    assert.equal(launches[0]?.launchProvenance, "human-approved-plan-offer");
    // The 🚀 Launched notice in the offer's chat is the one answer.
    assert.deepEqual(state.replies, []);
  });

  it("consumes Telegram forum-topic Start Plan callbacks without surfacing raw callback text", async () => {
    const rawCallback = "code-agent:2d1bab1c-ce69-4bdb-ae5c-782504ec686e";
    const launches: Array<Record<string, unknown>> = [];
    setSessionManager({
      getActionToken: (tokenId: string) => {
        assert.equal(tokenId, "2d1bab1c-ce69-4bdb-ae5c-782504ec686e");
        return {
          sessionId: "plugin-readiness-v2026.6.1",
          kind: "plan-offer-start",
          route: {
            provider: "telegram",
            accountId: "default",
            target: TELEGRAM_FORUM_TARGET,
            threadId: TELEGRAM_FORUM_THREAD_ID,
            sessionKey: "agent:main:cron:investigation-offer",
          },
          launchName: "plugin-readiness-v2026.6.1",
          launchPrompt: "Plan the required follow-up.",
          launchWorkdir: "/home/alice/workspace/openclaw-code-agent",
          launchWorktreeStrategy: "auto-pr",
        };
      },
      consumeActionToken: (tokenId: string) => {
        assert.equal(tokenId, "2d1bab1c-ce69-4bdb-ae5c-782504ec686e");
        return {
          sessionId: "plugin-readiness-v2026.6.1",
          kind: "plan-offer-start",
          route: {
            provider: "telegram",
            accountId: "default",
            target: TELEGRAM_FORUM_TARGET,
            threadId: TELEGRAM_FORUM_THREAD_ID,
            sessionKey: "agent:main:cron:investigation-offer",
          },
          launchName: "plugin-readiness-v2026.6.1",
          launchPrompt: "Plan the required follow-up.",
          launchWorkdir: "/home/alice/workspace/openclaw-code-agent",
          launchWorktreeStrategy: "auto-pr",
        };
      },
      launchPlanOffer: (args: Record<string, unknown>) => {
        launches.push(args);
        return { id: "sess-plan-661", name: "plugin-readiness-v2026.6.1" };
      },
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("ignored", "telegram", {
      telegramCallback: {
        data: rawCallback,
        payload: "2d1bab1c-ce69-4bdb-ae5c-782504ec686e",
      },
    });
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(state.buttonMarkupEdits, 1);
    assert.equal(state.buttonsCleared, 1);
    assert.equal((launches[0]?.route as { target?: string })?.target, TELEGRAM_FORUM_TARGET);
    assert.equal((launches[0]?.route as { threadId?: string })?.threadId, TELEGRAM_FORUM_THREAD_ID);
    assert.equal((launches[0]?.route as { sessionKey?: string })?.sessionKey, "agent:main:cron:investigation-offer");
    assert.equal(launches[0]?.worktreeStrategy, "auto-pr");
    assert.equal(launches[0]?.launchProvenance, "human-approved-plan-offer");
    assert.deepEqual(state.replies, []);
    assert.doesNotMatch(state.replies.join("\n"), /code-agent:2d1bab1c/);
  });

  it("consumes Telegram forum-topic Dismiss callbacks without launching a plan", async () => {
    let consumed = 0;
    let launchCount = 0;
    setSessionManager({
      getActionToken: () => ({
        sessionId: "plugin-readiness-v2026.6.1",
        kind: "plan-offer-dismiss",
        route: {
          provider: "telegram",
          target: TELEGRAM_FORUM_TARGET,
          threadId: TELEGRAM_FORUM_THREAD_ID,
          sessionKey: TELEGRAM_FORUM_SESSION_KEY,
        },
      }),
      consumeActionToken: () => {
        consumed++;
        return {
          sessionId: "plugin-readiness-v2026.6.1",
          kind: "plan-offer-dismiss",
          route: {
            provider: "telegram",
            target: TELEGRAM_FORUM_TARGET,
            threadId: TELEGRAM_FORUM_THREAD_ID,
            sessionKey: TELEGRAM_FORUM_SESSION_KEY,
          },
        };
      },
      launchPlanOffer: () => {
        launchCount++;
        return { id: "unexpected" };
      },
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("dismiss-token", "telegram", {
      telegramCallback: {
        data: "code-agent:dismiss-token",
        payload: "dismiss-token",
      },
    });
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(consumed, 1);
    assert.equal(launchCount, 0);
    assert.equal(state.buttonMarkupEdits, 1);
    assert.equal(state.buttonsCleared, 1);
    assert.equal(state.replies[0], "⏭️ Plan offer dismissed.");
  });

  it("saves repo policy, clears only button markup, and continues the stored launch", async () => {
    const calls: string[] = [];
    const token = {
      sessionId: "repo-policy:/repo",
      kind: "repo-policy-set" as const,
      route: {
        provider: "telegram",
        target: TELEGRAM_FORUM_TARGET,
        threadId: TELEGRAM_FORUM_THREAD_ID,
        sessionKey: TELEGRAM_FORUM_SESSION_KEY,
      },
      repoPolicy: "pr-required" as const,
      repoPolicyWorkdir: "/repo",
      launchPrompt: "Ship isolated changes",
      launchWorkdir: "/repo",
      launchName: "ship-isolated",
      launchModel: "gpt-5.5",
      launchReasoningEffort: "high" as const,
      launchFastMode: true,
      launchHarness: "codex",
      launchResumeWorktreeFrom: "stable-session-1",
      launchSessionIdOverride: "stable-session-1",
      launchRewindTurns: 2,
      launchWorktreeStrategy: "delegate" as const,
      launchOriginAgentId: "agent-main",
    };

    setSessionManager({
      getActionToken: () => token,
      consumeActionToken: () => token,
      resolve: (): undefined => undefined,
      getPersistedSession: (): undefined => undefined,
      setRepoPolicy: (workdir: string, policy: string) => {
        calls.push(`set:${workdir}:${policy}`);
        return { policy };
      },
      clearRepoPolicyChoiceTokens: (sessionId: string) => {
        calls.push(`clear:${sessionId}`);
      },
      launchAfterRepoPolicyChoice: (args: Record<string, unknown>) => {
        calls.push(`launch:${args.prompt}:${args.harness}`);
        assert.equal(args.prompt, "Ship isolated changes");
        assert.equal(args.workdir, "/repo");
        assert.equal(args.model, "gpt-5.5");
        assert.equal(args.reasoningEffort, "high");
        assert.equal(args.fastMode, true);
        assert.equal(args.harness, "codex");
        assert.equal(args.resumeWorktreeFrom, "stable-session-1");
        assert.equal(args.sessionIdOverride, "stable-session-1");
        assert.equal(args.rewindTurns, 2);
        assert.equal(args.worktreeStrategy, "delegate");
        assert.equal(args.originAgentId, "agent-main");
        return {
          session: { id: "sess-1", name: "ship-isolated" },
          text: "Session launched successfully\nID: sess-1",
        };
      },
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("token-policy", "telegram", {
      telegramCallback: {
        messageText: "Repo policy prompt with historical context",
      },
    });
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.deepEqual(calls, [
      "set:/repo:pr-required",
      "clear:repo-policy:/repo",
      "launch:Ship isolated changes:codex",
    ]);
    assert.equal(state.buttonMarkupEdits, 1);
    assert.equal(state.buttonsCleared, 1);
    assert.deepEqual(state.editedMessages, []);
    // The `🚀 [name] Launched` notice follows: no launch summary in the reply.
    assert.equal(state.replies[0], "🧭 Repo policy saved: Require PR.");
    assert.equal(state.replies.length, 1);
  });

  it("invalidates sibling repo policy tokens after one policy choice succeeds", async () => {
    const store = new SessionActionTokenStore(() => {}, 100);
    const route = {
      provider: "telegram",
      target: TELEGRAM_FORUM_TARGET,
      threadId: TELEGRAM_FORUM_THREAD_ID,
      sessionKey: TELEGRAM_FORUM_SESSION_KEY,
    };
    const baseTokenOptions = {
      route,
      repoPolicyWorkdir: "/repo",
      launchPrompt: "Ship isolated changes",
      launchWorkdir: "/repo",
    };
    const prRequiredToken = store.createActionToken("repo-policy:/repo", "repo-policy-set", {
      ...baseTokenOptions,
      repoPolicy: "pr-required",
    });
    const neverPrToken = store.createActionToken("repo-policy:/repo", "repo-policy-set", {
      ...baseTokenOptions,
      repoPolicy: "never-pr",
    });
    const outputToken = store.createActionToken("repo-policy:/repo", "view-output");

    const calls: string[] = [];
    setSessionManager({
      getActionToken: (tokenId: string) => store.getActionToken(tokenId),
      consumeActionToken: (tokenId: string) => store.consumeActionToken(tokenId),
      clearRepoPolicyChoiceTokens: (sessionId: string) => {
        calls.push(`clear:${sessionId}`);
        store.deleteActionTokensForSessionByKind(sessionId, "repo-policy-set");
      },
      resolve: (): undefined => undefined,
      getPersistedSession: (): undefined => undefined,
      setRepoPolicy: (workdir: string, policy: string) => {
        calls.push(`set:${workdir}:${policy}`);
        return { policy };
      },
      launchAfterRepoPolicyChoice: (args: Record<string, unknown>) => {
        calls.push(`launch:${args.prompt}`);
        return {
          session: { id: "sess-1", name: "ship-isolated" },
          text: "Session launched successfully\nID: sess-1",
        };
      },
    } as any);

    const handler = createCallbackHandler();
    const firstState = createCtx(prRequiredToken.id, "telegram");
    const firstResult = await handler.handler(firstState.ctx as any);

    assert.deepEqual(firstResult, { handled: true });
    assert.deepEqual(calls, [
      "set:/repo:pr-required",
      "clear:repo-policy:/repo",
      "launch:Ship isolated changes",
    ]);
    assert.equal(firstState.buttonMarkupEdits, 1);
    assert.equal(firstState.buttonsCleared, 1);
    assert.match(firstState.replies[0], /Repo policy saved: Require PR/);
    assert.equal(store.getActionToken(outputToken.id)?.id, outputToken.id);

    const secondState = createCtx(neverPrToken.id, "telegram");
    const secondResult = await handler.handler(secondState.ctx as any);

    assert.deepEqual(secondResult, { handled: true });
    assert.deepEqual(calls, [
      "set:/repo:pr-required",
      "clear:repo-policy:/repo",
      "launch:Ship isolated changes",
    ]);
    assert.equal(secondState.buttonMarkupEdits, 0);
    assert.equal(secondState.buttonsCleared, 1);
    assert.equal(secondState.replies[0], "⚠️ This button has expired or was already used.");
  });

  it("rejects stale repo policy callback tokens when PR automation is unavailable", async () => {
    const calls: string[] = [];
    const token = {
      sessionId: "repo-policy:/repo",
      kind: "repo-policy-set" as const,
      route: {
        provider: "telegram",
        target: TELEGRAM_FORUM_TARGET,
        threadId: TELEGRAM_FORUM_THREAD_ID,
        sessionKey: TELEGRAM_FORUM_SESSION_KEY,
      },
      repoPolicy: "pr-required" as const,
      repoPolicyWorkdir: "/repo",
      launchPrompt: "Ship isolated changes",
      launchWorkdir: "/repo",
    };

    setSessionManager({
      getActionToken: () => token,
      consumeActionToken: () => token,
      resolve: (): undefined => undefined,
      getPersistedSession: (): undefined => undefined,
      resolveRepoPolicy: () => ({
        identity: {
          key: "/repo|https://gitlab.com/example/repo",
          repoRoot: "/repo",
          remoteUrl: "https://gitlab.com/example/repo",
          provider: "unsupported",
        },
        source: "unknown",
        provider: "unsupported",
        prAvailable: false,
      }),
      setRepoPolicy: (workdir: string, policy: string) => {
        calls.push(`set:${workdir}:${policy}`);
        return { policy };
      },
      launchAfterRepoPolicyChoice: () => {
        throw new Error("should not launch");
      },
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("token-policy-stale-pr", "telegram");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.deepEqual(calls, []);
    assert.equal(state.buttonMarkupEdits, 1);
    assert.equal(state.buttonsCleared, 1);
    assert.deepEqual(state.editedMessages, []);
    assert.match(state.replies[0], /Policy pr-required requires PR automation/);
  });

  it("clears repo policy buttons when the repo cannot be resolved", async () => {
    const token = {
      sessionId: "repo-policy:/missing",
      kind: "repo-policy-set" as const,
      route: {
        provider: "telegram",
        target: TELEGRAM_FORUM_TARGET,
        threadId: TELEGRAM_FORUM_THREAD_ID,
        sessionKey: TELEGRAM_FORUM_SESSION_KEY,
      },
      repoPolicy: "pr-required" as const,
      repoPolicyWorkdir: "/missing",
      launchPrompt: "Ship isolated changes",
      launchWorkdir: "/missing",
    };

    setSessionManager({
      getActionToken: () => token,
      consumeActionToken: () => token,
      resolve: (): undefined => undefined,
      getPersistedSession: (): undefined => undefined,
      setRepoPolicy: (): undefined => undefined,
      launchAfterRepoPolicyChoice: () => {
        throw new Error("should not launch");
      },
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("token-policy-missing", "telegram");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(state.buttonMarkupEdits, 1);
    assert.equal(state.buttonsCleared, 1);
    assert.deepEqual(state.editedMessages, []);
    assert.match(state.replies[0], /Could not resolve a git repository for \/missing/);
  });

  it("clears repo policy buttons when the deferred launch fails", async () => {
    const token = {
      sessionId: "repo-policy:/repo",
      kind: "repo-policy-set" as const,
      route: {
        provider: "telegram",
        target: TELEGRAM_FORUM_TARGET,
        threadId: TELEGRAM_FORUM_THREAD_ID,
        sessionKey: TELEGRAM_FORUM_SESSION_KEY,
      },
      repoPolicy: "pr-required" as const,
      repoPolicyWorkdir: "/repo",
      launchPrompt: "Ship isolated changes",
      launchWorkdir: "/repo",
    };

    setSessionManager({
      getActionToken: () => token,
      consumeActionToken: () => token,
      resolve: (): undefined => undefined,
      getPersistedSession: (): undefined => undefined,
      setRepoPolicy: () => ({ policy: "pr-required" }),
      clearRepoPolicyChoiceTokens: () => {},
      launchAfterRepoPolicyChoice: () => {
        throw new Error("spawn unavailable");
      },
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("token-policy-launch-fails", "telegram");
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(state.buttonMarkupEdits, 1);
    assert.equal(state.buttonsCleared, 1);
    assert.deepEqual(state.editedMessages, []);
    assert.match(state.replies[0], /^❌ (\[[^\]]+\] )?Repo policy saved, but the launch failed: spawn unavailable$/);
  });

  it("edits Telegram message markup as a fallback when plan-offer editButtons is unavailable", async () => {
    const launches: Array<Record<string, unknown>> = [];
    setSessionManager({
      getActionToken: () => ({
        sessionId: "plugin-readiness-v2026.5.28",
        kind: "plan-offer-start",
        route: {
          provider: "telegram",
          target: TELEGRAM_FORUM_TARGET,
          threadId: TELEGRAM_FORUM_THREAD_ID,
          sessionKey: TELEGRAM_FORUM_SESSION_KEY,
        },
        launchName: "plugin-readiness-v2026.5.28",
        launchPrompt: "Plan the required follow-up.",
        launchWorkdir: "/home/alice/workspace/openclaw-code-agent",
        launchWorktreeStrategy: "auto-pr",
      }),
      consumeActionToken: () => ({
        sessionId: "plugin-readiness-v2026.5.28",
        kind: "plan-offer-start",
        route: {
          provider: "telegram",
          target: TELEGRAM_FORUM_TARGET,
          threadId: TELEGRAM_FORUM_THREAD_ID,
          sessionKey: TELEGRAM_FORUM_SESSION_KEY,
        },
        launchName: "plugin-readiness-v2026.5.28",
        launchPrompt: "Plan the required follow-up.",
        launchWorkdir: "/home/alice/workspace/openclaw-code-agent",
        launchWorktreeStrategy: "auto-pr",
      }),
      launchPlanOffer: (args: Record<string, unknown>) => {
        launches.push(args);
        return { id: "sess-plan-528", name: "plugin-readiness-v2026.5.28" };
      },
    } as any);

    const events: string[] = [];
    const replies: string[] = [];
    const editedMessages: string[] = [];
    let buttonsCleared = 0;
    const ctx = {
      channel: "telegram" as const,
      conversationId: `${TELEGRAM_FORUM_TARGET}:topic:${TELEGRAM_FORUM_THREAD_ID}`,
      auth: { isAuthorizedSender: true },
      callback: {
        data: "code-agent:plan-token",
        payload: "plan-token",
        chatId: TELEGRAM_FORUM_TARGET,
        messageText: "OpenClaw release monitor: v2026.6.1",
      },
      respond: {
        acknowledge: async () => { events.push("acknowledge"); },
        editMessage: async ({ text }: { text: string }) => { editedMessages.push(text); events.push("editMessage"); },
        clearButtons: async () => { buttonsCleared++; events.push("clearButtons"); },
        reply: async ({ text }: { text: string }) => { replies.push(text); events.push("reply"); },
      },
    };

    const handler = createCallbackHandler();
    const result = await handler.handler(ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(launches.length, 1);
    assert.deepEqual(editedMessages, ["OpenClaw release monitor: v2026.6.1"]);
    assert.equal(buttonsCleared, 1);
    assert.deepEqual(replies, []);
    assert.deepEqual(events, ["acknowledge", "editMessage", "clearButtons"]);
  });

  it("clears Start Plan buttons when the plan-offer launch fails after consuming the token", async () => {
    setSessionManager({
      getActionToken: () => ({
        sessionId: "plugin-readiness-v2026.5.28",
        kind: "plan-offer-start",
        route: {
          provider: "telegram",
          target: TELEGRAM_FORUM_TARGET,
          threadId: TELEGRAM_FORUM_THREAD_ID,
          sessionKey: TELEGRAM_FORUM_SESSION_KEY,
        },
        launchName: "plugin-readiness-v2026.5.28",
        launchPrompt: "Plan the required follow-up.",
        launchWorkdir: "/home/alice/workspace/openclaw-code-agent",
        launchWorktreeStrategy: "auto-pr",
      }),
      consumeActionToken: () => ({
        sessionId: "plugin-readiness-v2026.5.28",
        kind: "plan-offer-start",
        route: {
          provider: "telegram",
          target: TELEGRAM_FORUM_TARGET,
          threadId: TELEGRAM_FORUM_THREAD_ID,
          sessionKey: TELEGRAM_FORUM_SESSION_KEY,
        },
        launchName: "plugin-readiness-v2026.5.28",
        launchPrompt: "Plan the required follow-up.",
        launchWorkdir: "/home/alice/workspace/openclaw-code-agent",
        launchWorktreeStrategy: "auto-pr",
      }),
      launchPlanOffer: () => {
        throw new Error("workdir is unavailable");
      },
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("plan-token", "telegram", {
      telegramCallback: {
        data: "code-agent:plan-token",
        payload: "plan-token",
      },
    });
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(state.buttonMarkupEdits, 1);
    assert.equal(state.buttonsCleared, 1);
    assert.match(state.replies[0] ?? "", /^❌ (\[[^\]]+\] )?Planning session did not start: workdir is unavailable$/);
    assert.deepEqual(state.events, ["acknowledge", "editButtons", "clearButtons", "reply"]);
  });

  it("clears Start Plan buttons when consumed plan-offer tokens are missing launch context", async () => {
    let launchCount = 0;
    setSessionManager({
      getActionToken: () => ({
        sessionId: "plugin-readiness-v2026.5.28",
        kind: "plan-offer-start",
        route: {
          provider: "telegram",
          target: TELEGRAM_FORUM_TARGET,
          threadId: TELEGRAM_FORUM_THREAD_ID,
          sessionKey: TELEGRAM_FORUM_SESSION_KEY,
        },
      }),
      consumeActionToken: () => ({
        sessionId: "plugin-readiness-v2026.5.28",
        kind: "plan-offer-start",
        route: {
          provider: "telegram",
          target: TELEGRAM_FORUM_TARGET,
          threadId: TELEGRAM_FORUM_THREAD_ID,
          sessionKey: TELEGRAM_FORUM_SESSION_KEY,
        },
      }),
      launchPlanOffer: () => {
        launchCount++;
        return { id: "unexpected", name: "unexpected" };
      },
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("plan-token", "telegram", {
      telegramCallback: {
        data: "code-agent:plan-token",
        payload: "plan-token",
      },
    });
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(launchCount, 0);
    assert.equal(state.buttonMarkupEdits, 1);
    assert.equal(state.buttonsCleared, 1);
    assert.equal(state.replies[0], "⚠️ This action is missing the plan launch context.");
    assert.deepEqual(state.events, ["acknowledge", "editButtons", "clearButtons", "reply"]);
  });

  it("clears Start Plan buttons and reports when an already-started callback is retried", async () => {
    let consumes = 0;
    setSessionManager({
      getActionToken: () => ({
        sessionId: "plugin-readiness-v2026.5.28",
        kind: "plan-offer-start",
        consumedAt: Date.now(),
        route: {
          provider: "telegram",
          target: TELEGRAM_FORUM_TARGET,
          threadId: TELEGRAM_FORUM_THREAD_ID,
          sessionKey: TELEGRAM_FORUM_SESSION_KEY,
        },
      }),
      consumeActionToken: (): undefined => {
        consumes++;
        return undefined;
      },
      launchPlanOffer: () => {
        throw new Error("should not relaunch");
      },
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("plan-token", "telegram", {
      telegramCallback: {
        data: "code-agent:plan-token",
        payload: "plan-token",
      },
    });
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(consumes, 1);
    assert.equal(state.buttonMarkupEdits, 1);
    assert.equal(state.buttonsCleared, 1);
    assert.equal(state.replies[0], "⚠️ This button has expired or was already used.");
    assert.doesNotMatch(state.replies.join("\n"), /code-agent:plan-token/);
  });

  it("refuses a Telegram callback from a chat other than the one the token was sent to (N2)", async () => {
    let consumes = 0;
    setSessionManager({
      getActionToken: () => ({
        id: "t-other-chat",
        sessionId: "sess-1",
        kind: "worktree-merge",
        createdAt: Date.now(),
        route: { provider: "telegram", target: "-1009876543210" },
      }),
      consumeActionToken: (): undefined => { consumes++; return undefined; },
      resolve: (): undefined => undefined,
      getPersistedSession: (): undefined => undefined,
    } as any);
    const handler = createCallbackHandler();
    const state = createCtx("t-other-chat");
    const result = await handler.handler(state.ctx as any);
    assert.deepEqual(result, { handled: true });
    assert.equal(consumes, 0);
    assert.equal(state.replies[0], "🚫 This button belongs to another chat, account, or topic.");
  });

  it("refuses wrong-account/topic offer clicks without consuming or clearing the valid button", async () => {
    const store = new SessionActionTokenStore(() => undefined, 60_000);
    const token = store.createActionToken("offer", "plan-offer-dismiss", {
      route: { provider: "telegram", accountId: "default", target: TELEGRAM_FORUM_TARGET,
        threadId: TELEGRAM_FORUM_THREAD_ID },
    });
    let consumes = 0;
    const manager = {
      getActionToken: (id: string) => store.getActionToken(id),
      consumeActionToken: (id: string) => { consumes++; return store.consumeActionToken(id); },
    } satisfies Pick<SessionManager, "getActionToken" | "consumeActionToken">;
    // This action needs only the token methods; the full manager is intentionally absent.
    setSessionManager(manager as unknown as SessionManager);
    const handler = createCallbackHandler();
    const patches: Partial<PluginInteractiveTelegramHandlerContext>[] = [
      { accountId: "other" }, { accountId: undefined },
      { threadId: 7, conversationId: `${TELEGRAM_FORUM_TARGET}:topic:7` },
      { threadId: undefined, conversationId: TELEGRAM_FORUM_TARGET, isForum: false },
    ];
    for (const patch of patches) {
      const state = createCtx(token.id);
      const ctx = { ...state.ctx, ...patch } as PluginInteractiveTelegramHandlerContext;
      await handler.handler(ctx);
      assert.equal(consumes, 0);
      assert.equal(store.getActionToken(token.id)?.consumedAt, undefined);
      assert.equal(state.buttonsCleared, 0);
      assert.equal(state.buttonMarkupEdits, 0);
      assert.deepEqual(state.replies, ["🚫 This button belongs to another chat, account, or topic."]);
    }
    const valid = createCtx(token.id);
    await handler.handler(valid.ctx as PluginInteractiveTelegramHandlerContext);
    assert.equal(consumes, 1);
    assert.equal(valid.buttonsCleared, 1);
    assert.deepEqual(valid.replies, ["⏭️ Plan offer dismissed."]);
  });

  it("refuses a Discord callback from another channel than the token's (N2)", async () => {
    let consumes = 0;
    setSessionManager({
      getActionToken: () => ({
        id: "t-discord",
        sessionId: "sess-1",
        kind: "worktree-merge",
        createdAt: Date.now(),
        route: { provider: "discord", target: "channel:111111111111111111" },
      }),
      consumeActionToken: (): undefined => { consumes++; return undefined; },
      resolve: (): undefined => undefined,
      getPersistedSession: (): undefined => undefined,
    } as any);
    const handler = createCallbackHandler("discord");
    const state = createCtx("t-discord", "discord");
    (state.ctx as any).conversationId = "channel:222222222222222222";
    const result = await handler.handler(state.ctx as any);
    assert.deepEqual(result, { handled: true });
    assert.equal(consumes, 0);
    assert.equal(state.replies[0], "🚫 This button belongs to another chat.");
  });

  it("blocks unauthorized Telegram topic callbacks before consuming the token", async () => {
    let lookups = 0;
    let consumes = 0;
    setSessionManager({
      getActionToken: (): undefined => {
        lookups++;
        return undefined;
      },
      consumeActionToken: (): undefined => {
        consumes++;
        return undefined;
      },
    } as any);

    const handler = createCallbackHandler();
    const state = createCtx("approve-token", "telegram", { authorized: false });
    const result = await handler.handler(state.ctx as any);

    assert.deepEqual(result, { handled: true });
    assert.equal(lookups, 0);
    assert.equal(consumes, 0);
    assert.equal(state.replies[0], "🚫 Unauthorized.");
  });
});

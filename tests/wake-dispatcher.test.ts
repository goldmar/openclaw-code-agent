import "./test-env";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { WakeDispatcher, validateCompletionFollowupWakeSuccess, type WakeDispatcherOptions } from "../src/wake-dispatcher";
import {
  RuntimeDirectNotificationTransport,
  type DurableMessageBatchSendResult,
} from "../src/direct-notification-transport";
import { setPluginRuntime } from "../src/runtime-store";
import { buildWaitingForInputPayload } from "../src/session-notification-builders/waiting";
import { isBindingAdapterUnavailableRefusal, isSessionSendPolicyRefusal, wakeDeliveryExecutorInternals } from "../src/wake-delivery-executor";
import { computeSessionMetrics } from "../src/session-metrics";
import { formatStats } from "../src/format";
import { ROUTED_REPLY_RULE } from "../src/session-route";
import { SessionNotificationService } from "../src/session-notifications";
import { SessionLifecycleService } from "../src/session-lifecycle-service";
import { LAUNCH_OUTCOME_WINDOW_MS } from "../src/session";
import { createStubSession } from "./helpers";
import { formatOriginRouteWakeBlock } from "../src/session-route";
import type { SessionNotificationRequest } from "../src/wake-dispatcher";
import type { PersistedSessionInfo } from "../src/types";
import { SessionStore } from "../src/session-store";
import { sessionStoreStorageInternals } from "../src/session-store-storage";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

type FakeSession = {
  id: string;
  harnessSessionId?: string;
  route?: {
    provider?: string;
    accountId?: string;
    target?: string;
    threadId?: string;
    sessionKey?: string;
  };
  originChannel?: string;
  originThreadId?: string | number;
  originSessionKey?: string;
  originAgentId?: string;
};

function buildRoute(overrides: Partial<NonNullable<FakeSession["route"]>> = {}): NonNullable<FakeSession["route"]> {
  return {
    provider: "telegram",
    accountId: "bot",
    target: "-1001234567890",
    threadId: "11239",
    sessionKey: "agent:main:telegram:group:-1001234567890:topic:11239",
    ...overrides,
  };
}

/**
 * Structured records of what the production transports hand to the host:
 * `sendDurableMessageBatch` params (direct notifications, through the real
 * `RuntimeDirectNotificationTransport`), `runtime.system.enqueueSystemEvent`
 * calls (through the real `RuntimeSystemEventTransport`), and the
 * chat.send params and agent.wait argv. The authenticated SDK and CLI are
 * separately stubbed at the executor boundary.
 */
type DurableSendCall = {
  kind: "durable-send";
  channel: string;
  to: string;
  accountId?: string;
  threadId?: string;
  text: string;
  presentation?: unknown;
  durability: string;
};
type SystemEventCall = { kind: "system-event"; text: string; sessionKey: string; contextKey?: string };
type ChatSendCall = { kind: "chat-send"; argv: string[]; params: Record<string, unknown> };
type AgentWaitCall = { kind: "agent-wait"; argv: string[]; params: Record<string, unknown> };
type DeliveryCall = DurableSendCall | SystemEventCall | ChatSendCall | AgentWaitCall;
type HeartbeatCall = Record<string, unknown>;

/**
 * Injected outcome for the first matching delivery call (or every match when
 * `once` is false). `failed` returns a durable `{ status: "failed" }` result (or,
 * for chat.send, a non-zero CLI exit); `throw` rejects/throws; `hang` never settles.
 */
type DeliveryRule = {
  match: (call: DeliveryCall) => boolean;
  outcome: "ok" | "failed" | "throw" | "hang";
  error?: string;
  delayMs?: number;
  admit?: boolean;
  once?: boolean;
};

let calls: DeliveryCall[] = [];
let heartbeats: HeartbeatCall[] = [];
let rules: DeliveryRule[] = [];
let chatSendStdout: string | undefined;
let agentWaitReply: ((runId: string) => string) | undefined;

function takeRule(call: DeliveryCall): DeliveryRule | undefined {
  const index = rules.findIndex((rule) => rule.match(call));
  if (index < 0) return undefined;
  const rule = rules[index]!;
  if (rule.once !== false) rules.splice(index, 1);
  return rule;
}

function delay(ms: number | undefined): Promise<void> {
  return ms ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

async function fakeSendDurableMessageBatch(params: Record<string, any>): Promise<DurableMessageBatchSendResult> {
  const payload = params.payloads?.[0] ?? {};
  const call: DurableSendCall = {
    kind: "durable-send",
    channel: params.channel,
    to: params.to,
    ...(params.accountId ? { accountId: params.accountId } : {}),
    ...(params.threadId ? { threadId: params.threadId } : {}),
    text: payload.text,
    ...(payload.presentation ? { presentation: payload.presentation } : {}),
    durability: params.durability,
  };
  assert.equal(params.payloads.length, 1, "OCA sends one payload per durable batch");
  calls.push(call);
  const rule = takeRule(call);
  await delay(rule?.delayMs);
  if (rule?.admit) params.onDeliveryIntent?.({ id: "test-durable-intent" });
  if (rule?.outcome === "hang") await new Promise<void>(() => {});
  if (rule?.outcome === "throw") throw new Error(rule.error ?? "durable send threw");
  if (rule?.outcome === "failed") {
    return { status: "failed", error: new Error(rule.error ?? "durable send failed"), stage: "send" } as unknown as DurableMessageBatchSendResult;
  }
  return { status: "sent", results: [], receipt: {} } as unknown as DurableMessageBatchSendResult;
}

const fakeSystemRuntime = {
  enqueueSystemEvent(text: string, options: { sessionKey: string; contextKey?: string }) {
    const call: SystemEventCall = {
      kind: "system-event",
      text,
      sessionKey: options.sessionKey,
      ...(options.contextKey ? { contextKey: options.contextKey } : {}),
    };
    calls.push(call);
    const rule = takeRule(call);
    if (rule?.outcome === "throw" || rule?.outcome === "failed") throw new Error(rule.error ?? "system event refused");
    return true;
  },
  requestHeartbeat(options: HeartbeatCall) {
    heartbeats.push(options);
  },
};

const fakeChatSendExecFile = ((file: string, args: string[], _options: unknown, callback?: (err: Error | null, stdout: string, stderr: string) => void) => {
  assert.equal(file, "openclaw");
  assert.deepEqual(args.slice(0, 2), ["gateway", "call"]);
  assert.ok(args.includes("--json"));
  const params = JSON.parse(args[args.indexOf("--params") + 1] ?? "{}");
  const method = args[2];
  assert.ok(method === "chat.send" || method === "agent.wait");
  const call: ChatSendCall | AgentWaitCall = { kind: method === "chat.send" ? "chat-send" : "agent-wait", argv: [...args], params };
  calls.push(call);
  const rule = takeRule(call);
  if (rule?.outcome !== "hang") {
    void delay(rule?.delayMs).then(() => {
      if (rule?.outcome === "failed" || rule?.outcome === "throw") {
        const message = rule.error ?? "chat.send failed";
        callback?.(new Error(`Command failed: openclaw gateway call chat.send\n${message}`), "", message);
        return;
      }
      const runId = String(params.runId ?? params.idempotencyKey);
      callback?.(null, method === "chat.send"
        ? chatSendStdout ?? JSON.stringify({ runId, status: "started" })
        : agentWaitReply?.(runId) ?? JSON.stringify({ runId, status: "ok", terminalReceipt: { runId, sourceReplyDelivered: true }, terminalReply: { disposition: "silent" } }), "");
    });
  }
  return {} as any;
}) as unknown as typeof wakeDeliveryExecutorInternals.execFile;

const originalExecFile = wakeDeliveryExecutorInternals.execFile;
const originalGatewayCall = wakeDeliveryExecutorInternals.callGatewayFromCli;
const fakeGatewayCall: typeof originalGatewayCall = async (method, opts, params, extra) => {
  assert.equal(method, "chat.send");
  assert.equal(opts.json, true);
  assert.equal(opts.timeout, "30000");
  assert.deepEqual(extra?.scopes, ["operator.admin"]);
  assert.equal(extra?.sharedStateMode, "read-only");
  assert.equal(extra?.progress, false);
  assert.ok(extra?.signal);
  return await new Promise<Record<string, unknown>>((resolve, reject) => {
    // Both test seams share the scripted host responses; this never invokes
    // the real SDK helper or a subprocess.
    wakeDeliveryExecutorInternals.execFile("openclaw", ["gateway", "call", method, "--json", "--timeout", "30000", "--params", JSON.stringify(params)], {},
      (err, stdout) => {
        if (err) { reject(err); return; }
        try { resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
      });
  });
};

function createDispatcher(options: WakeDispatcherOptions = {}) {
  return new WakeDispatcher({
    directNotifications: new RuntimeDirectNotificationTransport(async () => fakeSendDurableMessageBatch as never),
    ...options,
  });
}

const WAIT_STEP_MS = 25;
const WAIT_TIMEOUT_MS = 7_000;

async function waitForCalls(count: number): Promise<DeliveryCall[]> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (calls.length >= count) return calls;
    await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
  }
  throw new Error(`Timed out waiting for ${count} delivery call(s); saw ${JSON.stringify(calls)}`);
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function asDurableSend(call: DeliveryCall | undefined): DurableSendCall {
  assert.equal(call?.kind, "durable-send", `expected a durable send, got ${JSON.stringify(call)}`);
  return call as DurableSendCall;
}

function asChatSend(call: DeliveryCall | undefined): Record<string, unknown> {
  assert.equal(call?.kind, "chat-send", `expected a chat.send wake, got ${JSON.stringify(call)}`);
  return (call as ChatSendCall).params;
}

function findCall<K extends DeliveryCall["kind"]>(kind: K): Extract<DeliveryCall, { kind: K }> | undefined {
  return calls.find((call) => call.kind === kind) as Extract<DeliveryCall, { kind: K }> | undefined;
}

const ORIGIN_SESSION_KEY = "agent:main:telegram:group:-1001234567890:topic:11239";
/** An origin session with no deliverable chat route (for example a cron or CLI-launched agent turn). */
const NON_ROUTABLE_ORIGIN_SESSION_KEY = "agent:ops:main";

function systemEvent(text: string, sessionId: string, sessionKey = ORIGIN_SESSION_KEY): SystemEventCall {
  return { kind: "system-event", text, sessionKey, contextKey: `openclaw-code-agent:${sessionId}` };
}

describe("WakeDispatcher", () => {
  const originalConsoleInfo = console.info;
  const originalConsoleDebug = console.debug;
  const originalConsoleError = console.error;
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;

  beforeEach(() => {
    calls = [];
    heartbeats = [];
    rules = [];
    chatSendStdout = undefined;
    agentWaitReply = undefined;
    setPluginRuntime({ system: fakeSystemRuntime }, { channels: {} });
    wakeDeliveryExecutorInternals.execFile = fakeChatSendExecFile;
    wakeDeliveryExecutorInternals.callGatewayFromCli = fakeGatewayCall;
  });

  afterEach(() => {
    console.info = originalConsoleInfo;
    console.debug = originalConsoleDebug;
    console.error = originalConsoleError;
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
    wakeDeliveryExecutorInternals.execFile = originalExecFile;
    wakeDeliveryExecutorInternals.callGatewayFromCli = originalGatewayCall;
    setPluginRuntime(undefined);
    delete process.env.OPENCLAW_CODE_AGENT_BUTTON_DIAGNOSTICS;
  });

  it("requires matching host receipts rather than acknowledgements or model text", () => {
    const delivered = JSON.stringify({ runId: "r1", status: "ok", terminalReceipt: { runId: "r1", sourceReplyDelivered: true }, terminalReply: { disposition: "silent" } });
    assert.deepEqual(validateCompletionFollowupWakeSuccess(delivered, true, "r1"), { outcome: "success" });
    for (const stdout of ["NO_REPLY", "Sent the summary", "COMPLETION_FOLLOWUP_SKIPPED: already delivered", "Gateway call: chat.send\n{}", JSON.stringify({ runId: "r1", status: "started" }), delivered]) {
      assert.equal(validateCompletionFollowupWakeSuccess(stdout, true, "other-run").outcome, "ambiguous");
    }
    for (const sourceReplyDelivered of [false, "true", undefined]) {
      assert.equal(validateCompletionFollowupWakeSuccess(JSON.stringify({ runId: "r1", status: "ok", terminalReceipt: { runId: "r1", sourceReplyDelivered }, terminalReply: { disposition: "visible", text: "Private final" } }), true, "r1").outcome, "ambiguous");
    }
    assert.equal(validateCompletionFollowupWakeSuccess(JSON.stringify({ runId: "r1", status: "ok", terminalReceipt: { runId: "different", sourceReplyDelivered: true } }), true, "r1").outcome, "ambiguous");
    assert.deepEqual(validateCompletionFollowupWakeSuccess(JSON.stringify({ runId: "r1", status: "ok", terminalReply: { disposition: "visible", text: "Visible UI summary" } }), false, "r1"), { outcome: "success" });
    assert.equal(validateCompletionFollowupWakeSuccess(JSON.stringify({ runId: "r1", status: "ok", terminalReply: { disposition: "silent" } }), false, "r1").outcome, "ambiguous");
  });

  it("does not infer routed completion delivery from silent-reply tokens or removed announce metadata", () => {
    for (const text of ["NO_REPLY", "REPLY_SKIP", "Summary sent"]) {
      for (const extra of [{}, { delivery: { status: "pending" } }, { delivery: { status: "skipped", mode: "announce" } }]) {
        const terminal = { runId: "r1", status: "ok", terminalReply: { disposition: "visible", text }, ...extra };
        assert.equal(validateCompletionFollowupWakeSuccess(JSON.stringify(terminal), true, "r1").outcome, "ambiguous");
        assert.deepEqual(validateCompletionFollowupWakeSuccess(JSON.stringify({ ...terminal,
          terminalReceipt: { runId: "r1", sourceReplyDelivered: true },
        }), true, "r1"), { outcome: "success" });
      }
    }
  });

  it("does not infer unrouted completion delivery from a silent reply, a receipt, or announce metadata", () => {
    const delivery = { status: "skipped", mode: "announce" };
    const receipt = { runId: "r1", sourceReplyDelivered: true };
    for (const terminalReply of [{ disposition: "visible", text: "NO_REPLY" }, { disposition: "visible", text: " " }, { disposition: "silent", text: "Summary sent" }]) {
      for (const extra of [{}, { delivery }, { terminalReceipt: receipt }]) {
        assert.equal(validateCompletionFollowupWakeSuccess(JSON.stringify({ runId: "r1", status: "ok", terminalReply, ...extra }), false, "r1").outcome, "ambiguous");
      }
    }
    const visible = { runId: "r1", status: "ok", terminalReply: { disposition: "visible", text: "Summary sent" }, delivery };
    assert.deepEqual(validateCompletionFollowupWakeSuccess(JSON.stringify(visible), false, "r1"), { outcome: "success" });
    assert.equal(validateCompletionFollowupWakeSuccess(JSON.stringify({ ...visible, yielded: true }), false, "r1").outcome, "ambiguous");
    assert.equal(validateCompletionFollowupWakeSuccess(JSON.stringify({ ...visible, status: "timeout" }), false, "r1").outcome, "ambiguous");
  });

  for (const scenario of [
    { name: "human-approved cron offer", cron: true, approved: true, external: true, summary: true },
    { name: "silent system cron", cron: true, approved: false, external: false, summary: false },
    { name: "approved cron without an external route", cron: true, approved: true, external: false, summary: false },
    { name: "unapproved cron with an external route", cron: true, approved: false, external: true, summary: false },
    { name: "ordinary interactive completion", cron: false, approved: false, external: true, summary: true },
  ]) {
    it(`preserves unverified execution delivery and deduplication for ${scenario.name}`, async () => {
      const dispatcher = createDispatcher();
      const persisted: Partial<PersistedSessionInfo> = {};
      const makeNotifications = () => new SessionNotificationService(dispatcher, (_ref, patch) => {
        Object.assign(persisted, patch);
      }, { getPersistedSession: () => persisted as PersistedSessionInfo });
      let notifications = makeNotifications();
      const requests: SessionNotificationRequest[] = [];
      let statusSettled = 0;
      let summaryDelivered = 0;
      const lifecycle = new SessionLifecycleService({
        persistSession: () => {},
        clearWaitingTimestamp: () => {},
        handleWorktreeStrategy: async () => ({ notificationSent: false, worktreeRemoved: false }),
        resolveWorktreeRepoDir: () => undefined,
        updatePersistedSession: () => false,
        dispatchSessionNotification: (session, request) => {
          requests.push(request);
          const hooks = request.hooks;
          notifications.dispatch(session, { ...request, hooks: {
            ...hooks,
            onNotifySucceeded: () => { statusSettled++; hooks?.onNotifySucceeded?.(); },
            onNotifyFailed: () => { statusSettled++; hooks?.onNotifyFailed?.(); },
            onWakeSucceeded: () => { summaryDelivered++; hooks?.onWakeSucceeded?.(); },
          } });
        },
        notifySession: () => {},
        clearRetryTimersForSession: () => {},
        shouldEmitTerminalWake: () => true,
        resolvePlanApprovalMode: () => "ask",
        getPlanApprovalButtons: () => [],
        getResumeButtons: () => [],
        getQuestionButtons: () => undefined,
        extractLastOutputLine: () => undefined,
        getOutputPreview: () => "Investigation found the cause; no changes made.",
        originThreadLine: formatOriginRouteWakeBlock,
        debounceWaitingEvent: () => true,
        isAlreadyMerged: () => false,
      });
      const originSessionKey = scenario.cron ? "agent:main:cron:investigation-offer" : ORIGIN_SESSION_KEY;
      const session = createStubSession({
        id: "investigation-complete",
        harnessSessionId: "investigation-backend",
        status: "completed",
        // Completion is outside the early-launch wake deferral window.
        startedAt: Date.now() - LAUNCH_OUTCOME_WINDOW_MS - 1_000,
        originSessionKey,
        launchProvenance: scenario.approved ? "human-approved-plan-offer" : undefined,
        route: scenario.external ? buildRoute({ sessionKey: originSessionKey })
          : { provider: "system", target: "system", sessionKey: originSessionKey },
      });
      try {
        lifecycle.emitCompleted(session);
        if (scenario.external) lifecycle.emitCompleted(session); // Retry while delivery is in flight.
        await waitFor(() => statusSettled === 1, "completion status delivery settled");
        if (scenario.summary) await waitFor(() => summaryDelivered === 1, "completion summary delivered");
        assert.equal(requests[0]?.label, "task-unverified");
        assert.doesNotMatch(requests[0]?.userMessage ?? "", /✅/);
        assert.equal(requests[0]?.completionSummary?.required, scenario.summary);
        assert.equal(requests[0]?.completionWakeSummaryRequired, scenario.summary);
        const sends = calls.filter((call) => call.kind === "durable-send");
        assert.equal(sends.length, scenario.external ? 1 : 0);
        if (scenario.external) {
          const status = asDurableSend(sends[0]);
          assert.equal(status.channel, "telegram");
          assert.equal(status.accountId, "bot");
          assert.equal(status.to, "-1001234567890");
          assert.equal(status.threadId, "11239");
          assert.match(status.text, /Execution ended — task completion unverified/);
          assert.doesNotMatch(status.text, /✅/);
        }
        const wakes = calls.filter((call) => call.kind === "chat-send");
        assert.equal(wakes.length, scenario.summary ? 1 : 0);
        if (scenario.summary) {
          assert.equal(wakes[0]!.params.sessionKey, originSessionKey);
          const message = String(wakes[0]!.params.message);
          assert.match(message, /Tell the user in one or two sentences what was done/);
          assert.match(message, /agent_report_outcome/);
          assert.match(message, /Do not offer merge, PR, later or discard/);
          assert.ok(message.includes(formatOriginRouteWakeBlock(session)));
          assert.ok(persisted.completionWakeSucceededAt);
        } else {
          assert.equal(findCall("system-event"), undefined);
        }
        const deliveredCalls = calls.length;
        notifications = makeNotifications(); // Replay after reloading durable dedupe state.
        lifecycle.emitCompleted(session);
        // Let the notification executor and mocked transport promises settle.
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(calls.length, deliveredCalls, "replay must not send another status or summary");
      } finally { dispatcher.dispose(); }
    });
  }

  it("uses message.send for direct user notifications and logs completion", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-1",
      route: buildRoute(),
      originChannel: "telegram|bot|-1001234567890",
      originThreadId: 11239,
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:11239",
    };
    const infoLogs: string[] = [];
    console.debug = (message?: unknown, ...rest: unknown[]) => {
      infoLogs.push([message, ...rest].map((value) => String(value)).join(" "));
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "launch",
      userMessage: "🚀 launched",
      notifyUser: "always",
    });
    const calls = await waitForCalls(1);

    assert.equal(calls.length, 1);
    const params = asDurableSend(calls[0]);
    assert.equal(params.channel, "telegram");
    assert.equal(params.accountId, "bot");
    assert.equal(params.to, "-1001234567890");
    assert.equal(params.text, "🚀 launched");
    assert.equal(params.threadId, "11239");
    await waitFor(
      () => infoLogs.some((line) => line.includes("\"event\":\"dispatch_succeeded\"") && line.includes("\"target\":\"message.send\"")),
      "dispatcher completion log",
    );
    assert.ok(infoLogs.some((line) => line.includes("\"route\":\"telegram|bot|-1001234567890#11239\"")));
  });

  it("sends buttons only after their tokens are persisted, and never after dispose", async () => {
    const session: FakeSession = {
      id: "session-buttons",
      route: buildRoute(),
      originChannel: "telegram|bot|-1001234567890",
      originThreadId: 11239,
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:11239",
    };
    const buttons = [[{ label: "Merge", callbackData: "token-1" }]];

    let releasePersist!: () => void;
    const persisted = new Promise<void>((resolve) => { releasePersist = resolve; });
    const dispatcher = createDispatcher({ beforeInteractiveSend: () => persisted });
    dispatcher.dispatchSessionNotification(session as any, {
      label: "worktree-decision",
      userMessage: "Choose",
      notifyUser: "always",
      buttons,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(calls.length, 0, "no send while the tokens are not persisted");
    releasePersist();
    await waitForCalls(1);
    dispatcher.dispose();

    calls = [];
    let releaseLate!: () => void;
    const late = new Promise<void>((resolve) => { releaseLate = resolve; });
    const stopping = createDispatcher({ beforeInteractiveSend: () => late });
    stopping.dispatchSessionNotification(session as any, {
      label: "worktree-decision",
      userMessage: "Choose again",
      notifyUser: "always",
      buttons,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    stopping.dispose();
    releaseLate();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(calls.length, 0, "a stopped runtime never shows its buttons");
  });

  it("binds each button's action token to the chat it is sent to before the tokens are persisted (N2)", async () => {
    const session: FakeSession = {
      id: "session-bound",
      route: buildRoute(),
      originChannel: "telegram|bot|-1001234567890",
      originThreadId: 11239,
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:11239",
    };
    const events: string[] = [];
    let bound: { tokenIds: string[]; route: Record<string, unknown> } | undefined;
    const dispatcher = createDispatcher({
      bindInteractiveButtons: (tokenIds, route) => {
        events.push("bind");
        bound = { tokenIds, route: { ...route } };
      },
      beforeInteractiveSend: async () => { events.push("persist"); },
    });
    dispatcher.dispatchSessionNotification(session as any, {
      label: "worktree-decision",
      userMessage: "Choose",
      notifyUser: "always",
      buttons: [[{ label: "Merge", callbackData: "token-a" }, { label: "Later", callbackData: "token-b" }]],
    });
    await waitForCalls(1);
    dispatcher.dispose();
    assert.deepEqual(events.slice(0, 2), ["bind", "persist"]);
    assert.deepEqual(bound?.tokenIds, ["token-a", "token-b"]);
    assert.equal(bound?.route.channel, "telegram");
    assert.equal(bound?.route.target, "-1001234567890");
  });

  it("keeps direct notification order when an earlier delivery falls back", async () => {
    rules.push({
      match: (call) => call.kind === "durable-send" && call.text === "🚀 launched",
      outcome: "failed",
      delayMs: 50,
      error: "launch delivery failed once",
    });
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-ordering",
      route: buildRoute(),
      originChannel: "telegram|bot|12345",
      originThreadId: 11239,
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:11239",
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "launch",
      userMessage: "🚀 launched",
      notifyUser: "always",
    });
    dispatcher.dispatchSessionNotification(session as any, {
      label: "completed",
      userMessage: "✅ completed",
      notifyUser: "always",
    });

    // Direct sends are never retried by OCA (the host durable queue owns retries);
    // later notifications keep their order and the failed plain notification is
    // re-queued on the same route lane as a system-event fallback.
    const calls = await waitForCalls(3);
    assert.deepEqual(calls.map((call) => call.kind), ["durable-send", "durable-send", "system-event"]);
    assert.equal(asDurableSend(calls[0]).text, "🚀 launched");
    assert.equal(asDurableSend(calls[1]).text, "✅ completed");
    // The notify fallback targets the session's origin conversation, never `main`.
    assert.deepEqual(calls[2], systemEvent("🚀 launched", "session-ordering"));
  });

  it("defers conditional worktree wakes until after the notification turn yields", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-worktree-deferred-wake",
      route: buildRoute({ threadId: "13832", sessionKey: "agent:main:telegram:group:-1001234567890:topic:13832" }),
      originChannel: "telegram|bot|-1001234567890",
      originThreadId: 13832,
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:13832",
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "worktree-outcome",
      userMessage: "✅ Merged: agent/example → main",
      wakeMessageOnNotifySuccess: "Worktree follow-through outcome recorded.",
      notifyUser: "always",
      requireDirectUserNotification: true,
      deferConditionalWakeUntilNextTick: true,
    });

    await Promise.resolve();
    await Promise.resolve();
    assert.equal(findCall("chat-send"), undefined);

    const calls = await waitForCalls(2);
    assert.equal(asDurableSend(calls[0]).text, "✅ Merged: agent/example → main");
    const wakeParams = asChatSend(calls[1]);
    assert.equal(wakeParams.sessionKey, "agent:main:telegram:group:-1001234567890:topic:13832");
    assert.equal(wakeParams.message, "Worktree follow-through outcome recorded.");
  });

  it("honors an explicit conditional wake grace delay", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-worktree-grace-delay",
      route: buildRoute({ threadId: "13832", sessionKey: "agent:main:telegram:group:-1001234567890:topic:13832" }),
      originChannel: "telegram|bot|-1001234567890",
      originThreadId: 13832,
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:13832",
    };
    const delays: number[] = [];

    global.setTimeout = (((fn: (...args: any[]) => void, delay?: number) => {
      delays.push(delay ?? 0);
      // Only the grace delay is fast-forwarded; dispatch timeouts keep real timers.
      if (delay !== 2000) return originalSetTimeout(fn, delay);
      queueMicrotask(() => fn());
      return { fake: true, unref() { return this; } } as any;
    }) as typeof setTimeout);

    dispatcher.dispatchSessionNotification(session as any, {
      label: "worktree-outcome",
      userMessage: "✅ PR updated: https://github.example.test/repo/pull/175",
      wakeMessageOnNotifySuccess: "Worktree follow-through outcome recorded.",
      notifyUser: "always",
      requireDirectUserNotification: true,
      completionWakeSummaryRequired: true,
      deferConditionalWakeMs: 2000,
    });

    const calls = await waitForCalls(2);
    assert.equal(delays.includes(2000), true);
    const wakeCall = calls.find((call) => call.kind === "chat-send");
    assert.ok(wakeCall, "expected delayed wake");
    assert.equal(asChatSend(wakeCall).message, "Worktree follow-through outcome recorded.");
  });

  it("suppresses queued revised plan prompts when the plan decision is rejected before delivery starts", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-plan-rejected",
      route: buildRoute(),
      originChannel: "telegram|bot|12345",
      originThreadId: 11239,
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:11239",
    };
    let shouldDeliverPlanV2 = true;

    rules.push({
      match: (call) => call.kind === "durable-send" && call.text === "Plan v1 needs your decision",
      outcome: "ok",
      delayMs: 50,
    });

    dispatcher.dispatchSessionNotification(session as any, {
      label: "plan-v1",
      userMessage: "Plan v1 needs your decision",
      notifyUser: "always",
    });
    dispatcher.dispatchSessionNotification(session as any, {
      label: "plan-v2",
      userMessage: "Plan v2 needs your decision",
      notifyUser: "always",
      buttons: [[{ label: "Reject", callbackData: "stale-reject-token" }]],
      shouldDispatch: () => shouldDeliverPlanV2,
    });

    await waitForCalls(1);
    shouldDeliverPlanV2 = false;
    await new Promise((resolve) => setTimeout(resolve, 150));

    assert.equal(calls.length, 1);
    assert.equal(asDurableSend(calls[0]).text, "Plan v1 needs your decision");
  });

  it("falls back and does not retry a direct launch notification after a failed send", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-launch-timeout",
      route: buildRoute(),
      originChannel: "telegram|bot|12345",
      originThreadId: 11239,
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:11239",
    };
    const errorLogs: string[] = [];
    console.error = (message?: unknown, ...rest: unknown[]) => {
      errorLogs.push([message, ...rest].map((value) => String(value)).join(" "));
    };
    rules.push({
      match: (call) => call.kind === "durable-send",
      outcome: "throw",
      error: "durable outbound admission rejected",
    });

    dispatcher.dispatchSessionNotification(session as any, {
      label: "launch",
      userMessage: "🚀 launched",
      notifyUser: "always",
    });

    await waitFor(
      () => errorLogs.some((line) => line.includes("\"terminalReason\":\"non_retryable\"")),
      "terminal direct-send failure log",
    );

    const calls = await waitForCalls(2);
    assert.equal(calls.length, 2);
    assert.equal(asDurableSend(calls[0]).text, "🚀 launched");
    assert.deepEqual(calls[1], systemEvent("🚀 launched", "session-launch-timeout"));
    // No OCA wake follows this notify-only dispatch, so the notice needs a heartbeat to be seen.
    assert.deepEqual(heartbeats, [{ source: "notifications-event", intent: "immediate", reason: "wake", sessionKey: ORIGIN_SESSION_KEY }]);
    assert.ok(!errorLogs.some((line) => line.includes("\"event\":\"dispatch_retry_scheduled\"")));
  });

  it("enqueues a failed notice without a heartbeat when a wake for the same dispatch follows", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-notice-with-wake",
      route: buildRoute(),
      originSessionKey: ORIGIN_SESSION_KEY,
    };
    rules.push({ match: (call) => call.kind === "durable-send", outcome: "failed", error: "chat not found" });

    dispatcher.dispatchSessionNotification(session as any, {
      label: "stopped",
      userMessage: "Session stopped",
      wakeMessage: "Coding agent session stopped.",
      notifyUser: "always",
    });

    await waitFor(() => calls.some((call) => call.kind === "system-event") && calls.some((call) => call.kind === "chat-send"), "notice fallback and wake");
    assert.deepEqual(findCall("system-event"), systemEvent("Session stopped", "session-notice-with-wake"));
    // The chat.send wake turn drains the queued notice, so no full heartbeat run is started.
    assert.deepEqual(heartbeats, []);
  });

  it("wakes the origin session for a failed notice when the conditional success wake is absent", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-notice-conditional",
      route: buildRoute(),
      originSessionKey: ORIGIN_SESSION_KEY,
    };
    rules.push({ match: (call) => call.kind === "durable-send", outcome: "failed", error: "chat not found" });

    dispatcher.dispatchSessionNotification(session as any, {
      label: "question",
      userMessage: "Session needs input",
      wakeMessageOnNotifyFailed: "Tell the user the session needs input.",
    });

    await waitFor(() => calls.some((call) => call.kind === "system-event"), "notice fallback");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(calls.some((call) => call.kind === "chat-send"), false);
    assert.deepEqual(heartbeats, [{ source: "notifications-event", intent: "immediate", reason: "wake", sessionKey: ORIGIN_SESSION_KEY }]);
  });

  it("queues a next-turn success wake as a system event without chat.send or a heartbeat (N37)", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = { id: "session-next-turn", route: buildRoute(), originSessionKey: ORIGIN_SESSION_KEY };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "ask-user-question",
      userMessage: "❓ [s] Which greeting?",
      notifyUser: "always",
      wakeMessageOnNotifySuccess: "[s] The user was asked this question.",
      wakeDelivery: "next-turn",
      wakeMessageOnNotifyFailed: "[s] Show the user this question.",
    });

    await waitFor(() => calls.some((call) => call.kind === "system-event"), "queued context");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(asDurableSend(calls[0]).text, "❓ [s] Which greeting?");
    assert.deepEqual(findCall("system-event"), systemEvent("[s] The user was asked this question.", "session-next-turn"));
    assert.equal(calls.some((call) => call.kind === "chat-send"), false, "a next-turn wake must not start an orchestrator turn");
    assert.deepEqual(heartbeats, []);
  });

  it("still wakes now when the user notification of a next-turn request fails", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = { id: "session-next-turn-failed", route: buildRoute(), originSessionKey: ORIGIN_SESSION_KEY };
    rules.push({ match: (call) => call.kind === "durable-send", outcome: "failed", error: "chat not found" });

    dispatcher.dispatchSessionNotification(session as any, {
      label: "worktree-merge-ask",
      userMessage: "🔀 [s] Finished on branch",
      notifyUser: "always",
      buttons: [[{ label: "Merge", callbackData: "tok" }]],
      wakeMessageOnNotifySuccess: "[s] The user has buttons.",
      wakeDelivery: "next-turn",
      wakeMessageOnNotifyFailed: "[s] Ask the user what to do with the branch.",
    });

    await waitFor(() => calls.some((call) => call.kind === "chat-send"), "failure wake");
    assert.equal(asChatSend(findCall("chat-send")).message, "[s] Ask the user what to do with the branch.");
    assert.equal(calls.some((call) => call.kind === "system-event" && call.text.includes("has buttons")), false);
  });

  it("queues a plain next-turn wake message without a user notification", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = { id: "session-revise", route: buildRoute(), originSessionKey: ORIGIN_SESSION_KEY };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "plan-revise-requested",
      wakeMessage: "[s] The user pressed Revise.",
      wakeDelivery: "next-turn",
      notifyUser: "never",
    });

    await waitFor(() => calls.length > 0, "queued note");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(calls, [systemEvent("[s] The user pressed Revise.", "session-revise")]);
    assert.deepEqual(heartbeats, []);
  });

  it("hands Telegram topic direct notifications to the host durable outbound queue", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-runtime-direct",
      route: buildRoute({ threadId: "28", sessionKey: "agent:main:telegram:group:-1001234567890:topic:28" }),
      originChannel: "telegram|bot|-1001234567890",
      originThreadId: 28,
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:28",
    };
    const infoLogs: string[] = [];
    console.debug = (message?: unknown, ...rest: unknown[]) => {
      infoLogs.push([message, ...rest].map((value) => String(value)).join(" "));
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "launch",
      userMessage: "🚀 launched",
      notifyUser: "always",
    });

    await waitFor(
      () => infoLogs.some((line) => line.includes("\"event\":\"dispatch_succeeded\"")),
      "runtime direct send",
    );
    assert.deepEqual(calls, [{
      kind: "durable-send",
      channel: "telegram",
      to: "-1001234567890",
      accountId: "bot",
      threadId: "28",
      text: "🚀 launched",
      durability: "required",
    }]);
    assert.deepEqual(heartbeats, []);
    assert.ok(infoLogs.some((line) => line.includes("\"event\":\"dispatch_succeeded\"") && line.includes("\"target\":\"message.send\"")));
  });

  it("falls back on unavailable in-process direct notify without blocking the route lane", async () => {
    rules.push({
      match: (call) => call.kind === "durable-send" && call.text === "🚀 launched",
      outcome: "throw",
      error: "runtime direct sender unavailable",
    });
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-runtime-direct-unavailable",
      route: buildRoute({ threadId: "28", sessionKey: "agent:main:telegram:group:-1001234567890:topic:28" }),
      originChannel: "telegram|bot|-1001234567890",
      originThreadId: 28,
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:28",
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "launch",
      userMessage: "🚀 launched",
      notifyUser: "always",
    });
    dispatcher.dispatchSessionNotification(session as any, {
      label: "completed",
      userMessage: "✅ completed",
      notifyUser: "always",
    });

    const calls = await waitForCalls(3);
    assert.deepEqual(calls.map((call) => call.kind), ["durable-send", "durable-send", "system-event"]);
    assert.equal(asDurableSend(calls[0]).text, "🚀 launched");
    assert.equal(asDurableSend(calls[1]).text, "✅ completed");
    assert.deepEqual(calls[2], systemEvent("🚀 launched", "session-runtime-direct-unavailable", "agent:main:telegram:group:-1001234567890:topic:28"));
  });

  it("does not resend a plain notification through a system event after an ambiguous durable-send timeout", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    rules.push({ match: (call) => call.kind === "durable-send", outcome: "hang" });
    let notifyFailed = 0;
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-durable-timeout",
      route: buildRoute(),
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:11239",
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "launch",
      userMessage: "🚀 launched",
      notifyUser: "always",
      hooks: { onNotifyFailed: () => { notifyFailed += 1; } },
    });
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    t.mock.timers.tick(30_000);
    for (let i = 0; i < 20; i += 1) await Promise.resolve();

    assert.deepEqual(calls.map((call) => call.kind), ["durable-send"]);
    assert.equal(asDurableSend(calls[0]).text, "🚀 launched");
    assert.deepEqual(heartbeats, []);
    assert.equal(notifyFailed, 1);
    dispatcher.dispose();
  });

  it("reports durable admission separately from a later unknown delivery outcome", async () => {
    rules.push({
      match: (call) => call.kind === "durable-send",
      outcome: "failed",
      admit: true,
      error: "platform delivery failed after durable admission",
    });
    const dispatcher = createDispatcher();
    const session: FakeSession = { id: "session-admitted-send", route: buildRoute() };
    let admitted = 0;
    let ambiguous = 0;
    let failed = 0;

    dispatcher.dispatchSessionNotification(session as any, {
      label: "stale-reminder",
      userMessage: "⏰ decision pending",
      notifyUser: "always",
      requireDirectUserNotification: true,
      hooks: {
        onNotifyAdmitted: () => { admitted += 1; },
        onNotifyAmbiguous: () => { ambiguous += 1; },
        onNotifyFailed: () => { failed += 1; },
      },
    });

    await waitFor(() => ambiguous === 1, "admitted send outcome");
    assert.equal(admitted, 1);
    assert.equal(failed, 0);
    assert.equal(calls.filter((call) => call.kind === "durable-send").length, 1);
    assert.equal(calls.some((call) => call.kind === "system-event"), false);
    dispatcher.dispose();
  });

  it("does not system-fallback strict runtime direct notification failures", async () => {
    rules.push({
      match: (call) => call.kind === "durable-send",
      outcome: "throw",
      error: "runtime direct sender unavailable after send ambiguity",
    });
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-runtime-strict-direct-unavailable",
      route: buildRoute({ threadId: "28", sessionKey: "agent:main:telegram:group:-1001234567890:topic:28" }),
      originChannel: "telegram|bot|-1001234567890",
      originThreadId: 28,
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:28",
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "worktree-outcome",
      userMessage: "✅ PR opened: https://github.com/goldmar/openclaw-workspace/pull/3",
      requireDirectUserNotification: true,
      wakeMessageOnNotifySuccess: "Canonical worktree status delivered to user: yes",
      wakeMessageOnNotifyFailed: "Canonical worktree status delivered to user: no",
      notifyUser: "always",
    });

    const calls = await waitForCalls(2);
    assert.equal(asDurableSend(calls[0]).text, "✅ PR opened: https://github.com/goldmar/openclaw-workspace/pull/3");
    assert.equal(calls.some((call) => call.kind === "system-event"), false);
    const wakeParams = asChatSend(calls[1]);
    assert.equal(wakeParams.message, "Canonical worktree status delivered to user: no");
  });

  it("reports a strict completion notification send failure before waking", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-completion-strict",
      route: buildRoute({ threadId: "26", sessionKey: "agent:main:telegram:group:-1001234567890:topic:26" }),
      originChannel: "telegram|bot|-1001234567890",
      originThreadId: 26,
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:26",
    };
    const errorLogs: string[] = [];
    console.error = (message?: unknown, ...rest: unknown[]) => {
      errorLogs.push([message, ...rest].map((value) => String(value)).join(" "));
    };
    rules.push({ match: (call) => call.kind === "durable-send", outcome: "throw", error: "durable outbound admission rejected" });

    dispatcher.dispatchSessionNotification(session as any, {
      label: "completed",
      userMessage: "✅ completed",
      requireDirectUserNotification: true,
      wakeMessageOnNotifySuccess: "Canonical completion status delivered to user: yes",
      wakeMessageOnNotifyFailed: "Canonical completion status delivered to user: no",
      notifyUser: "always",
    });

    const calls = await waitForCalls(2);
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.kind, "durable-send");
    assert.equal(calls[1]?.kind, "chat-send");
    assert.equal(asDurableSend(calls[0]).text, "✅ completed");
    assert.equal(asDurableSend(calls[0]).threadId, "26");
    const wakeParams = asChatSend(calls[1]);
    assert.equal(wakeParams.message, "Canonical completion status delivered to user: no");
    assert.equal(wakeParams.sessionKey, "agent:main:telegram:group:-1001234567890:topic:26");
    assert.ok(errorLogs.some((line) => line.includes("\"terminal\":true") && line.includes("\"target\":\"message.send\"")));
  });

  it("does not count system fallback as strict completion notification success", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-completion-strict-failure",
      route: buildRoute({ threadId: "26", sessionKey: "agent:main:telegram:group:-1001234567890:topic:26" }),
      originChannel: "telegram|bot|-1001234567890",
      originThreadId: 26,
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:26",
    };

    rules.push({ match: (call) => call.kind === "durable-send", outcome: "failed", error: "telegram send failed" });

    dispatcher.dispatchSessionNotification(session as any, {
      label: "completed",
      userMessage: "✅ completed",
      requireDirectUserNotification: true,
      wakeMessageOnNotifySuccess: "Canonical completion status delivered to user: yes",
      wakeMessageOnNotifyFailed: "Canonical completion status delivered to user: no",
      notifyUser: "always",
    });

    // One direct attempt: the host durable queue, not OCA, owns send retries.
    const calls = await waitForCalls(2);
    assert.equal(calls.filter((call) => call.kind === "durable-send").length, 1);
    assert.equal(calls.some((call) => call.kind === "system-event"), false);
    const wakeCall = calls.find((call) => call.kind === "chat-send");
    assert.ok(wakeCall, "expected failed-delivery wake");
    const wakeParams = asChatSend(wakeCall);
    assert.equal(wakeParams.message, "Canonical completion status delivered to user: no");
  });

  it("does not count system fallback as strict notify-only completion success", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-completion-strict-no-wake",
      route: buildRoute({ threadId: "26", sessionKey: "agent:main:telegram:group:-1001234567890:topic:26" }),
      originChannel: "telegram|bot|-1001234567890",
      originThreadId: 26,
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:26",
    };
    let notifySucceeded = 0;
    let notifyFailed = 0;

    rules.push({ match: (call) => call.kind === "durable-send", outcome: "failed", error: "telegram send failed" });

    dispatcher.dispatchSessionNotification(session as any, {
      label: "completed",
      userMessage: "✅ completed",
      requireDirectUserNotification: true,
      notifyUser: "always",
      hooks: {
        onNotifySucceeded: () => { notifySucceeded += 1; },
        onNotifyFailed: () => { notifyFailed += 1; },
      },
    });

    await waitFor(() => notifyFailed === 1, "strict notify-only failure");
    assert.equal(calls.filter((call) => call.kind === "durable-send").length, 1);
    assert.equal(calls.some((call) => call.kind === "system-event"), false);
    assert.equal(calls.some((call) => call.kind === "chat-send"), false);
    assert.equal(notifySucceeded, 0);
  });

  it("treats explicit system routes as non-routable and falls back to system.event", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-system-route",
      route: {
        provider: "system",
        target: "system",
        sessionKey: NON_ROUTABLE_ORIGIN_SESSION_KEY,
      },
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "launch",
      userMessage: "🚀 launched",
      notifyUser: "always",
    });
    const calls = await waitForCalls(1);

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], systemEvent("🚀 launched", "session-system-route", NON_ROUTABLE_ORIGIN_SESSION_KEY));
  });

  it("recovers a direct Telegram notification route from degraded persisted metadata", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-degraded-route",
      route: {
        provider: "system",
        target: "system",
        sessionKey: "agent:main:telegram:group:-1001234567890:topic:11239",
      },
      originChannel: "telegram",
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:11239",
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "launch",
      userMessage: "🚀 launched",
      notifyUser: "always",
    });
    const calls = await waitForCalls(1);

    assert.equal(calls.length, 1);
    const params = asDurableSend(calls[0]);
    assert.equal(params.channel, "telegram");
    assert.equal(params.to, "-1001234567890");
    assert.equal(params.threadId, "11239");
    assert.equal(params.text, "🚀 launched");
  });

  it("does not install process-level signal listeners per instance", () => {
    const sigintBefore = process.listenerCount("SIGINT");
    const sigtermBefore = process.listenerCount("SIGTERM");

    createDispatcher();
    createDispatcher();
    createDispatcher();

    assert.equal(process.listenerCount("SIGINT"), sigintBefore);
    assert.equal(process.listenerCount("SIGTERM"), sigtermBefore);
  });

  it("sends the direct notification and wake through separate transports when wake metadata is present", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-2",
      route: buildRoute(),
      originChannel: "telegram|bot|-1001234567890",
      originThreadId: 11239,
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:11239",
      originAgentId: "main",
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "completed",
      userMessage: "✅ completed",
      wakeMessage: "Coding agent session completed.",
      notifyUser: "always",
    });
    const calls = await waitForCalls(2);

    assert.equal(calls.length, 2);
    const notifyCall = calls.find((call) => call.kind === "durable-send");
    const wakeCall = calls.find((call) => call.kind === "chat-send");
    assert.ok(notifyCall, "expected a durable-send notification");
    assert.ok(wakeCall, "expected a chat.send wake call");
    const notifyArgs = asDurableSend(notifyCall);
    assert.equal(notifyArgs.text, "✅ completed");
    const wakeParams = asChatSend(wakeCall);
    assert.equal(wakeParams.message, "Coding agent session completed.");
    assert.equal(wakeParams.deliver, true);
    assert.equal(wakeParams.channel, undefined);
    assert.equal(wakeParams.accountId, undefined);
    assert.equal(wakeParams.target, undefined);
    assert.equal(wakeParams.threadId, undefined);
  });

  it("preserves Telegram inline buttons when a notification also sends a wake", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-buttons",
      route: buildRoute(),
      originChannel: "telegram|bot|12345",
      originThreadId: 11239,
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:11239",
      originAgentId: "main",
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "worktree-delegate",
      userMessage: "🔀 Worktree decision required",
      wakeMessage: "Delegated worktree decision wake",
      notifyUser: "always",
      buttons: [[
        { label: "✅ Merge", callbackData: "token-merge" },
        { label: "📬 Open PR", callbackData: "token-pr" },
      ]],
    });
    const calls = await waitForCalls(2);

    assert.equal(calls.length, 2);
    const notifyCall = calls.find((call) => call.kind === "durable-send");
    const wakeCall = calls.find((call) => call.kind === "chat-send");
    assert.ok(notifyCall, "expected a durable-send notification");
    assert.ok(wakeCall, "expected a chat.send wake call");
    const notifyArgs = asDurableSend(notifyCall);
    assert.equal(notifyArgs.text, "🔀 Worktree decision required");
    assert.deepEqual(notifyArgs.presentation, {
      blocks: [{
        type: "buttons",
        buttons: [
          { label: "✅ Merge", value: "code-agent:token-merge" },
          { label: "📬 Open PR", value: "code-agent:token-pr" },
        ],
      }],
    });
    const wakeParams = asChatSend(wakeCall);
    assert.equal(wakeParams.message, "Delegated worktree decision wake");
  });

  it("suppresses delegate pending user notifications while still sending the reviewer wake", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-delegate-pending",
      route: buildRoute(),
      originChannel: "telegram|bot|12345",
      originThreadId: 11239,
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:11239",
      originAgentId: "main",
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "worktree-delegate",
      wakeMessage: "Delegated worktree decision wake",
      notifyUser: "never",
    });
    const calls = await waitForCalls(1);

    assert.equal(calls.length, 1);
    assert.equal(calls.some((call) => call.kind === "durable-send"), false);
    const wakeCall = calls.find((call) => call.kind === "chat-send");
    assert.ok(wakeCall, "expected a chat.send wake call");
    const wakeParams = asChatSend(wakeCall);
    assert.equal(wakeParams.message, "Delegated worktree decision wake");
  });

  it("logs Telegram interactive delivery context when direct button sends fail", async () => {
    rules.push({
      match: (call) => call.kind === "durable-send" && call.presentation !== undefined,
      outcome: "failed",
      error: "telegram button delivery failed",
    });

    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-button-failure",
      route: buildRoute(),
      originChannel: "telegram|bot|-1001234567890",
      originThreadId: 11239,
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:11239",
    };
    const errorLogs: string[] = [];
    console.error = (message?: unknown, ...rest: unknown[]) => {
      errorLogs.push([message, ...rest].map((value) => String(value)).join(" "));
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "plan-approval",
      userMessage: "📋 Plan ready",
      notifyUser: "always",
      buttons: [[
        { label: "Approve", callbackData: "token-approve" },
        { label: "Revise", callbackData: "token-revise" },
        { label: "Reject", callbackData: "token-reject" },
      ]],
    });

    await waitFor(
      () => errorLogs.some((line) => line.includes("\"event\":\"dispatch_failed\"")),
      "interactive failure log",
    );

    const failureLog = errorLogs.find((line) => line.includes("\"event\":\"dispatch_failed\"")) ?? "";
    assert.match(failureLog, /"buttonsPresent":true/);
    assert.match(failureLog, /"buttonCount":3/);
    assert.match(failureLog, /"buttonLabels":\["Approve","Revise","Reject"\]/);
    assert.match(failureLog, /"transportChannel":"telegram"/);
    assert.match(failureLog, /"transportThreadId":"11239"/);
    assert.match(failureLog, /telegram button delivery failed/);
    dispatcher.dispose();
  });

  it("falls back to a direct user notification and skips the system event when no origin session key exists", async () => {
    const dispatcher = createDispatcher();
    const warnings: string[] = [];
    console.warn = (message?: unknown, ...rest: unknown[]) => {
      warnings.push([message, ...rest].map((value) => String(value)).join(" "));
    };
    const session: FakeSession = {
      id: "session-3",
      route: buildRoute({ sessionKey: undefined }),
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "waiting",
      userMessage: "🔔 waiting",
      wakeMessage: "Session is waiting for input.",
      notifyUser: "on-wake-fallback",
    });
    await waitForCalls(1);
    await waitFor(() => warnings.some((line) => line.includes("no origin session key")), "dropped system-event warning");

    // The user still hears about it directly; the wake is not sent to a `main` alias.
    assert.deepEqual(calls.map((call) => call.kind), ["durable-send"]);
    assert.equal(asDurableSend(calls[0]).text, "🔔 waiting");
    assert.deepEqual(heartbeats, []);
  });

  it("does not silently downgrade interactive notifications to system text when direct routing is unavailable", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-interactive-no-route",
      originSessionKey: NON_ROUTABLE_ORIGIN_SESSION_KEY,
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "plan-approval",
      userMessage: "📋 Plan ready",
      notifyUser: "always",
      buttons: [[
        { label: "Approve", callbackData: "token-approve" },
        { label: "Reject", callbackData: "token-reject" },
      ]],
      wakeMessageOnNotifyFailed: "Interactive delivery failed; no buttons were sent.",
    });
    const calls = await waitForCalls(1);

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], systemEvent("Interactive delivery failed; no buttons were sent.", "session-interactive-no-route", NON_ROUTABLE_ORIGIN_SESSION_KEY));
  });

  it("prefers the structured route over legacy originChannel fields for new-schema sessions", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-route-wins",
      route: {
        provider: "discord",
        accountId: "bot-account",
        target: "channel:999",
      },
      originChannel: "telegram|bot|12345",
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:11239",
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "launch",
      userMessage: "🚀 launched",
      notifyUser: "always",
    });
    const calls = await waitForCalls(1);
    const params = asDurableSend(calls[0]);
    assert.equal(params.channel, "discord");
    assert.equal(params.accountId, "bot-account");
    assert.equal(params.to, "channel:999");
  });

  it("sends the user notification but no main-session system event when originSessionKey is missing", async () => {
    const dispatcher = createDispatcher();
    let wakeFailed = 0;
    const session: FakeSession = { id: "session-4", route: buildRoute({ sessionKey: undefined }) };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "completed",
      userMessage: "✅ completed",
      wakeMessage: "Coding agent session completed.",
      notifyUser: "always",
      hooks: { onWakeFailed: () => { wakeFailed += 1; } },
    });
    await waitForCalls(1);
    await waitFor(() => wakeFailed === 1, "wake reported as failed");

    assert.deepEqual(calls.map((call) => call.kind), ["durable-send"]);
    assert.equal(asDurableSend(calls[0]).text, "✅ completed");
    assert.deepEqual(heartbeats, []);
  });

  it("does not send a direct notify fallback when wake routing is recoverable from originSessionKey", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-origin-session-key-wake",
      route: buildRoute({ sessionKey: undefined }),
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:11239",
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "waiting",
      userMessage: "🔔 waiting",
      wakeMessage: "Session is waiting for input.",
      notifyUser: "on-wake-fallback",
    });
    const calls = await waitForCalls(1);

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.kind, "chat-send");
    const wakeParams = asChatSend(calls[0]);
    assert.equal(wakeParams.sessionKey, "agent:main:telegram:group:-1001234567890:topic:11239");
    assert.equal(wakeParams.channel, undefined);
    assert.equal(wakeParams.threadId, undefined);
  });

  it("uses system event for notify-only sessions when originSessionKey is missing", async () => {
    const dispatcher = createDispatcher();
    // An explicit system route is not directly deliverable; its session key
    // still identifies the origin conversation for the system event.
    const session: FakeSession = {
      id: "session-5",
      route: { provider: "system", target: "system", sessionKey: NON_ROUTABLE_ORIGIN_SESSION_KEY },
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "launch",
      userMessage: "🚀 launched",
      notifyUser: "always",
    });
    const calls = await waitForCalls(1);

    assert.deepEqual(calls, [systemEvent("🚀 launched", "session-5", NON_ROUTABLE_ORIGIN_SESSION_KEY)]);
  });

  it("routes explicit Discord channel targets through message.send", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-6",
      route: buildRoute({
        provider: "discord",
        accountId: undefined,
        target: "channel:1400000000000000001",
        threadId: undefined,
        sessionKey: undefined,
      }),
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "launch",
      userMessage: "🚀 launched",
      notifyUser: "always",
    });
    const calls = await waitForCalls(1);

    assert.equal(calls.length, 1);
    const params = asDurableSend(calls[0]);
    assert.equal(params.channel, "discord");
    assert.equal(params.to, "channel:1400000000000000001");
    assert.equal(params.text, "🚀 launched");
  });

  it("routes explicit Discord DM targets through message.send", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-7",
      route: buildRoute({
        provider: "discord",
        accountId: undefined,
        target: "user:700000000000000001",
        threadId: undefined,
        sessionKey: undefined,
      }),
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "launch",
      userMessage: "🚀 launched",
      notifyUser: "always",
    });
    const calls = await waitForCalls(1);

    assert.equal(calls.length, 1);
    const params = asDurableSend(calls[0]);
    assert.equal(params.channel, "discord");
    assert.equal(params.to, "user:700000000000000001");
    assert.equal(params.text, "🚀 launched");
  });

  it("sends Discord buttons through the shared direct presentation path", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-10",
      route: buildRoute({
        provider: "discord",
        accountId: undefined,
        target: "channel:1400000000000000001",
        threadId: "1481999999999999999",
        sessionKey: undefined,
      }),
      originChannel: "discord|1400000000000000001",
      originThreadId: "1481999999999999999",
      originSessionKey: "agent:main:discord:channel:1400000000000000001",
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "plan-approval",
      userMessage: "📋 Plan ready",
      notifyUser: "always",
      buttons: [[
        { label: "Approve", callbackData: "token-approve", style: "primary" },
        { label: "Reject", callbackData: "token-reject", style: "danger" },
      ]],
    });

    const calls = await waitForCalls(1);
    const args = asDurableSend(calls[0]);
    assert.equal(args.channel, "discord");
    assert.equal(args.to, "channel:1400000000000000001");
    assert.equal(args.text, "📋 Plan ready");
    assert.equal(args.threadId, "1481999999999999999");
    assert.deepEqual(args.presentation, {
      blocks: [{
        type: "buttons",
        buttons: [
          { label: "Approve", value: "code-agent:token-approve", style: "primary" },
          { label: "Reject", value: "code-agent:token-reject", style: "danger" },
        ],
      }],
    });
  });

  it("preserves Discord account and thread targeting on the shared presentation path", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-discord-account-thread",
      route: buildRoute({
        provider: "discord",
        accountId: "bot-account",
        target: "channel:1400000000000000001",
        threadId: "1481999999999999999",
        sessionKey: undefined,
      }),
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "worktree-delegate",
      userMessage: "🔀 Worktree decision required",
      notifyUser: "always",
      buttons: [[
        { label: "Merge", callbackData: "token-merge", style: "success" },
        { label: "Open PR", callbackData: "token-pr", style: "primary" },
      ]],
    });

    const calls = await waitForCalls(1);
    const args = asDurableSend(calls[0]);
    assert.equal(args.channel, "discord");
    assert.equal(args.accountId, "bot-account");
    assert.equal(args.to, "channel:1400000000000000001");
    assert.equal(args.threadId, "1481999999999999999");
    assert.deepEqual(args.presentation, {
      blocks: [{
        type: "buttons",
        buttons: [
          { label: "Merge", value: "code-agent:token-merge", style: "success" },
          { label: "Open PR", value: "code-agent:token-pr", style: "primary" },
        ],
      }],
    });
  });

  it("logs Discord interactive delivery context when shared presentation delivery fails", async () => {
    rules.push({
      match: (call) => call.kind === "durable-send" && call.presentation !== undefined,
      outcome: "failed",
      error: "discord presentation delivery failed",
    });

    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-discord-button-failure",
      route: buildRoute({
        provider: "discord",
        accountId: "bot-account",
        target: "channel:1400000000000000001",
        threadId: "1481999999999999999",
        sessionKey: undefined,
      }),
    };
    const errorLogs: string[] = [];
    console.error = (message?: unknown, ...rest: unknown[]) => {
      errorLogs.push([message, ...rest].map((value) => String(value)).join(" "));
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "plan-approval",
      userMessage: "📋 Plan ready",
      notifyUser: "always",
      buttons: [[
        { label: "Approve", callbackData: "token-approve", style: "primary" },
        { label: "Reject", callbackData: "token-reject", style: "danger" },
      ]],
    });

    await waitFor(
      () => errorLogs.some((line) => line.includes("\"event\":\"dispatch_failed\"")),
      "discord interactive failure log",
    );

    const failureLog = errorLogs.find((line) => line.includes("\"event\":\"dispatch_failed\"")) ?? "";
    assert.match(failureLog, /"target":"message\.send"/);
    assert.match(failureLog, /"transportChannel":"discord"/);
    assert.match(failureLog, /"transportAccountId":"bot-account"/);
    assert.match(failureLog, /"transportTarget":"channel:1400000000000000001"/);
    assert.match(failureLog, /"transportThreadId":"1481999999999999999"/);
    assert.match(failureLog, /"buttonsPresent":true/);
    assert.match(failureLog, /"buttonCount":2/);
    assert.match(failureLog, /discord presentation delivery failed/);
    dispatcher.dispose();
  });

  it("delivers paginated user notifications in order and keeps buttons only on the final chunk", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-paginated",
      route: buildRoute(),
      originChannel: "telegram|bot|-1001234567890",
      originThreadId: 11239,
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:11239",
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "plan-approval",
      notifyUser: "always",
      userMessages: [
        { text: "📋 Plan part 1\n\nFull plan:\nchunk one" },
        { text: "📋 Plan part 2\n\nchunk two" },
        {
          text: "📋 Plan part 3\n\nchunk three\n\nChoose Approve, Revise, or Reject below.",
          buttons: [[
            { label: "Approve", callbackData: "token-approve" },
            { label: "Revise", callbackData: "token-revise" },
            { label: "Reject", callbackData: "token-reject" },
          ]],
        },
      ],
    });

    const calls = await waitForCalls(3);
    assert.equal(calls.length, 3);

    const first = asDurableSend(calls[0]);
    const second = asDurableSend(calls[1]);
    const third = asDurableSend(calls[2]);

    assert.equal(first.text, "📋 Plan part 1\n\nFull plan:\nchunk one");
    assert.equal(first.presentation, undefined);
    assert.equal(second.text, "📋 Plan part 2\n\nchunk two");
    assert.equal(second.presentation, undefined);
    assert.equal(third.text, "📋 Plan part 3\n\nchunk three\n\nChoose Approve, Revise, or Reject below.");
    assert.deepEqual(third.presentation, {
      blocks: [{
        type: "buttons",
        buttons: [
          { label: "Approve", value: "code-agent:token-approve" },
          { label: "Revise", value: "code-agent:token-revise" },
          { label: "Reject", value: "code-agent:token-reject" },
        ],
      }],
    });
  });

  it("emits privacy-safe diagnostics for paginated button-bearing chunks", async (t) => {
    process.env.OPENCLAW_CODE_AGENT_BUTTON_DIAGNOSTICS = "1";
    const infoLogs: string[] = [];
    t.mock.method(console, "info", (message?: unknown, ...rest: unknown[]) => {
      infoLogs.push([message, ...rest].map((value) => String(value)).join(" "));
    });
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-paginated-diagnostics",
      route: buildRoute({ threadId: "13832", sessionKey: "agent:main:telegram:group:-1001234567890:topic:13832" }),
      originChannel: "telegram|bot|-1001234567890",
      originThreadId: 13832,
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:13832",
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "plan-approval",
      notifyUser: "always",
      userMessages: [
        { text: "secret plan body chunk one" },
        {
          text: "secret plan body chunk two",
          buttons: [[
            { label: "Approve", callbackData: "secret-approve-token" },
            { label: "Reject", callbackData: "secret-reject-token" },
          ]],
        },
      ],
    });

    await waitFor(
      () => infoLogs.some((line) => line.includes('"event":"wake_notify_sequence_succeeded"')),
      "button diagnostics sequence success",
    );
    const joined = infoLogs.join("\n");
    assert.match(joined, /"event":"wake_notify_sequence_started"/);
    assert.match(joined, /"buttonChunkIndexes":\[2\]/);
    assert.match(joined, /"threadId":"13832"/);
    assert.match(joined, /"buttonLabels":\["Approve","Reject"\]/);
    assert.doesNotMatch(joined, /secret-approve-token/);
    assert.doesNotMatch(joined, /secret plan body/);
  });

  it("treats mid-sequence notification failures as partial success instead of triggering the all-failed fallback", () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-partial-sequence-failure",
      route: buildRoute(),
      originChannel: "telegram|bot|-1001234567890",
      originThreadId: 11239,
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:11239",
    };

    const deliveries: string[] = [];
    const wakeEvents: string[] = [];
    let notifyFailed = 0;
    let notifySucceeded = 0;

    (dispatcher as any).sendUserNotification = (
      _session: FakeSession,
      text: string,
      _label: string,
      _buttons: unknown,
      onAllFailed?: () => void,
      onSuccess?: () => void,
    ) => {
      deliveries.push(text);
      if (deliveries.length === 1) {
        onSuccess?.();
        return;
      }
      onAllFailed?.();
    };

    (dispatcher as any).sendWake = (
      _session: FakeSession,
      text: string,
      _label: string,
      _phase: string,
      _onFinalFailure?: () => void,
      onSuccess?: () => void,
    ) => {
      wakeEvents.push(text);
      onSuccess?.();
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "plan-approval",
      userMessages: [
        { text: "part 1" },
        { text: "part 2" },
        { text: "part 3" },
      ],
      wakeMessageOnNotifySuccess: "notify success wake",
      wakeMessageOnNotifyFailed: "notify failed wake",
      hooks: {
        onNotifyFailed: () => { notifyFailed += 1; },
        onNotifySucceeded: () => { notifySucceeded += 1; },
      },
    });

    assert.deepEqual(deliveries, ["part 1", "part 2"]);
    assert.equal(notifyFailed, 0);
    assert.equal(notifySucceeded, 1);
    assert.deepEqual(wakeEvents, ["notify success wake"]);
  });

  it("fails a sequence when the final actionable chunk fails after earlier chunks succeed", () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-final-action-failure",
      route: buildRoute(),
    };
    const deliveries: string[] = [];
    const wakeEvents: string[] = [];
    let notifyFailed = 0;
    let notifySucceeded = 0;

    (dispatcher as any).sendUserNotification = (
      _session: FakeSession,
      text: string,
      _label: string,
      _buttons: unknown,
      onAllFailed?: () => void,
      onSuccess?: () => void,
    ) => {
      deliveries.push(text);
      if (_buttons) onAllFailed?.();
      else onSuccess?.();
    };
    (dispatcher as any).sendWake = (
      _session: FakeSession,
      text: string,
      _label: string,
      _phase: string,
      _onFinalFailure?: () => void,
      onSuccess?: () => void,
    ) => {
      wakeEvents.push(text);
      onSuccess?.();
    };

    const payload = buildWaitingForInputPayload({
      session: { ...session, name: "decision-brief", pendingPlanApproval: true, planDecisionVersion: 2 } as any,
      preview: "", originThreadLine: "", planApprovalMode: "ask",
      planArtifact: { steps: [], markdown: "## Risks\n" + "Private frames may leak. ".repeat(250) },
      planApprovalButtons: [[{ label: "Approve", callbackData: "approve-v2" }]],
    });
    assert.ok(payload.userMessages!.length > 1);
    dispatcher.dispatchSessionNotification(session as any, {
      label: "plan-approval",
      userMessages: payload.userMessages,
      wakeMessageOnNotifySuccess: "notify success wake",
      wakeMessageOnNotifyFailed: "notify failed wake",
      hooks: {
        onNotifyFailed: () => { notifyFailed += 1; },
        onNotifySucceeded: () => { notifySucceeded += 1; },
      },
    });

    assert.deepEqual(deliveries, payload.userMessages!.map((message) => message.text));
    assert.equal(notifyFailed, 1);
    assert.equal(notifySucceeded, 0);
    assert.deepEqual(wakeEvents, ["notify failed wake"]);
  });

  it("fails an approval sequence when a required middle chunk fails before the actions", () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-middle-approval-failure",
      route: buildRoute(),
    };
    const deliveries: string[] = [];
    const wakeEvents: string[] = [];
    let notifyFailed = 0;
    let notifySucceeded = 0;

    (dispatcher as any).sendUserNotification = (
      _session: FakeSession,
      text: string,
      _label: string,
      _buttons: unknown,
      onAllFailed?: () => void,
      onSuccess?: () => void,
    ) => {
      deliveries.push(text);
      if (deliveries.length === 2) onAllFailed?.();
      else onSuccess?.();
    };
    (dispatcher as any).sendWake = (
      _session: FakeSession,
      text: string,
      _label: string,
      _phase: string,
      _onFinalFailure?: () => void,
      onSuccess?: () => void,
    ) => {
      wakeEvents.push(text);
      onSuccess?.();
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "plan-approval",
      userMessages: [
        { text: "decision context 1", requiredForSequenceSuccess: true },
        { text: "decision context 2", requiredForSequenceSuccess: true },
        {
          text: "canonical decision prompt",
          buttons: [[{ label: "Approve", callbackData: "approve-v3" }]],
          requiredForSequenceSuccess: true,
        },
      ],
      wakeMessageOnNotifySuccess: "notify success wake",
      wakeMessageOnNotifyFailed: "notify failed wake",
      hooks: {
        onNotifyFailed: () => { notifyFailed += 1; },
        onNotifySucceeded: () => { notifySucceeded += 1; },
      },
    });

    assert.deepEqual(deliveries, ["decision context 1", "decision context 2"]);
    assert.equal(notifyFailed, 1);
    assert.equal(notifySucceeded, 0);
    assert.deepEqual(wakeEvents, ["notify failed wake"]);
  });

  it("falls back to system notify when no explicit route is present", async () => {
    const dispatcher = createDispatcher();
    // An explicit system route is not directly deliverable; its session key
    // still identifies the origin conversation for the system event.
    const session: FakeSession = {
      id: "session-8",
      route: { provider: "system", target: "system", sessionKey: NON_ROUTABLE_ORIGIN_SESSION_KEY },
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "launch",
      userMessage: "🚀 launched",
      notifyUser: "always",
    });
    const calls = await waitForCalls(1);

    assert.deepEqual(calls, [systemEvent("🚀 launched", "session-8", NON_ROUTABLE_ORIGIN_SESSION_KEY)]);
  });

  it("preserves existing Telegram routing when Discord sessions are added", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-9",
      route: buildRoute(),
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "launch",
      userMessage: "🚀 launched",
      notifyUser: "always",
    });
    const calls = await waitForCalls(1);

    assert.equal(calls.length, 1);
    const params = asDurableSend(calls[0]);
    assert.equal(params.channel, "telegram");
    assert.equal(params.accountId, "bot");
    assert.equal(params.to, "-1001234567890");
    assert.equal(params.text, "🚀 launched");
    assert.equal(params.threadId, "11239");
  });

  it("preserves Telegram topic routing for follow-up notifications", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-10",
      route: {
        provider: "telegram",
        accountId: "bot",
        target: "-1001234567890",
        threadId: "13832",
        sessionKey: "agent:main:telegram:group:-1001234567890:topic:13832",
      },
      originChannel: "telegram|bot|-1001234567890",
      originThreadId: 13832,
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:13832",
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "completed",
      userMessage: "✅ completed",
      notifyUser: "always",
    });
    const calls = await waitForCalls(1);

    assert.equal(calls.length, 1);
    const params = asDurableSend(calls[0]);
    assert.equal(params.channel, "telegram");
    assert.equal(params.accountId, "bot");
    assert.equal(params.to, "-1001234567890");
    assert.equal(params.text, "✅ completed");
    assert.equal(params.threadId, "13832");
  });

  it("accepts a NO_REPLY completion wake (the summary went out with the message tool) without a fallback", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-routed-followup",
      route: buildRoute(),
    };
    let wakeSucceeded = 0;
    let wakeFailed = 0;

    dispatcher.dispatchSessionNotification(session as any, {
      label: "completed",
      wakeMessage: `Coding agent session completed.\n${ROUTED_REPLY_RULE}`,
      notifyUser: "never",
      completionWakeSummaryRequired: true,
      hooks: {
        onWakeSucceeded: () => { wakeSucceeded += 1; },
        onWakeFailed: () => { wakeFailed += 1; },
      },
    });

    await waitFor(() => wakeSucceeded === 1, "routed completion wake accepted");
    assert.deepEqual(calls.map((call) => call.kind), ["chat-send", "agent-wait"]);
    assert.equal(asChatSend(calls[0]).deliver, false);
    assert.deepEqual(heartbeats, []);
    assert.equal(wakeFailed, 0);
  });

  it("keeps admission separate from completion while the host run is still pending", async () => {
    rules = [{ match: (call) => call.kind === "agent-wait", outcome: "hang" }];
    const dispatcher = createDispatcher();
    const admitted: string[] = [];
    let succeeded = 0;
    dispatcher.dispatchSessionNotification({ id: "admitted", route: buildRoute() } as any, {
      label: "completed", wakeMessage: ROUTED_REPLY_RULE, notifyUser: "never", completionWakeSummaryRequired: true,
      idempotencyKey: "stable-completion",
      hooks: { onWakeAdmitted: (runId) => { admitted.push(runId); }, onWakeSucceeded: () => { succeeded += 1; } },
    });
    await waitFor(() => admitted.length === 1 && calls.some((call) => call.kind === "agent-wait"), "admission observed");
    assert.deepEqual(admitted, ["stable-completion"]);
    assert.equal(succeeded, 0);
    assert.deepEqual(heartbeats, []);
    dispatcher.dispose();
  });

  it("does not resend a completion when terminal delivery or acknowledgement is unproven", async () => {
    for (const response of ["private", "wrong-run", "malformed-ack", "array-ack"]) {
      calls = [];
      chatSendStdout = response === "malformed-ack" ? "Gateway call: chat.send\n{}" : undefined;
      if (response === "array-ack") chatSendStdout = JSON.stringify({ runId: "ack-run", status: ["started"] });
      agentWaitReply = (runId) => JSON.stringify({ runId, status: "ok", terminalReply: { disposition: "visible", text: "Private final" }, ...(response === "wrong-run" ? { terminalReceipt: { runId: "other", sourceReplyDelivered: true } } : {}) });
      const dispatcher = createDispatcher();
      let ambiguous = 0;
      let succeeded = 0;
      dispatcher.dispatchSessionNotification({ id: response, route: buildRoute() } as any, {
        label: "completed", wakeMessage: ROUTED_REPLY_RULE, notifyUser: "never", completionWakeSummaryRequired: true,
        idempotencyKey: "ack-run",
        hooks: { onWakeAmbiguous: () => { ambiguous += 1; }, onWakeSucceeded: () => { succeeded += 1; } },
      });
      await waitFor(() => ambiguous === 1, response);
      if (response === "array-ack") assert.equal(calls.length, 1);
      assert.equal(succeeded, 0);
      assert.equal(calls.filter((call) => call.kind === "chat-send").length, 1);
      assert.equal(calls.some((call) => call.kind === "system-event"), false);
      dispatcher.dispose();
    }
  });

  function fastForwardObservationDelays(): void {
    global.setTimeout = (((fn: (...args: any[]) => void, delay?: number) => {
      if (delay !== 2000) return originalSetTimeout(fn, delay);
      queueMicrotask(() => fn());
      return { unref() { return this; } } as any;
    }) as typeof setTimeout);
  }

  it("reobserves pending host results without submitting a fresh completion turn", async () => {
    fastForwardObservationDelays();
    let observations = 0;
    agentWaitReply = (runId) => JSON.stringify(++observations < 3
      ? { runId, status: observations === 1 ? "pending" : "timeout" }
      : { runId, status: "ok", terminalReceipt: { runId, sourceReplyDelivered: true }, terminalReply: { disposition: "silent" } });
    const dispatcher = createDispatcher();
    let succeeded = 0;
    dispatcher.dispatchSessionNotification({ id: "reobserve", route: buildRoute() } as any, {
      label: "completed", wakeMessage: ROUTED_REPLY_RULE, notifyUser: "never", completionWakeSummaryRequired: true,
      admittedWakeRunId: "persisted-run",
      hooks: { onWakeSucceeded: () => { succeeded += 1; } },
    });
    await waitFor(() => succeeded === 1, "terminal receipt observed");
    assert.equal(calls.filter((call) => call.kind === "chat-send").length, 0);
    assert.equal(observations, 3);
    assert.ok(calls.every((call) => call.kind === "agent-wait" && call.params.runId === "persisted-run"));
    assert.deepEqual(heartbeats, []);
  });

  it("recovers admitted wakes with their persisted delivery proof contract through the real dispatcher", async () => {
    for (const outcome of ["routed-delivered", "routed-private", "plain-visible"] as const) {
      calls = [];
      const routedReply = outcome !== "plain-visible";
      // Historical WebChat wakes used explicit routed sends. Recovery must
      // retain that run's contract even when today's WebChat route is plain.
      const persisted: PersistedSessionInfo = {
        sessionId: `recovered-${outcome}`,
        harnessSessionId: `backend-${outcome}`,
        name: outcome,
        prompt: "Task",
        workdir: "/tmp",
        status: "completed",
        costUsd: 0,
        route: { provider: "webchat", target: "browser", sessionKey: "agent:main:main" },
        completionWakeSummaryRequired: true,
        completionWakeOutcomeKey: `terminal:${outcome}`,
        completionWakeRunId: `accepted-${outcome}`,
        completionWakeRoutedReply: routedReply,
      };
      agentWaitReply = (runId) => JSON.stringify(outcome === "routed-delivered"
        ? { runId, status: "ok", terminalReceipt: { runId, sourceReplyDelivered: true }, terminalReply: { disposition: "silent" } }
        : { runId, status: "ok", terminalReply: { disposition: "visible", text: "Final response" } });
      const dispatcher = createDispatcher();
      const patches: Array<Partial<PersistedSessionInfo>> = [];
      const service = new SessionNotificationService(
        dispatcher,
        (_ref, patch) => { patches.push(patch); Object.assign(persisted, patch); },
        { getPersistedSession: () => persisted },
      );
      service.recoverAdmittedCompletionWakes([persisted]);
      await waitFor(() => outcome === "routed-private"
        ? patches.filter((patch) => patch.deliveryState === "wake_pending").length >= 2
        : Boolean(persisted.completionWakeSucceededAt), `recovery ${outcome}`);
      assert.deepEqual(calls.map((call) => call.kind), ["agent-wait"]);
      assert.equal((calls[0] as AgentWaitCall).params.runId, `accepted-${outcome}`);
      assert.equal(persisted.completionWakeSummaryRequired, outcome === "routed-private" ? true : undefined);
      assert.equal(Boolean(persisted.completionWakeSucceededAt), outcome !== "routed-private");
      assert.deepEqual(heartbeats, []);
      service.dispose();
    }
  });

  it("requires the admission journal on disk before the real dispatcher submits a completion wake", async (t) => {
    for (const scenario of ["durable", "failed-initial", "failed-retry"] as const) {
      const failedWrite = scenario !== "durable";
      const retry = scenario === "failed-retry";
      calls = [];
      const directory = mkdtempSync(join(tmpdir(), "wake-admission-journal-"));
      const store = new SessionStore({ indexPath: join(directory, "sessions.json") });
      const row: PersistedSessionInfo = {
        sessionId: `durable-${scenario}`,
        harnessSessionId: `backend-durable-${scenario}`,
        name: "Durable completion",
        prompt: "Task",
        workdir: "/tmp",
        status: "completed",
        costUsd: 0,
        route: { provider: "telegram", target: "chat", sessionKey: "agent:main:telegram:group:chat" },
        ...(retry ? {
          completionWakeSummaryRequired: true,
          completionWakeRunId: "previously-unsubmitted-run",
          completionWakeOutcomeKey: `terminal:durable-${scenario}`,
          completionWakeSubmissionState: "not_submitted" as const,
          completionWakeMessage: ROUTED_REPLY_RULE,
          completionWakeRoutedReply: true,
          completionWakeSummaryFact: { required: true, producer: "terminal" as const, outcomeKey: `terminal:durable-${scenario}` },
        } : {}),
      };
      store.replacePersistedSession(row);
      const dispatcher = createDispatcher();
      const patches: Array<Partial<PersistedSessionInfo>> = [];
      const confirmations: boolean[] = [];
      const service = new SessionNotificationService(dispatcher, (ref, patch) => {
        patches.push(patch);
        Object.assign(store.getPersistedSession(ref)!, patch);
        store.saveIndex();
      }, {
        getPersistedSession: (ref) => store.getPersistedSession(ref),
        confirmCompletionWakeAdmission: async (ref, runId, outcome) => {
          const confirmed = await store.confirmCompletionWakeAdmission(ref, runId, outcome);
          confirmations.push(confirmed);
          return confirmed;
        },
      });
      const failingSave = failedWrite
        ? t.mock.method(sessionStoreStorageInternals, "saveJsonFile", () => { throw new Error("simulated disk write failure"); })
        : undefined;
      try {
        if (retry) service.recoverAdmittedCompletionWakes(store.listPersistedSessions());
        else service.dispatch(row, {
          label: "completed",
          notifyUser: "never",
          wakeMessage: ROUTED_REPLY_RULE,
          completionWakeSummaryRequired: true,
          completionWakeOutcomeKey: `terminal:durable-${scenario}`,
        });
        if (failedWrite) {
          await waitFor(() => patches.some((patch) => patch.completionWakeSubmissionState === "unknown"), "in-memory candidate retained");
          // Reproduce the store releasing its persistence waiters while the
          // failed write leaves the previous generation on disk.
          store.flushPendingSave();
          await waitFor(() => patches.filter((patch) => patch.deliveryState === "wake_pending").length >= 2, "journal failure preserved");
          assert.equal(calls.length, 0, "failed persistence must prevent CLI submission");
          assert.deepEqual(confirmations, [false]);
          assert.equal(store.getPersistedSession(row.sessionId!)?.completionWakeSummaryRequired, true);
          assert.equal(store.getPersistedSession(row.sessionId!)?.completionWakeSubmissionState, "not_submitted");
        } else {
          await waitFor(() => Boolean(store.getPersistedSession(row.sessionId!)?.completionWakeSucceededAt), "durable run completed");
          const submitted = findCall("chat-send");
          assert.ok(submitted);
          assert.deepEqual(confirmations, [true]);
          assert.equal(await store.confirmCompletionWakeAdmission(row.sessionId!, String(submitted.params.idempotencyKey), `terminal:durable-${scenario}`), false,
            "delivered completion is no longer a pending admission");
          assert.deepEqual(calls.map((call) => call.kind), ["chat-send", "agent-wait"]);
        }
      } finally {
        service.dispose();
        store.flushPendingSave();
        failingSave?.mock.restore();
        rmSync(directory, { recursive: true, force: true });
      }
    }
  });

  it("reports a retained wake as unsubmitted when its journal rejects or its guard changes before CLI", async () => {
    for (const journalRejects of [false, true]) {
      calls = [];
      const dispatcher = createDispatcher();
      let allowed = true;
      let settleJournal!: () => void;
      const rejected: string[] = [];
      const ambiguous: string[] = [];
      const admission = new Promise<void>((resolve, reject) => {
        settleJournal = () => journalRejects ? reject(new Error("journal is unwritable")) : resolve();
      });
      const session = { id: "unsubmitted", route: buildRoute() } as any;
      dispatcher.dispatchSessionNotification(session, {
        label: "unsubmitted",
        notifyUser: "never",
        completionWakeSummaryRequired: true,
        wakeMessage: ROUTED_REPLY_RULE,
        shouldDispatch: () => allowed,
        idempotencyKey: "unsubmitted-run",
        hooks: {
          onWakeAdmitted: (_runId, routedReply, wakeMessage) => {
            assert.equal(routedReply, true);
            assert.equal(wakeMessage, ROUTED_REPLY_RULE);
            return admission;
          },
          onWakeAdmissionRejected: (runId) => rejected.push(runId),
          onWakeAmbiguous: (reason) => ambiguous.push(reason),
        },
      });
      allowed = journalRejects;
      settleJournal();
      await waitFor(() => rejected.length === 1 && ambiguous.length === 1, "known unsubmitted wake recorded");
      assert.deepEqual(rejected, ["unsubmitted-run"]);
      assert.equal(calls.length, 0);
      assert.deepEqual(heartbeats, []);
      dispatcher.dispose();
    }
  });

  it("keeps submission unknown when the executor throws after entering its CLI boundary", async () => {
    let enteredCli = false;
    wakeDeliveryExecutorInternals.execFile = (() => {
      enteredCli = true;
      throw new Error("executor failed after entering submission");
    }) as unknown as typeof wakeDeliveryExecutorInternals.execFile;
    const dispatcher = createDispatcher();
    let rejected = false;
    let ambiguous = false;
    dispatcher.dispatchSessionNotification({ id: "executor-exception", route: buildRoute() } as any, {
      label: "executor-exception",
      notifyUser: "never",
      completionWakeSummaryRequired: true,
      wakeMessage: ROUTED_REPLY_RULE,
      hooks: {
        onWakeAdmissionRejected: () => { rejected = true; },
        onWakeAmbiguous: () => { ambiguous = true; },
      },
    });
    await waitFor(() => ambiguous, "submission remains unknown");
    assert.equal(enteredCli, true);
    assert.equal(rejected, false);
    assert.deepEqual(heartbeats, []);
    dispatcher.dispose();
  });

  it("retries a proven unsubmitted wake with the saved identity and original routed message", async () => {
    const dispatcher = createDispatcher();
    let completed = false;
    const retained: string[] = [];
    dispatcher.dispatchSessionNotification({ id: "unsubmitted-retry", route: buildRoute() } as any, {
      label: "unsubmitted-retry",
      notifyUser: "never",
      completionWakeSummaryRequired: true,
      wakeMessage: ROUTED_REPLY_RULE,
      admittedWakeRunId: "saved-unsubmitted-run",
      admittedWakeRoutedReply: true,
      retryUnsubmittedWake: true,
      hooks: {
        onWakeAdmitted: (runId) => { retained.push(runId); },
        onWakeSucceeded: () => { completed = true; },
      },
    });
    await waitFor(() => completed, "saved identity submitted and delivered");
    assert.deepEqual(retained, ["saved-unsubmitted-run"]);
    assert.deepEqual(calls.map((call) => call.kind), ["chat-send", "agent-wait"]);
    const submitted = findCall("chat-send")!;
    assert.equal(submitted.params.idempotencyKey, "saved-unsubmitted-run");
    assert.equal(submitted.params.message, ROUTED_REPLY_RULE);
    assert.equal(submitted.params.deliver, false);
    assert.deepEqual(heartbeats, []);
    dispatcher.dispose();
  });

  it("pins WebChat completion wakes to an explicit internal origin even on an external-shaped session key", async () => {
    let sdkCalls = 0;
    wakeDeliveryExecutorInternals.callGatewayFromCli = async (...args) => {
      sdkCalls += 1;
      return await fakeGatewayCall(...args);
    };
    agentWaitReply = (runId) => JSON.stringify({ runId, status: "ok", terminalReply: { disposition: "visible", text: "Visible WebChat summary" } });
    const dispatcher = createDispatcher();
    let started = false;
    let routedReply: boolean | undefined;
    const key = "agent:main:telegram:group:chat:topic:22";
    dispatcher.dispatchSessionNotification({
      id: "ordinary-webchat", route: { provider: "webchat", target: key, sessionKey: key, accountId: "legacy-bot", threadId: "22" },
      originThreadId: 22,
    } as any, {
      label: "ordinary-webchat",
      wakeMessage: "Reply with an ordinary visible final answer in this WebChat session.",
      completionWakeSummaryRequired: true,
      notifyUser: "never",
      hooks: {
        onWakeAdmitted: (_runId, contract) => { routedReply = contract; },
        onWakeSucceeded: () => { started = true; },
      },
    });
    await waitFor(() => started, "visible WebChat final received");
    assert.equal(sdkCalls, 1);
    assert.equal(routedReply, false);
    assert.deepEqual(calls.map((call) => call.kind), ["chat-send", "agent-wait"]);
    const submitted = findCall("chat-send")!;
    assert.equal(submitted.params.deliver, false);
    assert.equal(submitted.params.originatingChannel, "webchat");
    assert.equal(submitted.params.originatingTo, key);
    assert.equal(submitted.params.originatingAccountId, undefined);
    assert.equal(submitted.params.originatingThreadId, undefined);
    assert.deepEqual(heartbeats, []);
    dispatcher.dispose();
  });

  it("preserves pending delivery after a noncompletion CLI connection failure", async () => {
    rules = [{ match: (call) => call.kind === "chat-send", outcome: "failed", error: "connection closed after admission" }];
    const dispatcher = createDispatcher();
    let ambiguous = 0;
    dispatcher.dispatchSessionNotification({ id: "connection-loss", route: buildRoute() } as any, {
      label: "waiting", wakeMessage: "Waiting for your input", notifyUser: "never",
      hooks: { onWakeAmbiguous: () => { ambiguous += 1; } },
    });
    await waitFor(() => ambiguous === 1, "connection ambiguity retained");
    assert.deepEqual(calls.map((call) => call.kind), ["chat-send"]);
    assert.deepEqual(heartbeats, []);
  });

  it("hands a held wake to the system-event queue when the dispatcher stops, instead of dropping it", async () => {
    const dispatcher = createDispatcher();
    dispatcher.dispatchSessionNotification({ id: "held", route: buildRoute() } as any, {
      label: "failed",
      wakeMessage: "[held] Failed. ID: held",
      notifyUser: "never",
      deferWakeMs: 60_000,
      skipDeferredWake: () => undefined,
    });
    await new Promise((resolve) => originalSetTimeout(resolve, 20));
    assert.equal(calls.some((call) => call.kind === "chat-send"), false, "still held");
    dispatcher.dispose();
    // Handed to the in-process system-event queue, not a CLI chat.send that a stopping Gateway could refuse.
    await waitFor(() => calls.some((call) => call.kind === "system-event"), "held wake enqueued on dispose");
    assert.equal(calls.some((call) => call.kind === "chat-send"), false);
    const event = calls.find((call) => call.kind === "system-event") as { text: string; sessionKey: string };
    assert.equal(event.text, "[held] Failed. ID: held");
    assert.equal(event.sessionKey, buildRoute().sessionKey);
  });

  it("preserves an admitted plain-reply obligation without a fallback after silent completion", async () => {
    agentWaitReply = (runId) => JSON.stringify({ runId, status: "ok", terminalReply: { disposition: "silent" } });
    const dispatcher = createDispatcher();
    let wakeSucceeded = 0;
    let ambiguous = 0;
    dispatcher.dispatchSessionNotification({ id: "plain-followup", route: buildRoute({ provider: "webchat", target: "agent:main:main", sessionKey: "agent:main:main" }) } as any, {
      label: "completed",
      wakeMessage: "Coding agent session completed. Your reply is sent to the user; do not answer NO_REPLY.",
      notifyUser: "never",
      completionWakeSummaryRequired: true,
      hooks: { onWakeSucceeded: () => { wakeSucceeded += 1; }, onWakeAmbiguous: () => { ambiguous += 1; } },
    });
    await waitFor(() => ambiguous === 1, "silent completion remains unconfirmed");
    assert.deepEqual(calls.map((call) => call.kind), ["chat-send", "agent-wait"]);
    assert.equal(wakeSucceeded, 0);
    assert.deepEqual(heartbeats, []);
  });

  it("holds a deferred wake and skips it when the orchestrator already read the outcome", async () => {
    const delays: number[] = [];
    global.setTimeout = (((fn: (...args: any[]) => void, delay?: number) => {
      delays.push(delay ?? 0);
      if (delay !== 15_000) return originalSetTimeout(fn, delay);
      queueMicrotask(() => fn());
      return { fake: true, unref() { return this; } } as any;
    }) as typeof setTimeout);
    const dispatcher = createDispatcher();
    const skipped: string[] = [];
    let seen = true;
    const request = (id: string) => ({
      label: "failed",
      userMessage: "❌ [fail] Failed",
      wakeMessage: `[fail] Failed. ID: ${id}`,
      notifyUser: "always" as const,
      deferWakeMs: 15_000,
      skipDeferredWake: () => seen ? "the launching orchestrator turn already saw the failure" : undefined,
      hooks: { onWakeSkipped: (reason: string) => { skipped.push(reason); } },
    });

    dispatcher.dispatchSessionNotification({ id: "seen", route: buildRoute() } as any, request("seen"));
    await waitFor(() => skipped.length === 1, "deferred wake skipped");
    assert.equal(delays.includes(15_000), true);
    assert.equal(calls.some((call) => call.kind === "chat-send"), false);
    assert.equal(calls.some((call) => call.kind === "durable-send"), true, "the user still gets the failure notice");

    seen = false;
    dispatcher.dispatchSessionNotification({ id: "unseen", route: buildRoute() } as any, request("unseen"));
    await waitFor(() => calls.some((call) => call.kind === "chat-send"), "deferred wake sent");
    assert.equal(asChatSend(calls.find((call) => call.kind === "chat-send")!).message, "[fail] Failed. ID: unseen");
    assert.deepEqual(skipped, ["the launching orchestrator turn already saw the failure"]);
  });

  it("marks completion follow-up wakes successful after normal marker-free final text", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-visible-followup",
      route: buildRoute(),
    };
    let wakeSucceeded = 0;
    let wakeFailed = 0;

    dispatcher.dispatchSessionNotification(session as any, {
      label: "completed",
      wakeMessage: "Coding agent session completed. Send the user a short factual completion summary.",
      notifyUser: "never",
      completionWakeSummaryRequired: true,
      hooks: {
        onWakeSucceeded: () => { wakeSucceeded += 1; },
        onWakeFailed: () => { wakeFailed += 1; },
      },
    });

    await waitForCalls(1);
    await waitFor(() => wakeSucceeded === 1, "completion follow-up wake validation success");

    assert.equal(wakeSucceeded, 1);
    assert.equal(wakeFailed, 0);
  });

  it("does not treat legacy completion skip marker text as a transport skip", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-skipped-followup",
      route: buildRoute(),
    };
    let skippedReason = "";
    let wakeSucceeded = 0;
    let wakeFailed = 0;

    dispatcher.dispatchSessionNotification(session as any, {
      label: "completed",
      wakeMessage: "Coding agent session completed. Send the user a short factual completion summary.",
      notifyUser: "never",
      completionWakeSummaryRequired: true,
      hooks: {
        onWakeSucceeded: () => { wakeSucceeded += 1; },
        onWakeSkipped: (reason) => { skippedReason = reason; },
        onWakeFailed: () => { wakeFailed += 1; },
      },
    });

    await waitForCalls(1);
    await waitFor(() => wakeSucceeded === 1, "completion follow-up wake success");

    assert.equal(wakeSucceeded, 1);
    assert.equal(wakeFailed, 0);
    assert.equal(skippedReason, "");
  });

  it("repairs Telegram topic follow-ups before notifying or waking", async () => {
    const dispatcher = createDispatcher();
    const session: FakeSession = {
      id: "session-telegram-topic-repair",
      route: {
        provider: "telegram",
        accountId: "bot",
        target: "5551234",
        threadId: "13832",
        sessionKey: "agent:main:telegram:group:-1001234567890:topic:13832",
      },
      originChannel: "telegram",
      originThreadId: 13832,
      originSessionKey: "agent:main:telegram:group:-1001234567890:topic:13832",
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "completed",
      userMessage: "✅ completed",
      wakeMessage: "Coding agent session completed.",
      notifyUser: "always",
    });
    const calls = await waitForCalls(2);

    assert.equal(calls.length, 2);
    const notifyCall = calls.find((call) => call.kind === "durable-send");
    const wakeCall = calls.find((call) => call.kind === "chat-send");
    assert.ok(notifyCall, "expected a durable-send notification");
    assert.ok(wakeCall, "expected a chat.send wake call");

    const notifyArgs = asDurableSend(notifyCall);
    assert.equal(notifyArgs.to, "-1001234567890");
    assert.equal(notifyArgs.threadId, "13832");

    const wakeParams = asChatSend(wakeCall);
    assert.equal(wakeParams.sessionKey, "agent:main:telegram:group:-1001234567890:topic:13832");
    assert.equal(wakeParams.channel, undefined);
    assert.equal(wakeParams.accountId, undefined);
    assert.equal(wakeParams.target, undefined);
    assert.equal(wakeParams.threadId, undefined);
  });

  it("treats empty button rows as a plain direct notification instead of an interactive failure", async () => {
    const dispatcher = createDispatcher();
    // An explicit system route is not directly deliverable; its session key
    // still identifies the origin conversation for the system event.
    const session: FakeSession = {
      id: "session-empty-button-rows",
      route: { provider: "system", target: "system", sessionKey: NON_ROUTABLE_ORIGIN_SESSION_KEY },
    };

    dispatcher.dispatchSessionNotification(session as any, {
      label: "launch",
      userMessage: "🚀 launched",
      notifyUser: "always",
      buttons: [[], []],
    });
    const calls = await waitForCalls(1);

    assert.deepEqual(calls, [systemEvent("🚀 launched", "session-empty-button-rows", NON_ROUTABLE_ORIGIN_SESSION_KEY)]);
  });

  describe("restart and channel-binding recovery", () => {
    const originalBindingDelays = wakeDeliveryExecutorInternals.bindingRefusalRetryDelaysMs;
    const bindingError = (message = "SessionBindingError: Session binding owner changed for telegram:bot") =>
      Object.assign(new Error(message), { name: "GatewayClientRequestError", code: "INVALID_REQUEST", gatewayCode: "INVALID_REQUEST" });

    /** chat.send through the authenticated SDK: refuse the first `refusals` attempts before admission. */
    function refuseChatSends(refusals: number, error: () => Error = bindingError): void {
      let attempts = 0;
      wakeDeliveryExecutorInternals.callGatewayFromCli = async (method, opts, params, extra) => {
        attempts += 1;
        if (attempts <= refusals) {
          calls.push({ kind: "chat-send", argv: [], params: params as Record<string, unknown> });
          throw error();
        }
        return await fakeGatewayCall(method, opts, params, extra);
      };
    }

    function recoverableRow(id: string, overrides: Partial<PersistedSessionInfo> = {}): PersistedSessionInfo {
      return {
        sessionId: id,
        harnessSessionId: `backend-${id}`,
        name: id,
        prompt: "Task",
        workdir: "/tmp",
        status: "completed",
        costUsd: 0,
        route: { provider: "telegram", accountId: "bot", target: "-1001234567890", threadId: "104", sessionKey: "agent:main:telegram:group:-1001234567890:topic:104" },
        completionWakeSummaryRequired: true,
        completionWakeOutcomeKey: `terminal:${id}`,
        completionWakeRunId: `run-${id}`,
        completionWakeRoutedReply: true,
        completionWakeSummaryFact: { required: true, producer: "terminal", outcomeKey: `terminal:${id}` },
        ...overrides,
      };
    }

    beforeEach(() => {
      wakeDeliveryExecutorInternals.bindingRefusalRetryDelaysMs = [1, 1, 1, 1];
    });
    afterEach(() => {
      wakeDeliveryExecutorInternals.bindingRefusalRetryDelaysMs = originalBindingDelays;
    });

    it("types a restored ok result without a receipt and never counts it as delivery", () => {
      const restored = JSON.stringify({ runId: "r1", status: "ok", startedAt: 1, endedAt: 2 });
      for (const routedReply of [true, false]) {
        // A run submitted by this process is live: no restored label.
        assert.deepEqual(validateCompletionFollowupWakeSuccess(restored, routedReply, "r1"),
          { outcome: "ambiguous", reason: "completion wake has no confirmed visible summary delivery" });
        assert.deepEqual(validateCompletionFollowupWakeSuccess(restored, routedReply, "r1", true), {
          outcome: "ambiguous",
          reason: "completion wake run was restored after a Gateway restart without a delivery receipt",
          pendingReason: "restored_without_receipt",
        });
      }
      // A live result keeps its untyped reason; a matching receipt still succeeds.
      const live = validateCompletionFollowupWakeSuccess(JSON.stringify({ runId: "r1", status: "ok", terminalReply: { disposition: "silent" } }), true, "r1", true);
      assert.equal(live.outcome, "ambiguous");
      assert.equal((live as { pendingReason?: string }).pendingReason, undefined);
      assert.deepEqual(validateCompletionFollowupWakeSuccess(JSON.stringify({ runId: "r1", status: "ok", startedAt: 1,
        terminalReceipt: { runId: "r1", sourceReplyDelivered: true } }), true, "r1", true), { outcome: "success" });
      for (const status of ["error", "timeout"]) {
        assert.equal((validateCompletionFollowupWakeSuccess(JSON.stringify({ runId: "r1", status }), true, "r1", true) as { pendingReason?: string }).pendingReason, undefined);
      }
    });

    it("confirms a restart only from the resumed run's own source delivery receipt", async () => {
      fastForwardObservationDelays();
      const persisted = recoverableRow("resume", { completionWakeSubmissionState: "unknown" });
      const dispatcher = createDispatcher();
      const service = new SessionNotificationService(dispatcher,
        (_ref, patch) => { Object.assign(persisted, patch); }, { getPersistedSession: () => persisted });
      const { sessionKey, accountId, target, threadId } = persisted.route!;
      const ctx = { runId: "continued", sessionId: "owner", sessionKey };
      agentWaitReply = (runId) => {
        if (runId === "continued") return JSON.stringify({ runId, status: "ok",
          terminalReceipt: { runId, sessionId: ctx.sessionId, sourceReplyDelivered: true } });
        dispatcher.restartWakes.prompt({ ...ctx,
          inputProvenance: { kind: "internal_system", sourceTool: "restart", runId } });
        dispatcher.restartWakes.tool({ toolName: "message", runId: ctx.runId,
          params: { action: "send", final: true, channel: "telegram", accountId, target, threadId } }, ctx);
        return JSON.stringify({ runId, status: "timeout" });
      };
      service.recoverAdmittedCompletionWakes([persisted]);
      await waitFor(() => Boolean(persisted.completionWakeSucceededAt || persisted.completionWakePendingReason), "restart");
      assert.equal(persisted.completionWakeSummaryRequired, undefined);
      assert.ok(persisted.completionWakeSucceededAt);
      assert.equal(persisted.completionWakeRunId, "run-resume");
      assert.deepEqual(calls.map(c => [c.kind, c.kind === "agent-wait" && c.params.runId]), [["agent-wait", "run-resume"], ["agent-wait", "continued"]]);
      assert.deepEqual(heartbeats, []);
      service.dispose();
    });

    for (const mismatch of ["source", "session", "account", "target", "topic", "progress", "duplicate",
      "wrong receipt", "wrong session", "no receipt", "not delivered", "second send during wait"]) {
      it(`keeps the original wake pending on restart with ${mismatch}`, async () => {
        fastForwardObservationDelays();
        const row = recoverableRow("guard", { completionWakeSubmissionState: "unknown" });
        const dispatcher = createDispatcher();
        let settled = false;
        const service = new SessionNotificationService(dispatcher, (_ref, patch) => {
          Object.assign(row, patch);
          if ("completionWakePendingReason" in patch && !("completionWakeIssuedAt" in patch)) settled = true;
        }, { getPersistedSession: () => row });
        const { sessionKey, accountId, target, threadId } = row.route!;
        const ctx = { runId: "resumed", sessionId: "owner", sessionKey };
        dispatcher.restartWakes.prompt({ ...ctx, inputProvenance: { kind: "internal_system",
          sourceTool: mismatch === "source" ? "cron" : "restart", runId: row.completionWakeRunId } });
        const send = () => dispatcher.restartWakes.tool({ toolName: "message", runId: ctx.runId,
          params: { action: "send", final: mismatch !== "progress", channel: "telegram",
            accountId: mismatch === "account" ? "other" : accountId,
            target: mismatch === "target" ? "other" : target,
            threadId: mismatch === "topic" ? "other" : threadId } },
        { ...ctx, sessionId: mismatch === "session" ? "other" : ctx.sessionId });
        send();
        if (mismatch === "duplicate") send();
        agentWaitReply = (runId) => {
          if (runId !== ctx.runId) return JSON.stringify({ runId, status: "timeout" });
          if (mismatch === "second send during wait") send();
          return JSON.stringify({ runId, status: "ok", terminalReceipt: mismatch === "no receipt" ? undefined : {
            runId: mismatch === "wrong receipt" ? "other" : runId,
            sessionId: mismatch === "wrong session" ? "other" : ctx.sessionId,
            sourceReplyDelivered: mismatch !== "not delivered",
          } });
        };
        service.recoverAdmittedCompletionWakes([row]);
        await waitFor(() => settled, "restart decision");
        assert.equal(row.deliveryState, "wake_pending");
        assert.equal(row.completionWakeSummaryRequired, true);
        assert.equal(row.completionWakeSucceededAt, undefined);
        assert.equal(row.completionWakeRunId, "run-guard");
        assert.ok(calls.every(c => c.kind === "agent-wait"));
        assert.equal(calls.length, mismatch.startsWith("wrong") || ["no receipt", "not delivered", "second send during wait"].includes(mismatch) ? 2 : 4);
        service.dispose();
      });
    }

    it("retries only reads when recovery loses the CLI connection before a matching receipt", async () => {
      fastForwardObservationDelays();
      rules = [{ match: (call) => call.kind === "agent-wait", outcome: "failed", error: "Gateway closed" }];
      const persisted = recoverableRow("disconnect", { completionWakeSubmissionState: "unknown" });
      const service = new SessionNotificationService(createDispatcher(),
        (_ref, patch) => { Object.assign(persisted, patch); },
        { getPersistedSession: () => persisted });
      service.recoverAdmittedCompletionWakes([persisted]);
      await waitFor(() => Boolean(persisted.completionWakeSucceededAt), "receipt after reconnect");
      assert.equal(calls.length, 2);
      assert.ok(calls.every((call) => call.kind === "agent-wait" && call.params.runId === "run-disconnect"));
      assert.deepEqual(heartbeats, []);
      service.dispose();
    });

    for (const response of ["timeout", "pending", "disconnect"]) {
      it(`keeps recovery pending after four ${response} reads and accepts later proof`, async () => {
        fastForwardObservationDelays();
        if (response === "disconnect") {
          rules = [{ match: (call) => call.kind === "agent-wait", outcome: "failed", once: false }];
        } else {
          agentWaitReply = (runId) => JSON.stringify(response === "pending"
            ? { runId, status: "pending", timeoutPhase: "queue", providerStarted: false }
            : { runId, status: "timeout" });
        }
        const persisted = recoverableRow("interrupted", { completionWakeSubmissionState: "unknown" });
        const service = new SessionNotificationService(createDispatcher(),
          (_ref, patch) => { Object.assign(persisted, patch); },
          { getPersistedSession: () => persisted });
        service.recoverAdmittedCompletionWakes([persisted]);
        await waitFor(() => persisted.completionWakePendingReason === "recovery_wait_exhausted", "bounded recovery");
        assert.equal(calls.length, 4);
        assert.equal(persisted.completionWakeSummaryRequired, true);
        assert.equal(persisted.completionWakeSubmissionState, "unknown");
        assert.equal(persisted.deliveryState, "wake_pending");
        assert.equal(persisted.completionWakeSucceededAt, undefined);
        assert.match(formatStats(computeSessionMetrics([persisted], []), 0, []), /recovery_wait_exhausted: 1/);
        service.dispose();

        rules = [];
        agentWaitReply = undefined;
        const later = new SessionNotificationService(createDispatcher(),
          (_ref, patch) => { Object.assign(persisted, patch); },
          { getPersistedSession: () => persisted });
        later.recoverAdmittedCompletionWakes([persisted]);
        await waitFor(() => Boolean(persisted.completionWakeSucceededAt), "later receipt");
        assert.equal(persisted.completionWakePendingReason, undefined);
        assert.equal(calls.length, 5);
        assert.ok(calls.every((call) => call.kind === "agent-wait" && call.params.runId === "run-interrupted"));
        assert.deepEqual(heartbeats, []);
        later.dispose();
      });
    }

    it("cancels a pending recovery read when the Gateway stops", async () => {
      rules = [{ match: (call) => call.kind === "agent-wait", outcome: "failed" }];
      const dispatcher = createDispatcher();
      const outcomes: string[] = [];
      dispatcher.dispatchSessionNotification({ id: "stop", route: buildRoute() } as any, {
        label: "completed", wakeMessage: ROUTED_REPLY_RULE, notifyUser: "never",
        completionWakeSummaryRequired: true, admittedWakeRunId: "saved",
        hooks: {
          onWakeAmbiguous: () => { outcomes.push("ambiguous"); },
          onWakeSucceeded: () => { outcomes.push("success"); },
        },
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      dispatcher.dispose();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(outcomes, []);
      assert.deepEqual(calls.map((call) => call.kind), ["agent-wait"]);
      assert.deepEqual(heartbeats, []);
    });

    it("stops recovery on a mismatched run or malformed status without taking delivery credit", async () => {
      fastForwardObservationDelays();
      for (const result of [
        { runId: "other", status: "timeout" },
        { runId: "other", status: "pending" },
        { runId: "saved", status: ["ok"], terminalReceipt: { runId: "saved", sourceReplyDelivered: true } },
      ]) {
        calls = [];
        agentWaitReply = () => JSON.stringify(result);
        const dispatcher = createDispatcher();
        const outcomes: string[] = [];
        dispatcher.dispatchSessionNotification({ id: "mismatch", route: buildRoute() } as any, {
          label: "completed", wakeMessage: ROUTED_REPLY_RULE, notifyUser: "never",
          completionWakeSummaryRequired: true, admittedWakeRunId: "saved",
          hooks: {
            onWakeAmbiguous: (_reason, pendingReason) => { outcomes.push(pendingReason ?? "unknown"); },
            onWakeSucceeded: () => { outcomes.push("success"); },
          },
        });
        await waitFor(() => outcomes.length > 0, "mismatched observation");
        assert.deepEqual(outcomes, ["unknown"]);
        assert.deepEqual(calls.map((call) => call.kind), ["agent-wait"]);
        assert.deepEqual(heartbeats, []);
        dispatcher.dispose();
      }
    });

    it("keeps a restored admitted wake pending with a visible typed reason and no resend", async () => {
      agentWaitReply = (runId) => JSON.stringify({ runId, status: "ok", startedAt: 1, endedAt: 2 });
      const persisted = recoverableRow("restored", { completionWakeSubmissionState: "unknown", completionWakeMessage: ROUTED_REPLY_RULE });
      const dispatcher = createDispatcher();
      const patches: Array<Partial<PersistedSessionInfo>> = [];
      const service = new SessionNotificationService(dispatcher,
        (_ref, patch) => { patches.push(patch); Object.assign(persisted, patch); },
        { getPersistedSession: () => persisted });
      service.recoverAdmittedCompletionWakes([persisted]);
      await waitFor(() => persisted.completionWakePendingReason === "restored_without_receipt", "typed pending reason");
      assert.deepEqual(calls.map((call) => call.kind), ["agent-wait"]);
      assert.equal(persisted.completionWakeSummaryRequired, true);
      assert.equal(persisted.deliveryState, "wake_pending");
      assert.equal(persisted.completionWakeSucceededAt, undefined);
      assert.equal(persisted.completionWakeSubmissionState, "unknown", "an admitted run is never resubmitted");
      assert.deepEqual(heartbeats, []);
      const stats = formatStats(computeSessionMetrics([persisted], []), 0, []);
      assert.match(stats, /Completion follow-ups pending/);
      assert.match(stats, /restored_without_receipt: 1/);
      service.dispose();

      // A later receipt clears the obligation and the typed reason.
      calls = [];
      agentWaitReply = undefined;
      const later = new SessionNotificationService(createDispatcher(),
        (_ref, patch) => { Object.assign(persisted, patch); },
        { getPersistedSession: () => persisted });
      later.recoverAdmittedCompletionWakes([persisted]);
      await waitFor(() => Boolean(persisted.completionWakeSucceededAt), "receipt observed");
      assert.equal(persisted.completionWakePendingReason, undefined);
      assert.deepEqual(calls.map((call) => call.kind), ["agent-wait"]);
      assert.doesNotMatch(formatStats(computeSessionMetrics([persisted], []), 0, []), /Completion follow-ups pending/);
      later.dispose();
    });

    it("classifies only the host's binding-adapter refusal as a retryable pre-admission refusal", () => {
      assert.equal(isBindingAdapterUnavailableRefusal(bindingError()), true);
      assert.equal(isBindingAdapterUnavailableRefusal(Object.assign(new Error("refused"), { code: "INVALID_REQUEST", details: { code: "BINDING_ADAPTER_UNAVAILABLE" } })), true);
      // Without host evidence of a pre-admission refusal, other binding messages are not retried.
      for (const message of [
        "SessionBindingError: Session binding adapter unavailable for telegram:bot",
        "SessionBindingError: Generic conversation binding owner is no longer available",
        "SessionBindingError: Session binding adapter does not support binding for telegram:bot",
      ]) assert.equal(isBindingAdapterUnavailableRefusal(bindingError(message)), false, message);
      // CLI path: a numeric exit code never proves INVALID_REQUEST.
      assert.equal(isBindingAdapterUnavailableRefusal(Object.assign(
        new Error("Command failed: SessionBindingError: Session binding owner changed for telegram:bot"), { code: 1 })), false);
      assert.equal(isBindingAdapterUnavailableRefusal(Object.assign(bindingError(), { code: "UNAVAILABLE", gatewayCode: "UNAVAILABLE" })), false);
      assert.equal(isBindingAdapterUnavailableRefusal(new Error("connection closed after admission")), false);
      assert.equal(isBindingAdapterUnavailableRefusal(Object.assign(new Error("spawn openclaw ENOENT"), { code: "ENOENT" })), false);
    });

    it("resends a binding-refused recovery wake with the same identity until the host admits it", async () => {
      refuseChatSends(2);
      const persisted = recoverableRow("binding-ready", { completionWakeSubmissionState: "not_submitted", completionWakeMessage: ROUTED_REPLY_RULE });
      const dispatcher = createDispatcher();
      const patches: Array<Partial<PersistedSessionInfo>> = [];
      const service = new SessionNotificationService(dispatcher,
        (_ref, patch) => { patches.push(patch); Object.assign(persisted, patch); },
        { getPersistedSession: () => persisted });
      service.recoverAdmittedCompletionWakes([persisted]);
      await waitFor(() => Boolean(persisted.completionWakeSucceededAt), "admitted after the binding became ready");
      const sends = calls.filter((call) => call.kind === "chat-send");
      assert.equal(sends.length, 3);
      assert.deepEqual(new Set(sends.map((call) => (call as ChatSendCall).params.idempotencyKey)), new Set(["run-binding-ready"]));
      assert.deepEqual(calls.map((call) => call.kind), ["chat-send", "chat-send", "chat-send", "agent-wait"]);
      // Each refusal is journaled as unsubmitted, then journaled again before the resend.
      assert.deepEqual(patches.filter((patch) => patch.completionWakeSubmissionState).map((patch) => patch.completionWakeSubmissionState),
        ["unknown", "not_submitted", "unknown", "not_submitted", "unknown"]);
      assert.ok(patches.some((patch) => patch.completionWakePendingReason === "binding_adapter_unavailable"));
      assert.equal(persisted.completionWakePendingReason, undefined);
      assert.equal(persisted.completionWakeSummaryRequired, undefined);
      assert.deepEqual(heartbeats, []);
      assert.equal(calls.some((call) => call.kind === "system-event"), false);
      service.dispose();
    });

    it("stops after the retry bound and keeps the wake pending, retryable and typed", async () => {
      refuseChatSends(Number.POSITIVE_INFINITY);
      const persisted = recoverableRow("binding-stuck", { completionWakeSubmissionState: "not_submitted", completionWakeMessage: ROUTED_REPLY_RULE });
      const dispatcher = createDispatcher();
      const ambiguous: Array<[string, string | undefined]> = [];
      const service = new SessionNotificationService(dispatcher,
        (_ref, patch) => { Object.assign(persisted, patch); },
        { getPersistedSession: () => persisted });
      service.recoverAdmittedCompletionWakes([persisted]);
      await waitFor(() => persisted.deliveryState === "wake_pending"
        && persisted.completionWakePendingReason === "binding_adapter_unavailable"
        && calls.length === 5, "retry bound reached");
      await new Promise((resolve) => originalSetTimeout(resolve, 50));
      assert.equal(calls.length, 5, "no send after the bound");
      assert.ok(calls.every((call) => call.kind === "chat-send" && call.params.idempotencyKey === "run-binding-stuck"));
      assert.equal(persisted.completionWakeSubmissionState, "not_submitted", "the next Gateway start may retry it");
      assert.equal(persisted.completionWakeSummaryRequired, true);
      assert.equal(persisted.completionWakeSucceededAt, undefined);
      assert.deepEqual(heartbeats, []);
      assert.match(formatStats(computeSessionMetrics([persisted], []), 0, []), /binding_adapter_unavailable: 1/);
      service.dispose();

      // Direct dispatcher hooks receive the typed reason; no fallback system event is sent.
      calls = [];
      refuseChatSends(Number.POSITIVE_INFINITY);
      const direct = createDispatcher();
      const rejected: string[] = [];
      direct.dispatchSessionNotification({ id: "binding-hooks", route: buildRoute() } as any, {
        label: "completed", wakeMessage: ROUTED_REPLY_RULE, notifyUser: "never", completionWakeSummaryRequired: true,
        idempotencyKey: "binding-hooks-run",
        hooks: {
          onWakeAdmissionRejected: (runId) => { rejected.push(runId); },
          onWakeAmbiguous: (reason, pendingReason) => { ambiguous.push([reason, pendingReason]); },
        },
      });
      await waitFor(() => ambiguous.length === 1, "bounded refusal reported");
      assert.deepEqual(ambiguous, [["completion wake was rejected before admission", "binding_adapter_unavailable"]]);
      assert.deepEqual(rejected, ["binding-hooks-run"]);
      assert.equal(calls.filter((call) => call.kind === "chat-send").length, 5);
      assert.equal(calls.some((call) => call.kind === "system-event"), false);
      direct.dispose();
    });

    it("keeps a resend that fails in transit after a refusal unknown and untyped", async () => {
      let attempts = 0;
      wakeDeliveryExecutorInternals.callGatewayFromCli = async (_method, _opts, params) => {
        attempts += 1;
        calls.push({ kind: "chat-send", argv: [], params: params as Record<string, unknown> });
        if (attempts === 1) throw bindingError();
        throw Object.assign(new Error("gateway connection closed"), { code: "UNAVAILABLE", gatewayCode: "UNAVAILABLE" });
      };
      const persisted = recoverableRow("binding-transit", { completionWakeSubmissionState: "not_submitted", completionWakeMessage: ROUTED_REPLY_RULE });
      const ambiguous: Array<[string, string | undefined]> = [];
      const service = new SessionNotificationService(createDispatcher(),
        (_ref, patch) => { Object.assign(persisted, patch); },
        { getPersistedSession: () => persisted });
      service.dispatch(persisted, {
        label: "completion-wake-recovery", completionWakeSummaryRequired: true,
        completionWakeOutcomeKey: persisted.completionWakeOutcomeKey, completionSummary: persisted.completionWakeSummaryFact,
        wakeMessage: "Observe the previously admitted completion follow-up.", notifyUser: "never",
        hooks: { onWakeAmbiguous: (reason, pendingReason) => { ambiguous.push([reason, pendingReason]); } },
      });
      await waitFor(() => ambiguous.length === 1, "transit failure reported");
      assert.deepEqual(ambiguous, [["wake delivery remains unconfirmed", undefined]]);
      assert.equal(attempts, 2);
      assert.equal(persisted.completionWakeSubmissionState, "unknown", "the resend may have been admitted");
      assert.equal(persisted.completionWakePendingReason, undefined);
      assert.equal(persisted.deliveryState, "wake_pending");
      assert.doesNotMatch(formatStats(computeSessionMetrics([persisted], []), 0, []), /binding_adapter_unavailable/);
      service.dispose();
    });

    it("never retries a binding message on the CLI path, whatever its exit status", async () => {
      rules = [{ match: (call) => call.kind === "chat-send", outcome: "failed",
        error: "GatewayClientRequestError: SessionBindingError: Session binding owner changed for telegram:bot" }];
      const dispatcher = createDispatcher();
      const ambiguous: Array<string | undefined> = [];
      dispatcher.dispatchSessionNotification({ id: "cli-binding", route: buildRoute() } as any, {
        label: "waiting", wakeMessage: "Waiting for your input", notifyUser: "never",
        hooks: { onWakeAmbiguous: (_reason, pendingReason) => { ambiguous.push(pendingReason); } },
      });
      await waitFor(() => ambiguous.length === 1, "CLI failure kept unknown");
      await new Promise((resolve) => originalSetTimeout(resolve, 30));
      assert.deepEqual(ambiguous, [undefined]);
      assert.deepEqual(calls.map((call) => call.kind), ["chat-send"]);
      assert.deepEqual(heartbeats, []);
      dispatcher.dispose();
    });

    it("settles a pending binding resend on dispose and keeps it retryable", async () => {
      wakeDeliveryExecutorInternals.bindingRefusalRetryDelaysMs = [60_000, 60_000, 60_000, 60_000];
      refuseChatSends(Number.POSITIVE_INFINITY);
      const persisted = recoverableRow("binding-dispose", { completionWakeSubmissionState: "not_submitted", completionWakeMessage: ROUTED_REPLY_RULE });
      const ambiguous: Array<string | undefined> = [];
      const service = new SessionNotificationService(createDispatcher(),
        (_ref, patch) => { Object.assign(persisted, patch); },
        { getPersistedSession: () => persisted });
      service.dispatch(persisted, {
        label: "completion-wake-recovery", completionWakeSummaryRequired: true,
        completionWakeOutcomeKey: persisted.completionWakeOutcomeKey, completionSummary: persisted.completionWakeSummaryFact,
        wakeMessage: "Observe the previously admitted completion follow-up.", notifyUser: "never",
        hooks: { onWakeAmbiguous: (_reason, pendingReason) => { ambiguous.push(pendingReason); } },
      });
      await waitFor(() => calls.length === 1 && persisted.completionWakeSubmissionState === "not_submitted"
        && persisted.completionWakePendingReason === "binding_adapter_unavailable", "first refusal journaled");
      service.dispose();
      await waitFor(() => ambiguous.length === 1, "pending resend settled");
      assert.deepEqual(ambiguous, ["binding_adapter_unavailable"]);
      assert.equal(calls.length, 1, "no resend after the stop");
      assert.equal(persisted.completionWakeSubmissionState, "not_submitted");
      assert.equal(persisted.completionWakePendingReason, "binding_adapter_unavailable");
      assert.equal(persisted.deliveryState, "wake_pending");
      assert.equal(persisted.completionWakeSummaryRequired, true);
      assert.equal(calls.some((call) => call.kind === "system-event"), false);
      assert.deepEqual(heartbeats, []);
    });

    it("settles a pending binding resend when its session ends, without a fallback", async () => {
      wakeDeliveryExecutorInternals.bindingRefusalRetryDelaysMs = [60_000, 60_000, 60_000, 60_000];
      refuseChatSends(Number.POSITIVE_INFINITY);
      const dispatcher = createDispatcher();
      const refused: string[] = [];
      const rejected: string[] = [];
      const ambiguous: Array<string | undefined> = [];
      dispatcher.dispatchSessionNotification({ id: "binding-session-end", route: buildRoute() } as any, {
        label: "completed", wakeMessage: ROUTED_REPLY_RULE, notifyUser: "never", completionWakeSummaryRequired: true,
        idempotencyKey: "binding-session-end-run",
        hooks: {
          onWakeRefusedBeforeAdmission: (runId) => { refused.push(runId); },
          onWakeAdmissionRejected: (runId) => { rejected.push(runId); },
          onWakeAmbiguous: (_reason, pendingReason) => { ambiguous.push(pendingReason); },
        },
      });
      await waitFor(() => refused.length === 1, "first refusal reported");
      dispatcher.clearRetryTimersForSession("binding-session-end");
      await waitFor(() => ambiguous.length === 1, "pending resend settled");
      assert.deepEqual(ambiguous, ["binding_adapter_unavailable"]);
      assert.deepEqual(rejected, ["binding-session-end-run"]);
      await new Promise((resolve) => originalSetTimeout(resolve, 30));
      assert.equal(calls.length, 1, "no resend after the session ended");
      assert.equal(calls.some((call) => call.kind === "system-event"), false);
      assert.deepEqual(heartbeats, []);
      dispatcher.dispose();
    });

    function sendPolicyError(): Error {
      return Object.assign(new Error("send blocked by session policy"), { code: "INVALID_REQUEST", gatewayCode: "INVALID_REQUEST" });
    }

    it("classifies only the structured send-policy refusal as definite", () => {
      assert.equal(isSessionSendPolicyRefusal(sendPolicyError()), true);
      assert.equal(isSessionSendPolicyRefusal(Object.assign(new Error("send blocked by session policy"), { code: "INVALID_REQUEST" })), true);
      assert.equal(isSessionSendPolicyRefusal(Object.assign(new Error("send blocked by session policy"), { code: "UNAVAILABLE", gatewayCode: "UNAVAILABLE" })), false);
      assert.equal(isSessionSendPolicyRefusal(Object.assign(new Error("send blocked by session policy"), { code: 1 })), false);
      assert.equal(isSessionSendPolicyRefusal(Object.assign(new Error("send blocked by session policy now"), { code: "INVALID_REQUEST" })), false);
      assert.equal(isSessionSendPolicyRefusal(Object.assign(new Error("Error: send blocked by session policy"), { code: "INVALID_REQUEST" })), false);
      assert.equal(isSessionSendPolicyRefusal(new Error("send blocked by session policy")), false);
    });

    it("keeps a send-policy refusal unsubmitted and typed, without a resend or fallback", async () => {
      refuseChatSends(Number.POSITIVE_INFINITY, sendPolicyError);
      const persisted = recoverableRow("policy-denied", { completionWakeSubmissionState: "not_submitted", completionWakeMessage: ROUTED_REPLY_RULE });
      const service = new SessionNotificationService(createDispatcher(),
        (_ref, patch) => { Object.assign(persisted, patch); },
        { getPersistedSession: () => persisted });
      service.recoverAdmittedCompletionWakes([persisted]);
      await waitFor(() => persisted.completionWakePendingReason === "send_policy_denied"
        && persisted.deliveryState === "wake_pending", "refusal journaled");
      await new Promise((resolve) => originalSetTimeout(resolve, 50));
      assert.equal(calls.length, 1, "no resend");
      assert.equal(persisted.completionWakeSubmissionState, "not_submitted");
      assert.equal(persisted.completionWakeSummaryRequired, true);
      assert.equal(persisted.completionWakeSucceededAt, undefined);
      assert.equal(calls.some((call) => call.kind === "system-event"), false);
      assert.deepEqual(heartbeats, []);
      assert.match(formatStats(computeSessionMetrics([persisted], []), 0, []), /send_policy_denied: 1/);

      // A repeat dispatch in the same Gateway lifetime sends nothing.
      service.recoverAdmittedCompletionWakes([persisted]);
      service.dispatch(persisted, {
        label: "completion-wake-recovery", completionWakeSummaryRequired: true,
        completionWakeOutcomeKey: persisted.completionWakeOutcomeKey, completionSummary: persisted.completionWakeSummaryFact,
        wakeMessage: "Observe the previously admitted completion follow-up.", notifyUser: "never",
      });
      await new Promise((resolve) => originalSetTimeout(resolve, 50));
      assert.equal(calls.length, 1, "no resend in the same lifetime");
      assert.equal(persisted.completionWakeSubmissionState, "not_submitted");
      service.dispose();

      // A fresh Gateway start retries once with the saved run ID.
      calls = [];
      wakeDeliveryExecutorInternals.callGatewayFromCli = fakeGatewayCall;
      const restarted = new SessionNotificationService(createDispatcher(),
        (_ref, patch) => { Object.assign(persisted, patch); },
        { getPersistedSession: () => persisted });
      restarted.recoverAdmittedCompletionWakes([persisted]);
      await waitFor(() => Boolean(persisted.completionWakeSucceededAt), "retried after restart");
      const resent = calls.filter((call) => call.kind === "chat-send");
      assert.equal(resent.length, 1);
      assert.equal((resent[0] as ChatSendCall).params.idempotencyKey, "run-policy-denied");
      assert.equal(persisted.completionWakePendingReason, undefined);
      restarted.dispose();

      calls = [];
      refuseChatSends(Number.POSITIVE_INFINITY, sendPolicyError);
      const direct = createDispatcher();
      const ambiguous: Array<[string, string | undefined]> = [];
      const rejected: string[] = [];
      direct.dispatchSessionNotification({ id: "policy-hooks", route: buildRoute() } as any, {
        label: "completed", wakeMessage: ROUTED_REPLY_RULE, notifyUser: "never", completionWakeSummaryRequired: true,
        idempotencyKey: "policy-hooks-run",
        hooks: {
          onWakeAdmissionRejected: (runId) => { rejected.push(runId); },
          onWakeAmbiguous: (reason, pendingReason) => { ambiguous.push([reason, pendingReason]); },
        },
      });
      await waitFor(() => ambiguous.length === 1, "refusal reported");
      assert.deepEqual(ambiguous, [["completion wake was rejected before admission", "send_policy_denied"]]);
      assert.deepEqual(rejected, ["policy-hooks-run"]);
      assert.equal(calls.filter((call) => call.kind === "chat-send").length, 1);
      assert.equal(calls.some((call) => call.kind === "system-event"), false);
      direct.dispose();
    });

    it("leaves a WebChat plan-approval wake on its old failure path after a send-policy refusal", async () => {
      // A WebChat route sends through the SDK, so the refusal stub runs.
      refuseChatSends(Number.POSITIVE_INFINITY, sendPolicyError);
      const dispatcher = createDispatcher();
      const ambiguous: Array<string | undefined> = [];
      const refused: string[] = [];
      dispatcher.dispatchSessionNotification({
        id: "policy-plan",
        route: buildRoute({ provider: "webchat", target: "agent:main:main", sessionKey: "agent:main:main", accountId: undefined, threadId: undefined }),
      } as any, {
        label: "plan-approval", wakeMessage: "Plan approved.", notifyUser: "never",
        hooks: {
          onWakeRefusedBeforeAdmission: (runId) => { refused.push(runId); },
          onWakeAmbiguous: (_reason, pendingReason) => { ambiguous.push(pendingReason); },
        },
      });
      await waitFor(() => ambiguous.length === 1, "ambiguity reported");
      await new Promise((resolve) => originalSetTimeout(resolve, 50));
      assert.deepEqual(calls.map((call) => call.kind), ["chat-send"], "the SDK stub ran once; no system event");
      assert.deepEqual(ambiguous, [undefined], "no typed reason");
      assert.deepEqual(refused, [], "not treated as a refused completion wake");
      assert.deepEqual(heartbeats, []);
      dispatcher.dispose();
    });

    it("keeps the send-policy text unknown on the CLI path and under another code", async () => {
      rules = [{ match: (call) => call.kind === "chat-send", outcome: "failed", error: "send blocked by session policy" }];
      const cli = createDispatcher();
      const cliAmbiguous: Array<string | undefined> = [];
      cli.dispatchSessionNotification({ id: "policy-cli", route: buildRoute() } as any, {
        label: "waiting", wakeMessage: "Waiting for your input", notifyUser: "never",
        hooks: { onWakeAmbiguous: (_reason, pendingReason) => { cliAmbiguous.push(pendingReason); } },
      });
      await waitFor(() => cliAmbiguous.length === 1, "CLI failure kept unknown");
      assert.deepEqual(cliAmbiguous, [undefined]);
      cli.dispose();

      calls = [];
      refuseChatSends(1, () => Object.assign(new Error("send blocked by session policy"), { code: "UNAVAILABLE", gatewayCode: "UNAVAILABLE" }));
      const other = createDispatcher();
      const ambiguous: Array<string | undefined> = [];
      other.dispatchSessionNotification({ id: "policy-other-code", route: buildRoute() } as any, {
        label: "completed", wakeMessage: ROUTED_REPLY_RULE, notifyUser: "never", completionWakeSummaryRequired: true,
        hooks: { onWakeAmbiguous: (_reason, pendingReason) => { ambiguous.push(pendingReason); } },
      });
      await waitFor(() => ambiguous.length === 1, "other code kept unknown");
      assert.deepEqual(ambiguous, [undefined]);
      other.dispose();
    });

    it("resends the same identity after a restart between the refusal and the resend", async () => {
      wakeDeliveryExecutorInternals.bindingRefusalRetryDelaysMs = [60_000, 60_000, 60_000, 60_000];
      refuseChatSends(1);
      const persisted = recoverableRow("binding-restart", { completionWakeSubmissionState: "not_submitted", completionWakeMessage: ROUTED_REPLY_RULE });
      const first = new SessionNotificationService(createDispatcher(),
        (_ref, patch) => { Object.assign(persisted, patch); },
        { getPersistedSession: () => persisted });
      first.recoverAdmittedCompletionWakes([persisted]);
      await waitFor(() => calls.length === 1 && persisted.completionWakePendingReason === "binding_adapter_unavailable", "refused before restart");
      first.dispose();
      // The Gateway restarts: a new process recovers the saved unsubmitted identity.
      wakeDeliveryExecutorInternals.bindingRefusalRetryDelaysMs = [1, 1, 1, 1];
      const second = new SessionNotificationService(createDispatcher(),
        (_ref, patch) => { Object.assign(persisted, patch); },
        { getPersistedSession: () => persisted });
      second.recoverAdmittedCompletionWakes([persisted]);
      await waitFor(() => Boolean(persisted.completionWakeSucceededAt), "recovered after restart");
      const sends = calls.filter((call) => call.kind === "chat-send");
      assert.equal(sends.length, 2);
      assert.ok(sends.every((call) => call.params.idempotencyKey === "run-binding-restart"));
      assert.equal(persisted.completionWakePendingReason, undefined);
      assert.deepEqual(heartbeats, []);
      second.dispose();
    });

    it("does not retry other chat.send failures as binding refusals", async () => {
      refuseChatSends(1, () => Object.assign(new Error("connection closed after admission"), { code: "UNAVAILABLE" }));
      const dispatcher = createDispatcher();
      const ambiguous: Array<string | undefined> = [];
      dispatcher.dispatchSessionNotification({ id: "other-failure", route: buildRoute() } as any, {
        label: "completed", wakeMessage: ROUTED_REPLY_RULE, notifyUser: "never", completionWakeSummaryRequired: true,
        hooks: { onWakeAmbiguous: (_reason, pendingReason) => { ambiguous.push(pendingReason); } },
      });
      await waitFor(() => ambiguous.length === 1, "unknown outcome kept");
      await new Promise((resolve) => originalSetTimeout(resolve, 30));
      assert.deepEqual(ambiguous, [undefined]);
      assert.equal(calls.filter((call) => call.kind === "chat-send").length, 1);
      dispatcher.dispose();
    });
  });
});

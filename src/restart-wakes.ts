import { createLogger } from "./logger";
import type { NotificationRoute } from "./wake-route-resolver";

const log = createLogger("wake-dispatcher");

type Run = { sessionKey?: string; sessionId?: string; runId?: string };
type Prompt = Run & { inputProvenance?: { kind: string; sourceTool?: string; runId?: string } };
type Tool = { toolName: string; runId?: string; params: Record<string, unknown>; error?: string };
type Restart = Required<Run> & {
  original: string;
  expires: number;
  send?: NotificationRoute;
  ambiguous?: boolean;
};

/**
 * The Gateway can resume before gateway_start. Keep only host identity and
 * route fields for a bounded recovery window. Neither hook proves delivery.
 */
export class RestartWakes {
  private readonly runs = new Map<string, Restart>();

  prompt({ inputProvenance: source, runId, sessionId, sessionKey }: Prompt): void {
    if (source?.kind !== "internal_system" || source.sourceTool !== "restart" ||
      !source.runId || !runId || runId === source.runId || !sessionId || !sessionKey) return;
    const prior = this.runs.get(runId);
    if (prior) {
      if (prior.original !== source.runId || prior.sessionId !== sessionId || prior.sessionKey !== sessionKey) {
        prior.ambiguous = true;
      }
      return;
    }
    if (this.runs.size >= 64) this.runs.delete(this.runs.keys().next().value!);
    log.debug("[WakeDispatcher] before_prompt_build linked an internal restart.");
    this.runs.set(runId, { original: source.runId, runId, sessionId, sessionKey, expires: Date.now() + 180_000 });
  }

  tool(event: Tool, ctx: Run): void {
    const restart = this.runs.get(ctx.runId ?? "");
    if (!restart || event.toolName !== "message" || event.runId !== restart.runId ||
      ctx.sessionId !== restart.sessionId || ctx.sessionKey !== restart.sessionKey) return;
    const { action, final, channel, target, accountId, threadId, dryRun } = event.params;
    // A run-level receipt cannot distinguish multiple candidate sends.
    if (restart.send || event.error !== undefined || dryRun || event.params.to !== undefined || action !== "send" || final !== true ||
      channel !== "telegram" || typeof target !== "string" || !target ||
      typeof accountId !== "string" || !accountId || (typeof threadId !== "string" && typeof threadId !== "number")) {
      restart.ambiguous = true;
      return;
    }
    log.debug("[WakeDispatcher] after_tool_call observed a final Telegram send on the linked run.");
    restart.send = { channel, target, accountId, threadId: String(threadId) };
  }

  candidate(original: string, route?: NotificationRoute): Restart | undefined {
    if (!route?.sessionKey || route.channel !== "telegram" || !route.threadId) return;
    let match: Restart | undefined;
    for (const restart of this.runs.values()) {
      if (restart.original !== original || restart.sessionKey !== route.sessionKey || restart.expires <= Date.now()) continue;
      const send = restart.send;
      if (match || restart.ambiguous || send?.channel !== route.channel || send.target !== route.target ||
        send.accountId !== route.accountId || send.threadId !== route.threadId) return;
      match = restart;
    }
    return match;
  }
}

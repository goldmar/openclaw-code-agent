import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, type Stats } from "node:fs";
import { join } from "node:path";
import { saveJsonFile } from "openclaw/plugin-sdk/json-store";
import { pluginConfig } from "./config";
import { createLogger } from "./logger";
import { hasUnattendedScheduledOrigin, type SessionRouteSource } from "./session-route";
import { executionCycle, type TaskOutcomeSession } from "./session-task-outcome";
import { resolveCodeAgentStateDir } from "./state-paths";
import { assertTestSafeStatePath } from "./test-state-guard";

const log = createLogger("scheduled-results");
const SCHEMA = "openclaw-code-agent.scheduled-result.v1";
const UTC_MILLISECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

type Origin = Pick<SessionRouteSource, "originSessionKey"> & { launchProvenance?: string };
type Kind = "completed" | "resumed";
type ScheduledSession = Origin & Pick<TaskOutcomeSession, "startedAt" | "createdAt"> & { id: string };
type Receipt = {
  schema: typeof SCHEMA;
  eventId: string;
  kind: Kind;
  occurredAt: string;
};

export function usesQuietScheduledNotifications(session: Origin | null | undefined): boolean {
  return pluginConfig.scheduledNotifications === "quiet"
    && Boolean(session && hasUnattendedScheduledOrigin(session));
}

function isOwnedWithMode(stat: Stats, mode: number): boolean {
  return (stat.mode & 0o777) === mode && (process.getuid === undefined || stat.uid === process.getuid());
}

function hasPrivateReceipt(path: string, eventId: string, kind: Kind): boolean {
  const stat = lstatSync(path);
  if (!stat.isFile() || !isOwnedWithMode(stat, 0o600) || stat.size > 256) return false;
  const receipt = JSON.parse(readFileSync(path, "utf8")) as Receipt;
  return Object.keys(receipt).length === 4
    && receipt.schema === SCHEMA && receipt.eventId === eventId && receipt.kind === kind
    && typeof receipt.occurredAt === "string" && UTC_MILLISECONDS.test(receipt.occurredAt)
    && new Date(receipt.occurredAt).toISOString() === receipt.occurredAt;
}

function writeNewReceipt(dir: string, target: string, receipt: Receipt): void {
  const staged = join(dir, `.${randomUUID()}.pending`);
  try {
    saveJsonFile(staged, receipt);
    try {
      // Publish the fsynced private file without replacing another writer's receipt.
      linkSync(staged, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  } finally {
    try { unlinkSync(staged); } catch { /* Best-effort cleanup of unpublished staging names. */ }
  }
}

function publishReceipt(dir: string, receipt: Receipt): boolean {
  const target = join(dir, `${receipt.eventId}.json`);
  let valid: boolean;
  try {
    valid = hasPrivateReceipt(target, receipt.eventId, receipt.kind);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    writeNewReceipt(dir, target, receipt);
    valid = hasPrivateReceipt(target, receipt.eventId, receipt.kind);
  }
  if (!valid) return false;
  const directory = openSync(dir, "r");
  try { fsyncSync(directory); }
  finally { closeSync(directory); }
  return true;
}

/** True only when a private receipt exists for this execution event. */
export function saveQuietScheduledResult(session: ScheduledSession, kind: Kind): boolean {
  if (!usesQuietScheduledNotifications(session)) return false;
  const cycle = executionCycle(session);
  if (!session.id || !Number.isSafeInteger(cycle) || cycle <= 0) return false;

  const dir = join(resolveCodeAgentStateDir(), "scheduled-results");
  assertTestSafeStatePath(dir, "write scheduled result receipts");
  const eventId = createHash("sha256").update(JSON.stringify([SCHEMA, session.id, cycle, kind])).digest("hex");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (stat.isDirectory() && isOwnedWithMode(stat, 0o700)
      && publishReceipt(dir, { schema: SCHEMA, eventId, kind, occurredAt: new Date().toISOString() })) {
      return true;
    }
  } catch {
    // Keep normal chat delivery when a private receipt cannot be established.
  }
  log.warn(`[ScheduledResults] Could not save a private ${kind} receipt. Using chat delivery.`);
  return false;
}

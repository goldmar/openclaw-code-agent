import "./test-env";
import assert from "node:assert/strict";
import { chmodSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, it } from "node:test";
import { pluginConfig, setPluginConfig } from "../src/config";
import { saveQuietScheduledResult } from "../src/scheduled-results";
import { resolveCodeAgentStateDir } from "../src/state-paths";

const dir = join(resolveCodeAgentStateDir(), "scheduled-results");
const session = {
  id: "unit-test-session", originSessionKey: "agent:main:cron:scheduled-job",
  startedAt: 100, output: "private transcript marker",
};

afterEach(() => {
  setPluginConfig({});
  rmSync(dir, { recursive: true, force: true });
});

it("keeps the default chat route and excludes approved and foreground work from quiet receipts", () => {
  assert.equal(pluginConfig.scheduledNotifications, "chat");
  assert.equal(saveQuietScheduledResult(session, "completed"), false);
  setPluginConfig({ scheduledNotifications: "quiet" });
  assert.equal(saveQuietScheduledResult({ ...session, launchProvenance: "human-approved-plan-offer" }, "completed"), false);
  assert.equal(saveQuietScheduledResult({ ...session, originSessionKey: "agent:main:main" }, "resumed"), false);
});

it("publishes only private, immutable receipts and separates its event types and execution cycles", () => {
  setPluginConfig({ scheduledNotifications: "quiet" });
  assert.equal(saveQuietScheduledResult(session, "completed"), true);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  const files = readdirSync(dir);
  assert.equal(files.length, 1);
  const [file] = files;
  assert.match(file, /^[0-9a-f]{64}\.json$/);
  const path = join(dir, file);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const bytes = readFileSync(path, "utf8");
  const receipt = JSON.parse(bytes);
  assert.deepEqual(receipt, {
    schema: "openclaw-code-agent.scheduled-result.v1",
    eventId: file.slice(0, -5),
    kind: "completed",
    occurredAt: new Date(receipt.occurredAt).toISOString(),
  });
  assert.equal(saveQuietScheduledResult({ ...session, startedAt: undefined, createdAt: 100 }, "completed"), true);
  assert.deepEqual(readdirSync(dir), files);
  assert.equal(readFileSync(path, "utf8"), bytes);
  assert.equal(saveQuietScheduledResult(session, "resumed"), true);
  assert.equal(saveQuietScheduledResult({ ...session, startedAt: 101 }, "completed"), true);
  assert.equal(readdirSync(dir).length, 3);
});

it("falls back to chat when the receipt directory is not private", () => {
  setPluginConfig({ scheduledNotifications: "quiet" });
  assert.equal(saveQuietScheduledResult({ ...session, startedAt: 200 }, "completed"), true);
  chmodSync(dir, 0o755);
  try {
    assert.equal(saveQuietScheduledResult({ ...session, startedAt: 201 }, "completed"), false);
  } finally {
    chmodSync(dir, 0o700);
  }
});

it("refuses a stale receipt whose fields do not match the receipt contract", () => {
  setPluginConfig({ scheduledNotifications: "quiet" });
  const anotherCycle = { ...session, startedAt: 300 };
  assert.equal(saveQuietScheduledResult(anotherCycle, "completed"), true);
  const [file] = readdirSync(dir);
  const path = join(dir, file);
  const original = JSON.parse(readFileSync(path, "utf8"));
  const invalid = { ...original, extraField: true };
  writeFileSync(path, JSON.stringify(invalid));
  assert.equal(saveQuietScheduledResult(anotherCycle, "completed"), false);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), invalid);
  writeFileSync(path, JSON.stringify({ ...original, occurredAt: "2026-12-09T12:00:00Z" }));
  assert.equal(saveQuietScheduledResult(anotherCycle, "completed"), false);
});

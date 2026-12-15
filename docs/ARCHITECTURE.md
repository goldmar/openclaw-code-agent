# Architecture

Internal design notes for `openclaw-code-agent`. This document is about how the plugin works, not how to operate it. For setup and tool usage, see [REFERENCE.md](REFERENCE.md).

## System Context

```text
User (Telegram / Discord / other OpenClaw channel)
  -> OpenClaw Gateway
  -> orchestrator agent
  -> plugin tools / commands
  -> SessionManager
  -> Agent harness (Claude Code, Codex, or OpenCode)
  -> coding session

SessionManager
  -> SessionNotificationService
  -> SessionInteractionService
  -> SessionWorktreeController
  -> WakeDispatcher
  -> openclaw/plugin-sdk/channel-outbound sendDurableMessageBatch (direct notifications)
  -> openclaw gateway call chat.send (orchestrator wakes)
  -> api.runtime.system.enqueueSystemEvent (+ requestHeartbeat for wake fallbacks only)

Interactive callbacks (Telegram / Discord)
  -> createCallbackHandler (src/callback-handler.ts)
  -> agent_merge / agent_pr / agent_respond

Plain-text approval fallback
  -> agent_respond
  -> plan approval / changes requested / reject handling
```

## Adjacent OpenClaw Surfaces

This plugin sits beside, not inside, two OpenClaw core subsystems that are easy to conflate with it:

- **ACPX**: OpenClaw's bundled ACP runtime backend. It exists to back ACP sessions and ACP control-plane behavior.
- **OpenClaw bundled `codex` plugin**: OpenClaw's official Codex plugin, which runs eligible embedded OpenAI agent turns (`openai/*` routes) through Codex App Server.

`openclaw-code-agent` is neither of those:

- it is not an ACP runtime backend
- it is not OpenClaw's provider registry
- it does not register a core provider into OpenClaw

The overlap is substrate, not responsibility. Both the core bundled `codex` plugin and this plugin can talk to Codex App Server, but they do so for different products:

- ACPX owns ACP runtime/session interoperability
- the bundled core `codex` plugin owns embedded provider/harness execution for OpenClaw core
- `openclaw-code-agent` owns chat UX, approval state, wake routing, session persistence, and worktree/merge/PR policy

## Core Components

### Plugin Entry

`index.ts` registers:

- 14 default tools plus one opt-in plan-offer tool
- 9 chat commands
- the shared interactive callback handlers for Telegram and Discord
- the background session service

The service starts on Gateway startup or lazily on the first tool, command, or callback. Startup loads config, instantiates `SessionManager`, restores persisted state, starts the `GoalController` and (with `autoUpdate` on) the update service, and bootstraps the maintenance schedules (worktree retention cleanup, reminders, output-file cleanup). There is no startup sweep of unmanaged worktree directories.

### Runtime Model: One Runtime Per Gateway Process

OpenClaw can load OCA more than once in one Gateway process: the active registry (which dispatches Telegram and Discord callbacks and starts the service), prepared agent-runtime registries (which may serve the orchestrator's tools), inspection registries, and hot-reload generations. Each load of a non-bundled plugin is its own captured module graph, so every module-level variable exists once per registry. Before 5.0.0 each registry built its own `SessionManager` over the same session index: a button minted by the tool registry was "stale" in the callback registry, and both registries rewrote the index from their own memory.

`src/process-runtime.ts` keeps one runtime per process in a `globalThis` slot keyed by `Symbol.for("openclaw-code-agent.process-runtime.v1")`, which every module graph shares:

- Every `register()` call is an owner. Tools, commands, interactive handlers, and the service attach to the shared runtime on first use, and the last owner to stop (service stop, `api.lifecycle.onDispose`, or the lifecycle abort signal) shuts it down.
- The runtime holds the `SessionManager` (with its timers and maintenance), the `GoalController`, and the auto-updater.
- The runtime runs with the host handles (`api.runtime`, the service config, the plugin config, and the logger derived from `api.runtime`) of the newest live owner. When that owner retires, the runtime switches to the next newest owner before the retire returns, and clears the handles when the last owner stops.
- The slot records a build identity (package version plus a digest of the entry module). When a build registered after the running build's owners starts, it takes over: the old runtime persists and stops first (the same as a service stop), then the new build loads the store. A registration that only inspects the plugin and never starts changes nothing. A registration made before the owners of another build that has already run refuses to start, even when no runtime is running now, instead of creating a second writer; a later re-registration of that build (host recovery) may run.
- A newer registration of the same build rebuilds the runtime only when the effective settings the runtime is built from differ (`maxSessions`, `maxPersistedSessions`, `autoUpdate`, with defaults applied). All other settings follow the newest owner live.
- The graph that created the runtime keeps its singletons pointing at it until it stops, because the runtime's own automatic merge and PR paths call that graph's tool code.
- Per-repository git locks, callback de-duplication locks, and Codex rate-limit snapshots are also process-wide (`processShared`).

### `SessionManager`

`src/session-manager.ts` is the control plane:

- enforces `maxSessions`
- spawns and tracks sessions
- resolves resume and fork requests
- persists runtime metadata and output
- handles waiting, completion, failure, and worktree follow-through
- composes the notification, interaction, and worktree controller services

Key behavior:

- runtime sessions are garbage-collected after `sessionGcAgeMinutes`
- persisted session records remain resumable after runtime GC
- fresh launches are resume-first: linked resumable sessions must be resumed or forked unless `force_new_session=true`
- explicit per-launch `worktreeStrategy` overrides the plugin default
- sessions with pending worktree decisions are kept visible and protected from cleanup
- persisted control-state patches are mirrored back onto active runtime sessions to keep lifecycle/worktree state coherent
- backend refs are the authoritative backend identity; legacy harness session ids remain compatibility/display metadata only

### `Session`

`src/session.ts` wraps a single coding session:

- owns the harness instance
- buffers output
- manages the idle timer
- validates state transitions
- emits `statusChange`, `lifecycleChange`, `output`, `toolUse`, `turnEnd`, and `pendingInputAnswered`

`Session` now uses an explicit control-state reducer for lifecycle, approval, runtime, and worktree transitions. Suspended sessions are explicitly resumable; terminal sessions stay terminal.

Plan-gated sessions also persist deterministic approval/execution context:

- the originally requested permission mode
- the current effective permission mode
- an explicit approval/execution state such as `awaiting_approval`, `approved_then_implemented`, `implemented_without_required_approval`, or `not_plan_gated`

OpenClaw 2026.9.7 removed the Task Flow runtime. OCA owns its session lifecycle and completion delivery directly; old `taskFlowMirror` records are retained as inert history, never reconciled. No duplicate host ledger or native completion custody is created.

### Harness Abstraction

`src/harness/types.ts` defines the `AgentHarness` interface. The built-in harnesses are:

- `claude-code`: native Claude Code harness. `canUseTool` intercepts `AskUserQuestion` (structured pending input) and holds `ExitPlanMode` open as a native plan-approval request that approve/revise decisions answer directly
- `codex`: native Codex App Server harness (typed against vendored `codex app-server generate-ts` output in `src/harness/codex-app-server-protocol/`) with structured pending input and approvals, structured plan artifacts, backend refs, steering, rewind/fork, and compact/review thread actions
- `opencode`: modular OpenCode 2.x adapter under `src/harness/opencode/`, with a private stdio server, typed `/api` transport, per-generation event hub, durable replay, inbox-correlated turns, permission/form coordination, native plan/build agents and OCA-managed worktrees.

Important mapping detail:

- Claude Code maps plugin `permissionMode` directly to the SDK modes. Plan approval leaves plan mode through the `ExitPlanMode` permission result (`setMode`), not through a prompt.
- Codex runs through the Codex App Server transport. Plugin `plan` mode maps to Codex's `plan` collaboration mode and remains a plugin-owned approval workflow even when the backend exposes structured plan artifacts; the session system prompt travels as thread `developerInstructions`. Codex's sandbox/approval settings come from `harnesses.codex.permissionProfile` / `approvalPolicy` / `approvalsReviewer`, or from the host `tools.exec.mode` when those are unset. Codex's plan collaboration mode only instructs the model, so plan turns override the posture with `:read-only` + `approvalPolicy: "never"` and the harness declines approval requests during them; every other turn re-sends the configured posture (turn settings are sticky). Codex worktree launches use the plugin-managed worktree as the thread cwd (the App Server has no worktree API).
- Codex follow-ups during a running turn are steered into it (an interrupt before the turn id is latched); `agent_launch(rewind_turns=N)` forks before or reverts the latest turns (Claude Code resumes at an earlier transcript entry; OpenCode forks or reverts in place at a message); `compact` and `review` thread actions (`agent_session_action`) travel through the same ordered prompt stream as user messages so they never overlap a turn.
- OCA keeps its own verifier-driven goal loop for every harness instead of Codex's native `thread/goal/*`, which is Codex-only and model-judged.
- OpenCode uses a private OCA database and random per-spawn Basic auth. Turn completion follows inbox delivery plus execution terminals. On reconnect, durable events replay before pending permissions/forms are refreshed; on server exit, active turns fail and the next launch acquires a fresh generation. Historical 1.x backend references remain read-only.
- Every harness shows one question or approval at a time and queues concurrent ones in arrival order; every harness reports structured run outcomes (`outcomeAuthoritative`, `errorCode`).
- `agent_respond` is the normal continuation path across built-in backends (it resumes stopped sessions that still have a backend conversation); fork and rewind flows go through `agent_launch(..., resume_session_id=..., fork_session=true)` / `rewind_turns`.

Boundary note:

- this plugin's internal `codex` harness is local to this plugin
- it is separate from OpenClaw core's bundled `codex` provider/harness plugin
- this plugin's `opencode` harness is local to this plugin
- it is also separate from ACPX, which is an ACP backend rather than this plugin's execution runtime

### `WakeDispatcher`

`src/wake-dispatcher.ts` owns outbound lifecycle delivery:

- direct user-notification path: the host durable outbound queue (`sendDurableMessageBatch` from `openclaw/plugin-sdk/channel-outbound`)
- wake path: `openclaw gateway call chat.send`
- next-turn path (`wakeDelivery: "next-turn"`): in-process `enqueueSystemEvent` without a heartbeat, for context the orchestrator needs only when the user answers in chat (a question or plan prompt that reached the user, a worktree prompt with buttons, a Revise press). OpenClaw prepends it to the next turn of the origin session; nothing runs now. A failed user notification still wakes immediately
- fallback path: in-process `api.runtime.system.enqueueSystemEvent`; wake fallbacks, and notice fallbacks with no OCA wake in the same dispatch, add an immediate `requestHeartbeat`; a notice fallback followed by a wake rides that wake's turn (see REFERENCE "OpenClaw Host Integration" for why: every host heartbeat runs the agent's full heartbeat routine)
- bounded retries for `chat.send` and system events; direct sends are single-attempt because the host queue owns retry of an admitted send
- per-session retry timers
- structured delivery logs
- no per-instance process signal hooks

`SessionNotificationService` decides the delivery-state transitions. `WakeDispatcher` decides how to deliver each transport request.

Security boundary note:

- direct notifications use the gateway-owned durable outbound queue in-process instead of shelling back into `openclaw message send`, avoiding service re-entry while preserving account and topic/thread routing
- Telegram and Discord interactive direct notifications send the same channel-agnostic `presentation`; core renders the native buttons, and only callback/routing details remain provider-specific

### Notification Idempotency

Notification delivery is at-least-once at the transport layer. Producers must make user-visible one-shot outcomes idempotent before they reach `WakeDispatcher`.

`SessionNotificationService` owns that boundary:

- producers attach a semantic `idempotencyKey` for one-shot user-visible outcomes such as plan prompts, goal success, terminal completion, worktree decisions, PR outcomes, and structured questions
- the service scopes the semantic key to the resolved notification route, hashes it, and stores a bounded `notificationDedupe` ledger on the persisted session
- duplicate claims in the same route are suppressed before direct notification or wake delivery starts
- successful notification or wake delivery marks the key `delivered`
- notify-only failures and wake failures release the in-flight key so retries can try again
- completion-summary wakes still use `CompletionSummaryCoordinator`; the generic dedupe ledger prevents the visible status line itself from being emitted twice

The invariant is: if two code paths represent the same user-visible outcome in the same chat/topic, they must share the same semantic `idempotencyKey`. If the outcome is intentionally repeatable, include the natural version in the key, such as plan version, turn number, question request id, PR number plus update identity, or snooze timestamp.

### Callback Handler

`createCallbackHandler(channel)` in `src/callback-handler.ts` handles interactive callbacks under the `code-agent` namespace for both Telegram and Discord.

It dispatches:

- plan decisions (approve / request changes / reject)
- pending-input answers (questions and Codex approval requests)
- plan offers (start / dismiss)
- repo-policy choices
- worktree actions (merge, create / update / view PR, decide later, dismiss)
- session resume / restart and view output
- plugin-update buttons (install, restart, dismiss, remind later)

Plain-text Approve / Revise / Reject while a plan is awaiting review is not a callback: it arrives as an ordinary reply and is parsed by `agent_respond` (`src/actions/respond.ts`).

This keeps plan approval and worktree decisions inside the plugin instead of leaking semantic callback payloads into chat. Buttons carry opaque action tokens, not `verb:session` strings. When a newer review state supersedes an older one, the plugin invalidates older plan-decision tokens and clears the prompt controls on transports that support edits. If an already-visible old control still sends a callback, the handler may report it as stale. When the transport cannot deliver or render buttons, the same review version can still be decided by plain text in the session thread.

### Supporting Modules

- `src/session-interactions.ts`: state-driven button construction and opaque action-token persistence
- `src/session-notifications.ts`: delivery-state-aware notification wrapper over `WakeDispatcher`
- `src/session-worktree-controller.ts`: worktree completion/retention rules
- `src/session-store.ts`: persisted metadata and output index
- `src/session-metrics.ts`: aggregate metrics computed from persisted and active sessions
- `src/worktree.ts`: worktree creation, merge, PR, cleanup, diff summaries
- `src/worktree-lifecycle-resolver.ts`: authoritative lifecycle resolution from persisted state plus live repository evidence
- `src/actions/respond.ts`: shared respond logic for tool and command callers
- `src/application/*`: shared presentation and session-control helpers
- `src/config.ts`: config defaults, per-harness model/effort resolution, and routing utilities

## Lifecycle Flows

### Launch

```text
agent_launch / /agent
  -> resolve model, harness, origin channel, origin thread
  -> resolve resume/fork metadata if present
  -> decide effective worktree strategy
  -> create a plugin-managed worktree when the effective strategy is not `off` (fails outside a git repository)
  -> SessionManager.launchSession()
  -> Session starts streaming output
```

### Goal verification authority

`goalVerificationPolicies` belongs to operator configuration. Async `runGit` identity reads resolve each actual workdir to its canonical Git common directory and filesystem identity, so linked worktrees share their repository baseline. Task checks append after that baseline, preserving ordered duplicates. A versioned task binding records the original repository identity, policy provenance and required/additional suite. Missing/legacy active bindings deny continuation with migration guidance; terminal store rows retain their original JSON evidence.

Configuration updates append immutable policy snapshots. Each live goal consumes every intervening snapshot against its bound identity, including temporarily added mappings or aliases. Changes affecting another repository's checks leave its effective policy unchanged. Restore evaluates the current policy against the saved binding, capturing the runtime epoch before its first asynchronous lookup. No policy or Git failure becomes an empty baseline or an inferred default.

Each identity Git call has a one-second timeout and runs asynchronously with Git redirection variables removed. Authority checks refresh the actual task/session identity and operator repository identities; they do not trust a cached remote URL or caller binding. With no concurrent config changes, validation has two sequential actual-identity reads and one parallel phase for configured repository paths. Each additional journal snapshot adds one operator lookup phase. The event loop remains available during Git and filesystem I/O. Controller/session callers check an authorization ticket synchronously after each await, immediately before their own effects; changed epochs require reevaluation. Plan, input and confirmation actions also retain their original request/version identity across those waits.

### Waiting For Input

`turnEnd` plus explicit question / approval / worktree state drives the wake path.

- Real question: emit `❓ [name] The agent asks` with the question under it
- Plan approval pending: emit `📋 [name] Plan vN ready for approval`
- A turn that ends without a question or a plan decision ends execution. The compatible runtime `completed` state does not prove task success. An ordinary session reports `Execution ended — task completion unverified` and requests review of outcome evidence

Plan approval behavior depends on `planApproval`:

- `ask`: notify the user directly and wait
- `delegate`: wake the orchestrator with the full plan and decision criteria; it must review the full plan before approving or escalating back to the user
- `approve`: wake the orchestrator, which reads the full plan, sends destructive, credential-touching, CI/release/production, or out-of-scope plans to the user (`agent_escalate(kind="plan")`), and otherwise approves with a rationale

For `ask`, Telegram and Discord plan buttons share OpenClaw's direct-message presentation contract. Plain text `Approve`, `Revise`, and `Reject` is accepted only while the session is awaiting a plan decision; `Approve`, `Revise`, `Reject`, or kill closes that review version, invalidates its plan-decision tokens, and clears old controls where the transport allows it. Stale callbacks can still be acknowledged as stale if a client surfaces an old prompt.

### Worktree Completion

When current structured evidence establishes task completion and passed verification for a session with worktree metadata:

- `ask`: keep the branch local, notify the user, and attach state-aware `Merge` / `Open PR` / `Later` / `Discard` buttons
- `delegate`: keep the branch local and wake the orchestrator with diff context
- `auto-merge`: attempt merge automatically and spawn a conflict resolver on failure
- `auto-pr`: attempt PR creation/update automatically; fall back to explicit pending decision state on failure
- `manual`: keep the branch and the worktree (lifecycle `provisioned`) for explicit follow-up

Worktree decisions are integration choices, not task-completion evidence. Unknown, incomplete, blocked, or stale reports retain the worktree without automatic landing, integration/discard prompts, or stale-decision reminders. The same readiness gate applies to delegated escalation, buttons, reminder restoration, and delayed dispatch. Explicitly requested manual integrations remain policy-gated milestones.

The worktree model is lifecycle-first:

- authoritative state comes from plugin actions such as `pending_decision`, `pr_open`, `merged`, `dismissed`, and `no_change`
- derived repository evidence can upgrade a sandbox to `released` when the base branch already contains the content even though git ancestry does not show a normal merge
- retained reasons explain why a sandbox was preserved instead of cleaned

This avoids treating “ahead of main” as the only truth source for cleanup.

### Resume, Redirect, And Recovery

- `agent_respond(..., interrupt=true)` aborts the current turn in place and sends a redirect notification
- `agent_respond` continues active sessions and resumes stopped, completed, or suspended sessions that still have a backend conversation
- sessions found in `running` state during startup recovery are normalized into resumable persisted entries instead of being implicitly restarted
- persisted Codex and OpenCode resume state is restored through the backend thread ref; Codex resumes with `excludeTurns: true`, and `rewind_turns` forks before or reverts the latest turns
- completed Claude Code sessions resume after their transcript is validated with the SDK's `getSessionInfo()`

## Persistence Model

Persisted session storage exists to make sessions recoverable and observable after runtime GC or restart.

Path precedence:

1. `OPENCLAW_CODE_AGENT_SESSIONS_PATH`
2. `<stateDir>/code-agent-sessions.json`, where `<stateDir>` comes from the host's public `resolveStateDir` (`OPENCLAW_STATE_DIR`, else `$OPENCLAW_HOME/.openclaw`, else `~/.openclaw`)

The index is written with the host `json-store` helper (private file, fsync'd temp write, atomic rename). Full session output transcripts live in `<stateDir>/plugin-state/openclaw-code-agent/output/`.

Stored data includes:

- internal ID and name
- harness, model, and backend ref
- requested and effective permission modes plus deterministic approval/execution state
- workdir and worktree metadata
- persisted worktree lifecycle state, resolution source, and cleanup notes
- origin routing metadata
- backend conversation ID for diagnostics and recovery
- output stubs and persisted stream references

Writers merge instead of overwriting. Each save takes an exclusive `<index>.lock` file without waiting. If another live writer holds it, the save stays in memory and is retried every 25 ms without blocking the Gateway thread; a live writer's lock is broken only at shutdown. Messages with buttons wait until their tokens are on disk, and a callback waits until its token's consumption is on disk before acting. A lock whose holder died or that is older than 10 s is broken, atomically: the breaker renames the lock to a private name and deletes it only if it is still the stale lock it inspected (otherwise it puts the fresh lock back), and a holder releases the lock only while it still carries that holder's random token. Under the lock, the save stats the index first; if another writer changed it since this store last read or wrote it, the store reloads the file and runs a three-way merge per row (sessions by id, action tokens by id, repo policies by key) against the rows it last saw, comparing every row in one canonical form (normalized as loading normalizes it, then serialized with sorted keys) whether it comes from the base, memory, or disk: its own changes win, the other writer's changes and deletions are adopted, and a token consumption recorded by either side is final. When both sides consumed the same token, the consumption already on disk (the first persisted) wins, and the callback whose consumption lost reports the button as used instead of acting, so one button acts at most once across writers. The write itself stays atomic, and the file carries a `revision` counter for diagnostics. Token and session lookups re-read the index the same way when it changed (a `stat` otherwise), so a button minted by another writer is found, a token that writer consumed is seen as consumed, and a session it resumed is not served from a stale cache. A file this build cannot merge (corrupt, or an unknown older schema) is backed up to `.legacy-<timestamp>.json` before it is replaced, once per distinct content. An index with a newer schema version belongs to a newer build (an upgrade overlap or a downgrade): this build then loads nothing from it and never archives, backs up, or writes it, keeping its own session changes in memory only. Output-file cleanup honors every writer: unreferenced files are removed only from OCA's own output directory, only when older than an hour, and never while any row (including rows carried for another writer) refers to them; the legacy OS temp directory is only aged out. Running rows carry `runtimeOwner` (`<pid>/<runtime instance>`). A running row owned by another live process is kept on disk verbatim but never loaded, recovered, or overwritten, even over a local edit, so a runtime cannot resume, answer, or approve a session it does not own; callbacks for such a session are refused. Rows from a process that is gone are recovered as before.

`backendRef` is required for all new-schema sessions. Pre-App-Server Codex SDK rows (Codex sessions without a `codex-app-server` backend ref) are dropped on load; there is no legacy migration path.

## Notification Pipeline

The notification pipeline is intentionally centralized:

1. `SessionManager` builds one notification request per event.
2. `WakeDispatcher` decides whether it is notify-only, wake-only, or both.
3. External direct notifications use the host durable outbound queue; Telegram and Discord interactive notifications attach buttons as a `presentation`. Plain WebChat notices use authenticated CLI `chat.inject`, which appends an assistant note and broadcasts it without an agent turn. Its successful response must contain the appended message identity. WebChat rejects button presentations before appending text, so plan approvals use the existing explicit reply fallback. Before the first non-idempotent append, OCA independently verifies its semantic notice quarantine on disk. Unknown attempts survive process loss, the normal notice TTL, and ordinary dedupe eviction; they suppress another delivery or failure wake. Only a proven non-submission releases a fresh quarantine, and an earlier appended page keeps the sequence quarantined.
4. Wakes use `chat.send` because it targets the originating runtime session precisely.
5. An in-process system event targeting the session's origin session key is the recovery path when a wake fails or the session has no deliverable route; if the session has no origin session key, the fallback is skipped with a warning and the delivery is reported as failed. A text-only notification whose durable send definitively failed is also handed to the agent session as a system event; notifications with buttons or that require direct delivery are reported as failed instead, and a send with an unknown outcome (timeout) is never followed by a system event. The host has no lighter wake: a heartbeat for a generic system event runs the agent's configured heartbeat prompt and routine. So a notice fallback requests a heartbeat only when no OCA wake follows in the same dispatch; otherwise it is only enqueued and reaches the orchestrator in that wake's `chat.send` turn. Wake fallbacks always request a heartbeat.

The design goal is deterministic wakes with the fewest possible duplicate pings.

Route canonicalization recovers an external session-key route only for the accountless `webchat|cli` continuation envelope. It preserves genuine WebChat origins, including a UI turn targeting an external-channel session key, so the UI's internal delivery boundary is respected.

WebChat wakes pin their internal provider and target explicitly with `deliver=false`. They request an ordinary visible final answer and require a matching visible terminal reply. This preserves the host's internal final-event path even when the UI opens an external-shaped session key; no external account or thread is carried into that wake.

Routed wakes pass the resolved provider, target, account, and thread as explicit `chat.send` origin fields with `deliver=false`. They use the public `callGatewayFromCli` SDK helper with requested `operator.admin` scope because the stock CLI requests only write scope for `chat.send`; the Gateway still authenticates and authorizes the connection. Completion wakes distinguish admission from delivery: the run ID and reply contract are persisted before submission, and `agent.wait` must return a matching terminal source-delivery receipt before the summary obligation is cleared. An uncertain admission or observation retains that obligation and does not trigger a fallback resend. Startup recovery starts from the public `gateway_start` hook after Gateway RPC admission opens, and observes the saved run instead of admitting another turn. A wake proven not to have reached transport submission can be retried with the same saved identity, truthful current-status review instructions, and fenced historical context; uncertain submissions remain observe-only. OpenClaw 2026.9.7 retains terminal receipts in memory for a bounded period. If a Gateway process restart or receipt expiry removes that evidence, recovery leaves the obligation pending and does not replay the uncertain run. OpenClaw 2026.12.x can answer `agent.wait` for such a run with `ok` restored from saved session history, without `terminalReceipt` or `terminalReply`. That result cannot confirm delivery. The input receipt in `chat.history` proves consumption only. OCA keeps the obligation pending with the typed reason `restored_without_receipt` and never resends. A `chat.send` the host refuses with `SessionBindingError` code `BINDING_ADAPTER_UNAVAILABLE` (the channel binding adapter is not ready yet, for example during startup recovery) is refused before admission and records no idempotency entry. OCA resends it with the same identity after 10, 20, 40 and 60 s, journaling the identity as unsubmitted after each refusal and as submitted again before each resend. OCA retries only explicit-origin sends through the Gateway SDK, where the error code `INVALID_REQUEST` is known; the CLI path and the same text under another code stay uncertain. A Gateway stop or session end cancels a pending resend and leaves the identity unsubmitted. After five refusals the obligation stays pending and retryable on the next Gateway start, with the typed reason `binding_adapter_unavailable`. A `chat.send` that the host refuses with `INVALID_REQUEST` and the exact message `send blocked by session policy` (`session.sendPolicy` denies the session key) is checked before admission, so OCA does not resend it: it journals the identity as unsubmitted and keeps the obligation pending with the typed reason `send_policy_denied` until the next Gateway start; the CLI path and the same text under another code stay uncertain. The reason `restored_without_receipt` applies only when recovery observes a run admitted before the current process started. Persisted rows carry the reason as `completionWakePendingReason`; `agent_stats` counts pending follow-ups by reason.

During restart recovery, OCA makes up to four `agent.wait` calls, two seconds apart. It reads the saved run first. OpenClaw can resume that work under a new run ID. For Telegram topics, OCA can use a later read for that run when `before_prompt_build` identifies the original run as the source of an internal restart and `after_tool_call` reports one final message send to the saved account, target and topic. The hooks must agree on the run, session ID and session key. The host must permit prompt hooks and the operator must approve [conversation access](SECURITY.md#conversation-access-for-restart-recovery). OCA ignores prompt and message text. It still requires a terminal source delivery receipt matching the resumed run and session. The saved wake ID stays unchanged. A CLI error or a matching `pending` or `timeout` response without proof permits another read. A different run ID stops observation. If all four reads are inconclusive for these retryable reasons, `agent_stats` shows `recovery_wait_exhausted`. Check the original chat. The follow-up stays pending and OCA does not send another wake. A later recovery can clear it with matching delivery evidence.

Resolved plan approvals edit only a known, matching single-message plan card. The edit preserves the plan, removes the obsolete choice instruction, and appends an approval time in OpenClaw's configured user timezone (host timezone when unset), with the timezone abbreviation with the date when the send day in that timezone differs or is unknown. Callback rebinding preserves a known send date only for the same message ID. Missing, split, held or failed card edits keep the existing standalone approval acknowledgement; delegated worktree transitions never overwrite the card. Held-work reminders recheck current verified readiness before sending and retain their first two direct messages (3 hours, then 24 hours later); optional weekly digest entries identify the session, branch and queue-time age and retain durable resolution cleanup.

Task outcome reporting keeps execution termination, task completion, verification, and integration separate. Ordinary terminal execution sends an unverified-status notice and a review wake. The orchestrator reviews output and receipts, then calls `agent_report_outcome` with the current execution cycle, affected repository heads, task result, required check results and their evidence sources, blockers, remaining work, and summary. Reviewed receipts are supported without requiring OCA to execute ordinary-session verifiers itself. Missing or stale evidence stays unverified; successful exit, commits, and prose are never substituted for structured task evidence. Goal loops obtain their outcome evidence from the verifier controller. See [Task outcome evidence](REFERENCE.md#task-outcome-evidence) for the reporting contract.

Only a current completed report with passed required verification permits `✅` and automatic worktree follow-through. Resumption invalidates the previous execution's readiness; asynchronous strategy, escalation, callback, and reminder work must recheck the current cycle before effects. Required question, approval, failure, stop, and suspension notices remain independent. An absent approval record does not by itself prove that implementation bypassed approval.

Worktree outcome lines name the session and use `formatWorktreeOutcomeLine`. A merge or PR is an integration fact; explicit manual actions are `ℹ️` milestones and do not turn incomplete work into success. The canonical `✅` task notice is emitted at acceptance of a current completed report with passed verification, before strategy handling. All merge, PR, and no-change lines are `ℹ️` milestones; legacy deferred-completion markers cannot grant success. A failed merge, push, or PR must communicate its actual integration failure. No-change branches or up-to-date PRs alone do not prove completion.

The reviewed report carries a factual summary and avoids a redundant summary wake. For integration outcomes without a supplied summary, the plugin first delivers the canonical status line, then requests one short factual follow-up. A final summary inside `agent_output` is source material, not visible delivery. A delivered outcome with a foreground summary needs no additional wake. There must be at most one orchestrator-owned human summary for the same outcome.

The wake includes canonical outcome facts and the authoritative origin route block; persisted `route` remains authoritative when the active row no longer carries origin metadata. Persisted `completionWakeSummaryRequired` is a pending-delivery repair flag: clear it only after `agent.wait` returns a matching terminal receipt with `sourceReplyDelivered=true` for routed wakes, or a non-empty visible terminal reply for plain WebChat. Admission acknowledgements, private final text, `NO_REPLY`, and LLM-authored skip reasons do not prove routed delivery. The canonical PR status carries the raw PR URL; follow-ups refer to PR number, repository, and branch. Outcome readiness does not change these transport or delivery guarantees.

## Worktree Internals

`src/worktree.ts` handles the plugin-owned worktree policy layer:

- isolated plugin-managed worktree creation under `OPENCLAW_WORKTREE_DIR`, else `worktreeDir`, else `<repoRoot>/.worktrees`
- branch naming and collision handling
- default branch detection
- merge and squash paths
- PR creation and updates via `gh`
- worktree and branch removal once the lifecycle allows it
- diff summary generation for delegated decisions
- new-worktree provisioning (`src/worktree-provisioning.ts`): `.worktreeinclude` gitignored-file copies and the repository's `.openclaw/worktree-setup.sh`, with rollback of the worktree and new branch on failure

Every `git` / `gh` call in this layer is asynchronous and goes through `src/git-exec.ts` (argument arrays, per-call timeouts, closed stdin). Because the calls no longer block the event loop, multi-step mutating sequences (worktree add/remove, checkout plus merge, branch deletion) are serialized per repository, session launches are serialized in `SessionManager.launchSession`, and persisted-session maintenance applies only the latest schedule computed for a session.

`src/worktree-lifecycle-resolver.ts` sits above those helpers and produces:

- persisted lifecycle state
- derived lifecycle state such as `released`
- retained reasons
- clean-all-safe eligibility

Important constraints:

- worktree creation only happens for git repos
- every harness uses plugin-managed worktrees; there is no backend-native worktree restore
- push and PR flows need a configured remote
- the main checkout is not modified during isolated worktree execution
- cleanup is lifecycle-driven: safe cleanup applies only to `merged`, `released`, `dismissed`, and `no_change`

Backend capabilities intentionally differ:

- Claude Code: plugin-managed worktree substrate
- Codex App Server: plugin-managed worktree substrate (the worktree is the thread cwd)
- OpenCode: plugin-managed worktree substrate
- User-facing worktree strategy and decision UX remain identical above all built-in harnesses

## Design Decisions

1. The plugin treats coding sessions as managed background jobs, not as inline chat completions.
2. Notification transport is gateway-owned. Direct notifications use the host durable outbound queue, wakes use `chat.send`, and fallbacks use runtime system events instead of a plugin-owned transport.
3. `Session` is an event emitter, not a callback bucket. This keeps the lifecycle model explicit.
4. Subprocess use is an accepted part of the architecture, but it should stay limited to backend launch, worktree/PR operations, the repository's `.openclaw/worktree-setup.sh` for new worktrees, `chat.send` wakes without explicit origins and `agent.wait` observation, plugin self-update, and explicit verifier commands. Explicit-origin wakes use the public authenticated Gateway SDK with requested admin scope; the Gateway still authorizes that connection.
5. Runtime GC and persisted resume are separate concerns. Eviction from memory does not mean losing the session.
6. Worktree decisions are first-class orchestration states, not afterthoughts bolted on after completion.
7. Codex, Claude Code, and OpenCode share the same session-centric control plane even though their backend transports differ.
8. Worktree cleanup is lifecycle-first and evidence-based. Tooling and maintenance only remove worktrees when local repository evidence proves a safe resolved state such as `merged`, `released`, `dismissed`, or `no_change`.

## Config Touchpoints

The architecture is most sensitive to these config settings:

- `defaultHarness`
- `permissionMode`
- `planApproval`
- `defaultWorktreeStrategy`
- `agentChannels`
- `fallbackChannel`
- `idleTimeoutMinutes`
- `sessionGcAgeMinutes`
- `maxPersistedSessions`
- `harnesses.*`

See [REFERENCE.md](REFERENCE.md) for the operator-facing meaning of those settings.

## Breaking Schema Policy

The persisted-session store is loaded row by row. A store with an older schema version (or a pre-schema array store, or a wrongly shaped collection) is archived whole to a timestamped `.legacy-*.json` backup and replaced with a fresh index. Within a current-schema store, rows or action tokens that no longer normalize are dropped individually after a verbatim `.legacy-*.json` backup is written, so valid sessions survive an upgrade; if the backup cannot be written, the whole store is archived instead. Unknown enum values normalize to `undefined`, and worktree rows without `worktreeLifecycle` get one synthesized from the older `worktreeMerged` / `worktreeDisposition` / `worktreeState` fields.

New persisted sessions must carry explicit `route` metadata, and any persisted worktree session must carry `worktreeBranch`. Runtime control flow treats a direct persisted route as canonical, repairs degraded notification routes from `originChannel` / `originSessionKey` when needed, and does not infer branch state from worktree paths.

import { RETRY, TASK_TIMEOUT_SECONDS, taskAttempt, TurnId } from "@factory/core";
import { revivePr, reviveTurn } from "@factory/db";
import { z } from "zod";
import { runBuildBaseSnapshot } from "./base-snapshot";
import { auditTurn } from "./ops/audit";
import { ConfigureWebhookInput, configureWebhook } from "./ops/configure-webhook";
import { ConnectSlackInput, connectSlack } from "./ops/connect-slack";
import { controlRequest, controlTurn } from "./ops/control";
import { FollowUpInput, smokeFollowUp } from "./ops/follow-up";
import { ObservePrInput, observePrOps } from "./ops/observe-pr";
import { AnswerInput, ControlOpsInput, JobStateInput, jobState, smokeAnswer, smokeControl } from "./ops/question";
import { SmokeInput, smokeTurn } from "./ops/smoke";
import { SmokeCommandInput, smokeCommand } from "./ops/smoke-command";
import { SmokeInboxInput, smokeInbox } from "./ops/smoke-inbox";
import { SmokeRetryInput, smokeRetry } from "./ops/smoke-retry";
import { SmokeTakeoverInput, smokeTakeover } from "./ops/smoke-takeover";
import { SpikeCloseInput, spikeClose } from "./ops/spike-close";
import { SpikeLensInput, spikeLens } from "./ops/spike-lens";
import { SpikeRevertInput, spikeRevert } from "./ops/spike-revert";
import { ConnectLoginInput, connectLogin } from "./connect/login";
import { commandKillAt, noCommandCrash, parseCommandKill } from "./command/crash";
import { RunChecksInput, runChecks } from "./checks/run-checks";
import { RunCommandInput, runCommand } from "./command/run-command";
import { AdvanceInput, advanceJob } from "./job/advance-job";
import { jobCrashAt, noJobCrash } from "./job/crash";
import { OpenPrInput, openPr } from "./pr/open-pr";
import { ReconcileInput, reconcile } from "./reconcile/reconcile";
import { RetentionInput, retention } from "./ops/retention";
import { SlackSyncInput, slackSync } from "./slack/slack-sync";
import { SyncRepoInput, syncRepo } from "./repo/sync-repo";
import { withChecksDeps, withCommandDeps, withConfigureWebhookDeps, withConnectLinearDeps, withConnectSlackDeps, withGitHubApp, withSlackSyncDeps, withIngestDeps, withJobDeps, withPrDeps, withLoginDeps, withReconcileDeps, withRetentionDeps, withSpikeLensDeps, withSyncRepoDeps, withTurnDeps, withWarmBuildDeps } from "./services";
import { ConnectLinearInput, connectLinear } from "./sources/connect-linear";
import { IngestSourceInput, ingestSource } from "./sources/ingest-source";
import { PollSourcesInput, pollSources } from "./sources/poll-sources";
import { BuildWarmSnapshotInput, buildWarmSnapshot } from "./warm/build-warm-snapshot";
import { noCrash, parseSelfKill, selfKillAt } from "./turn/crash";
import { runTurn } from "./turn/run-turn";
import { sandboxChores } from "./chores";
import { taskRegistry } from "./queue/registry";
import { serve } from "./queue/serve";

const { task, tasks } = taskRegistry();

task({ name: "ping" }, () => ({ ok: true, runtime: `bun ${Bun.version}` }));

task({ name: "buildBaseSnapshot", timeoutSeconds: TASK_TIMEOUT_SECONDS.buildBaseSnapshot, retry: RETRY.buildBaseSnapshot }, (ctx) => runBuildBaseSnapshot(ctx.runId));

const RunOps = z.strictObject({ crashAt: z.string(), workspace: z.literal("scratch") }).partial().optional();

task({ name: "runTurn", timeoutSeconds: TASK_TIMEOUT_SECONDS.runTurn, retry: RETRY.runTurn }, (ctx, turnId: string, ops?: unknown) => {
  const { crashAt, workspace } = RunOps.parse(ops) ?? {};
  const options = { crash: crashAt ? selfKillAt(parseSelfKill(crashAt)) : noCrash, ...(workspace ? { workspace } : {}) };
  return withTurnDeps(options, async (deps) => runTurn(deps, TurnId.parse(turnId), taskAttempt("runTurn", ctx.runId, ctx.attempt)));
});

task({ name: "reviveTurn" }, (_ctx, turnId: string) => withTurnDeps({ crash: noCrash }, (deps) => reviveTurn(deps.db, deps.tasks, TurnId.parse(turnId))));

task({ name: "revivePr" }, (_ctx, turnId: string) => withTurnDeps({ crash: noCrash }, (deps) => revivePr(deps.db, deps.tasks, TurnId.parse(turnId))));

task({ name: "openPr", timeoutSeconds: TASK_TIMEOUT_SECONDS.openPr, retry: RETRY.openPr }, (ctx, input: unknown) =>
  withPrDeps(async (deps) => openPr(deps, OpenPrInput.parse(input), taskAttempt("openPr", ctx.runId, ctx.attempt))),
);

task({ name: "advanceJob", timeoutSeconds: TASK_TIMEOUT_SECONDS.advanceJob, retry: RETRY.advanceJob }, (ctx, input: unknown) => {
  const parsed = AdvanceInput.parse(input);
  return withJobDeps(ctx.runId, parsed.ops?.crashAt ? jobCrashAt(parsed.ops.crashAt) : noJobCrash, (deps) => advanceJob(deps, parsed));
});

const CommandOps = z.strictObject({ crashAt: z.string() }).partial().optional();

task({ name: "runCommand", timeoutSeconds: TASK_TIMEOUT_SECONDS.runCommand, retry: RETRY.runCommand }, (_ctx, input: unknown, ops?: unknown) => {
  const { crashAt } = CommandOps.parse(ops) ?? {};
  return withCommandDeps(crashAt ? commandKillAt(parseCommandKill(crashAt)) : noCommandCrash, (deps) => runCommand(deps, RunCommandInput.parse(input)));
});

task({ name: "runChecks", timeoutSeconds: TASK_TIMEOUT_SECONDS.runChecks, retry: RETRY.runChecks }, (ctx, input: unknown) =>
  withChecksDeps(() => {}, async (deps) => runChecks(deps, RunChecksInput.parse(input), taskAttempt("runChecks", ctx.runId, ctx.attempt))),
);

task({ name: "reconcile", timeoutSeconds: TASK_TIMEOUT_SECONDS.reconcile, retry: RETRY.reconcile }, (_ctx, input: unknown) =>
  withReconcileDeps((deps) => reconcile(deps, ReconcileInput.parse(input))),
);

task({ name: "slackSync", timeoutSeconds: TASK_TIMEOUT_SECONDS.slackSync, retry: RETRY.slackSync }, (ctx, input: unknown) =>
  withSlackSyncDeps(ctx.runId, (deps) => slackSync(deps, SlackSyncInput.parse(input))),
);

task({ name: "ingestSource", timeoutSeconds: TASK_TIMEOUT_SECONDS.ingestSource, retry: RETRY.ingestSource }, (_ctx, input: unknown) =>
  withIngestDeps((deps) => ingestSource(deps, IngestSourceInput.parse(input))),
);

task({ name: "pollSources", timeoutSeconds: TASK_TIMEOUT_SECONDS.pollSources, retry: RETRY.pollSources }, (_ctx, input: unknown) =>
  withIngestDeps((deps) => pollSources(deps, PollSourcesInput.parse(input))),
);

task({ name: "retention", timeoutSeconds: TASK_TIMEOUT_SECONDS.retention, retry: RETRY.retention }, (_ctx, input: unknown) =>
  withRetentionDeps((deps) => retention(deps, RetentionInput.parse(input))),
);

task({ name: "smokeTurn" }, (_ctx, input: unknown) => withTurnDeps({ crash: noCrash }, (deps) => smokeTurn(deps.db, deps.tasks, SmokeInput.parse(input), deps.maxRunning)));

task({ name: "smokeFollowUp" }, (_ctx, input: unknown) => withTurnDeps({ crash: noCrash }, (deps) => smokeFollowUp(deps.db, deps.tasks, FollowUpInput.parse(input), deps.maxRunning)));

task({ name: "auditTurn", timeoutSeconds: 600 }, (_ctx, turnId: string, opts?: unknown) =>
  withTurnDeps({ crash: noCrash }, (deps) => auditTurn(deps, TurnId.parse(turnId), z.strictObject({ terminate: z.boolean() }).partial().parse(opts ?? {}))),
);

task({ name: "controlTurn", timeoutSeconds: 900 }, (ctx, input: unknown) => withTurnDeps({ crash: noCrash }, (deps) => controlTurn(deps, controlRequest(ctx, input))));

task({ name: "jobState" }, (_ctx, input: unknown) => withTurnDeps({ crash: noCrash }, (deps) => jobState(deps.db, JobStateInput.parse(input), deps.maxRunning)));

task({ name: "smokeAnswer" }, (_ctx, input: unknown) => withTurnDeps({ crash: noCrash }, (deps) => smokeAnswer(deps.db, deps.tasks, AnswerInput.parse(input))));

task({ name: "smokeControl" }, (_ctx, input: unknown) => withTurnDeps({ crash: noCrash }, (deps) => smokeControl(deps.db, deps.tasks, ControlOpsInput.parse(input))));

task({ name: "observePr" }, (_ctx, input: unknown) => withGitHubApp((app) => observePrOps(app, ObservePrInput.parse(input))));

task({ name: "spikeRevert", timeoutSeconds: 300 }, (_ctx, input: unknown) => withGitHubApp((app) => spikeRevert(app, SpikeRevertInput.parse(input))));

task({ name: "smokeRetry" }, (_ctx, input: unknown) => withTurnDeps({ crash: noCrash }, (deps) => smokeRetry(deps.db, deps.tasks, SmokeRetryInput.parse(input))));

task({ name: "smokeInbox" }, (_ctx, input: unknown) => withTurnDeps({ crash: noCrash }, (deps) => smokeInbox(deps.db, SmokeInboxInput.parse(input))));

task({ name: "smokeTakeover" }, (_ctx, input: unknown) => withTurnDeps({ crash: noCrash }, (deps) => smokeTakeover(deps.db, deps.tasks, SmokeTakeoverInput.parse(input))));

task({ name: "smokeCommand" }, (_ctx, input: unknown) => withTurnDeps({ crash: noCrash }, (deps) => smokeCommand(deps.db, deps.tasks, SmokeCommandInput.parse(input))));

task({ name: "spikeClose", timeoutSeconds: 300 }, (_ctx, input: unknown) => withGitHubApp((app) => spikeClose(app, SpikeCloseInput.parse(input))));

task({ name: "spikeLens", timeoutSeconds: 2_700 }, (_ctx, input: unknown) => withSpikeLensDeps((deps) => spikeLens(deps, SpikeLensInput.parse(input))));

task({ name: "configureWebhook", timeoutSeconds: TASK_TIMEOUT_SECONDS.configureWebhook, retry: RETRY.configureWebhook }, (_ctx, input?: unknown) =>
  withConfigureWebhookDeps((deps) => configureWebhook(deps, ConfigureWebhookInput.parse(input ?? {}))),
);

task({ name: "connectLinear", timeoutSeconds: TASK_TIMEOUT_SECONDS.connectLinear, retry: RETRY.connectLinear }, (ctx, input: unknown) =>
  withConnectLinearDeps(async (deps) => connectLinear(deps, ConnectLinearInput.parse(input), taskAttempt("connectLinear", ctx.runId, ctx.attempt))),
);

task({ name: "connectSlack", timeoutSeconds: TASK_TIMEOUT_SECONDS.connectSlack, retry: RETRY.connectSlack }, (ctx, input: unknown) =>
  withConnectSlackDeps(async (deps) => connectSlack(deps, ConnectSlackInput.parse(input), taskAttempt("connectSlack", ctx.runId, ctx.attempt))),
);

task({ name: "connectLogin", timeoutSeconds: TASK_TIMEOUT_SECONDS.connectLogin, retry: RETRY.connectLogin }, (_ctx, input: unknown) =>
  withLoginDeps((deps) => connectLogin(deps, ConnectLoginInput.parse(input))),
);

task({ name: "syncRepo", timeoutSeconds: TASK_TIMEOUT_SECONDS.syncRepo, retry: RETRY.syncRepo }, (_ctx, input: unknown) =>
  withSyncRepoDeps((deps) => syncRepo(deps, SyncRepoInput.parse(input))),
);

task({ name: "buildWarmSnapshot", timeoutSeconds: TASK_TIMEOUT_SECONDS.buildWarmSnapshot, retry: RETRY.buildWarmSnapshot }, (ctx, input: unknown) =>
  withWarmBuildDeps(ctx.runId, (deps) => buildWarmSnapshot(deps, BuildWarmSnapshotInput.parse(input))),
);

if (import.meta.main) await serve({ entry: import.meta.url, tasks, everyMinute: sandboxChores });

export { tasks };

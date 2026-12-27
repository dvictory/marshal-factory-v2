/**
 * Gives a demo job the PR its turn asked for. The local workspace is scratch, so the local openPr settles every request as
 * failed: scratch_workspace. This records the PR the real openPr would have opened (through recordPrResult), puts it on
 * the fake GitHub with its checks, and runs the real advanceJob in this process with a GitHub reader on that fake, so the
 * factory observes the PR, decides on it and merges it the way it does on a host.
 */
import { AttemptNumber, JobId, TurnId } from "@factory/core";
import { createDatabase, loadPrHandoff, pgTasks, recordPrResult } from "@factory/db";
import { loadDriverBundle } from "@factory/driver/host";
import { type FakeGitHub, LocalSandboxApi } from "@factory/testing";
import { type SandboxApi, SandboxClient } from "@factory/sandbox";
import { join } from "node:path";
import { advanceJob } from "../../../../apps/workflows/src/job/advance-job";
import { noJobCrash } from "../../../../apps/workflows/src/job/crash";
import { jobDepsOf, readerOf } from "../../../../apps/workflows/src/services";
import type { DemoPrJob } from "./demo-jobs";

const REPO_ROOT = join(import.meta.dir, "../../../..");

export interface DemoPrs {
  open: (job: DemoPrJob, id: string) => Promise<void>;
  /** Runs advanceJob until the job settles, and returns its stage. */
  advance: (id: string) => Promise<string>;
  close: () => Promise<void>;
}

export function demoPrs(env: Record<string, string>, github: FakeGitHub): DemoPrs {
  Object.assign(process.env, env);
  const database = createDatabase(env.DATABASE_URL ?? "", 3);
  const db = database.db;
  const api = new LocalSandboxApi({}, { root: env.FACTORY_LOCAL_SANDBOX_ROOT ?? "" });
  const sandboxes = new SandboxClient(api as unknown as SandboxApi, { pollMs: 50 });
  const tasks = pgTasks(db);
  const driver = { bundle: loadDriverBundle(join(REPO_ROOT, "packages/driver/dist")), root: `${api.root}/factory`, credsRoot: `${api.root}/factory/creds` };
  const wiring = {
    db,
    tasks,
    sandboxes,
    driver,
    turnDeps: () => Promise.reject(new Error("the demo's advanceJob follows no turn")),
    prReader: () => readerOf(db, env),
  };
  const one = async <T>(query: string): Promise<T> => (await database.pool.query(query)).rows[0] as T;

  return {
    async open(job, id) {
      const { attempt, turn, seq } = await one<{ attempt: number; turn: string; seq: number }>(
        `select j.attempt, t.id as turn, e.stream_version as seq from jobs j join turns t on t.job = j.id and t.attempt = j.attempt
         join events e on e.stream = 'turn:' || t.id and e.type = 'pr.requested' where j.id = '${id}' order by t.n desc limit 1`,
      );
      const handoff = await loadPrHandoff(db, { job: JobId.parse(id), attempt: AttemptNumber.parse(attempt), turn: TurnId.parse(turn), requestSeq: seq });
      const { number, files, checks } = job.pr;
      const title = handoff.text.title;
      const head = github.pushAsHuman(job.repo, handoff.head.branch, files, { message: title, claimedAs: github.bot });
      github.pulls.push({ repo: job.repo, number, head: handoff.head.branch, base: "main", title, body: handoff.text.body, state: "open", merged: null, draft: false, mergeable: true, author: github.bot.name });
      github.files.set(
        number,
        Object.entries(files).map(([filename, text]) => ({ filename, additions: text.split("\n").length, deletions: 1 })),
      );
      const done = checks === "green";
      github.checkRuns.set(head, [
        { id: number * 10 + 1, name: "test", status: done ? "completed" : "in_progress", conclusion: done ? "success" : null, app: "github-actions" },
        { id: number * 10 + 2, name: "lint", status: "completed", conclusion: "success", app: "github-actions" },
        { id: number * 10 + 3, name: "typecheck", status: "completed", conclusion: "success", app: "github-actions" },
      ]);
      await recordPrResult(db, handoff, { kind: "opened", number, url: `https://github.com/${job.repo}/pull/${number}`, headSha: head }, null);
    },
    async advance(id) {
      const deps = await jobDepsOf(wiring, `demo:${crypto.randomUUID()}`, noJobCrash, env);
      const result = await advanceJob(deps, { job: JobId.parse(id) });
      // A merge moves main: its checks pass, so the factory's watch on main ends green.
      for (const repo of new Set(github.pulls.map((p) => p.repo))) {
        const main = github.refs.get(`${repo}#main`);
        if (main && !github.checkRuns.has(main)) github.checkRuns.set(main, [{ id: Number.parseInt(main.slice(0, 6), 16), name: "test", status: "completed", conclusion: "success", app: "github-actions" }]);
      }
      return `${JSON.stringify(result)} ${(await one<{ stage: string }>(`select stage from jobs where id = '${id}'`)).stage}`;
    },
    async close() {
      api.dispose();
      await database.end();
    },
  };
}

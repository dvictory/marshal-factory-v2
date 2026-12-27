import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";

const run = (cwd: string, ...args: string[]) => {
  const result = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, stderr: "pipe", env: { ...process.env } });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
};

export class GitHttpRepo {
  readonly dir = mkdtempSync(`${tmpdir()}/git-http-`);
  readonly token = `ghs_${randomBytes(18).toString("hex")}`;
  readonly requests: { authorized: boolean }[] = [];
  private readonly branch: string;
  private readonly server: ReturnType<typeof Bun.serve>;

  constructor(
    readonly name: string,
    files: Record<string, string>,
    { branch = "main" }: { branch?: string } = {},
  ) {
    this.branch = branch;
    const work = `${this.dir}/work`;
    mkdirSync(work);
    run(work, "init", "-q", "-b", branch);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(`${work}/${path}`), { recursive: true });
      writeFileSync(`${work}/${path}`, content);
    }
    run(work, "add", "-A");
    run(work, "commit", "-q", "-m", "initial");
    run(this.dir, "clone", "-q", "--bare", work, `${name}.git`);
    const expected = `Basic ${Buffer.from(`x-access-token:${this.token}`).toString("base64")}`;
    this.server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        const authorized = request.headers.get("authorization") === expected;
        this.requests.push({ authorized });
        if (!authorized) return new Response("", { status: 401, headers: { "www-authenticate": 'Basic realm="test"' } });
        return this.backend(request);
      },
    });
  }

  commit(files: Record<string, string>, message = "a commit on main"): string {
    return this.commitOn(this.branch, files, message);
  }

  /** Commits on `branch`. The first commit on a new branch starts from the commit made last. */
  commitOn(branch: string, files: Record<string, string>, message = `a commit on ${branch}`): string {
    const work = `${this.dir}/work`;
    const known = Bun.spawnSync(["git", "rev-parse", "--verify", "-q", `refs/heads/${branch}`], { cwd: work }).exitCode === 0;
    run(work, "checkout", "-q", ...(known ? [branch] : ["-b", branch]));
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(`${work}/${path}`), { recursive: true });
      writeFileSync(`${work}/${path}`, content);
    }
    run(work, "add", "-A");
    run(work, "commit", "-q", "-m", message);
    run(work, "push", "-q", `${this.dir}/${this.name}.git`, `HEAD:refs/heads/${branch}`);
    return this.headOf(branch);
  }

  get head(): string {
    return this.headOf(this.branch);
  }

  headOf(branch: string): string {
    return run(`${this.dir}/${this.name}.git`, "rev-parse", `refs/heads/${branch}`);
  }

  get cloneUrl(): string {
    return `http://x-access-token:${this.token}@127.0.0.1:${this.server.port}/${this.name}.git`;
  }

  private async backend(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const child = Bun.spawn(["git", "http-backend"], {
      env: {
        PATH: process.env.PATH ?? "",
        GIT_PROJECT_ROOT: this.dir,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: request.method,
        CONTENT_TYPE: request.headers.get("content-type") ?? "",
        REMOTE_USER: "x-access-token",
      },
      stdin: request.body ? new Uint8Array(await request.arrayBuffer()) : "ignore",
      stdout: "pipe",
    });
    const out = Buffer.from(await new Response(child.stdout).arrayBuffer());
    const split = out.indexOf("\r\n\r\n");
    const headers = new Headers();
    let status = 200;
    for (const line of out.subarray(0, split).toString().split("\r\n")) {
      const colon = line.indexOf(":");
      const name = line.slice(0, colon).trim();
      const value = line.slice(colon + 1).trim();
      if (name.toLowerCase() === "status") status = Number(value.split(" ")[0]);
      else headers.append(name, value);
    }
    return new Response(out.subarray(split + 4), { status, headers });
  }

  dispose(): void {
    this.server.stop(true);
    rmSync(this.dir, { recursive: true, force: true });
  }
}

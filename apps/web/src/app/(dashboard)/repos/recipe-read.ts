import { type RepoFullName, syncRepoKey } from "@factory/core";
import { tasks } from "../../../services";

/** Starts the workflow task that reads the recipe on the repo's default branch and records it; the dashboard records nothing itself. */
export async function startRecipeRead(repo: RepoFullName, requestId: string): Promise<boolean> {
  try {
    await (await tasks()).start("syncRepo", [{ repo }], syncRepoKey(repo, { cause: "request", id: requestId }));
    return true;
  } catch (error) {
    console.error(JSON.stringify({ level: "warn", component: "web", msg: "syncRepo did not start", repo, error: String(error) }));
    return false;
  }
}

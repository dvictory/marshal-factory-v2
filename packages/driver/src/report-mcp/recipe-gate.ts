import { parseRecipe, RECIPE_PATH } from "@factory/core";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const readOrNull = (read: () => string) => {
  try {
    return read();
  } catch {
    return null;
  }
};

/** `origin/HEAD` names the branch the attempt was cloned from; a checkout from before the factory set it has `origin/main`. */
const BASE_REFS = ["origin/HEAD", "origin/main"];

const baseHasTheSameRecipe = (checkout: string, text: string) =>
  BASE_REFS.some((ref) => readOrNull(() => execFileSync("git", ["show", `${ref}:${RECIPE_PATH}`], { cwd: checkout, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })) === text);

export function checkoutRecipeIssue(checkout: string | undefined): string | null {
  if (!checkout) return null;
  const text = readOrNull(() => readFileSync(join(checkout, RECIPE_PATH), "utf8"));
  if (text === null) return null;
  const parsed = parseRecipe(text);
  if (parsed.ok || baseHasTheSameRecipe(checkout, text)) return null;
  return `request_pr refused: ${parsed.error} Fix ${RECIPE_PATH}, then call request_pr again.`;
}

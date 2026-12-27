import { expect, test } from "bun:test";
import { attemptBranch, BRANCH_NAME_MAX, BranchName } from "./branch";

test("the first attempt's branch has no suffix; later attempts count from a2", () => {
  expect([1, 2, 3].map((n) => attemptBranch("FAC-5", n))).toEqual(["factory/FAC-5", "factory/FAC-5-a2", "factory/FAC-5-a3"]);
});

test("a branch name is what git accepts, minus the characters a shell or a URL would read", () => {
  for (const name of ["main", "develop", "release/2.x", "team_a/next-1", "v1.0+rc", "feature/#12"]) expect(BranchName.safeParse(name).success, name).toBe(true);
  const refused = ["-d", "a..b", "a b", "a;b", "$(id)", "a`b", "a'b", "a\nb", "a~1", "a^", "a:b", "a*", "/a", "a/", "a//b", ".a", "a/.b", "a.lock", "a.lock/b", "a.", "@", "a@{1}", "HEAD"];
  for (const name of refused) expect(BranchName.safeParse(name).success, name).toBe(false);
});

test("an empty or overlong branch, and one the factory pushes its own work to, are refused with a reason", () => {
  const message = (name: unknown) => BranchName.safeParse(name).error?.issues[0]?.message;
  expect(message("")).toBe("Name a branch, such as main.");
  expect(message(undefined)).toBe("Name a branch, such as main.");
  expect(message("a".repeat(BRANCH_NAME_MAX + 1))).toBe("A branch name is at most 200 characters.");
  expect(message("a b")).toBe("That is not a branch name git accepts here.");
  expect(message("factory/FAC-5")).toBe("The factory pushes its own work to factory/ branches. Pick another branch.");
});

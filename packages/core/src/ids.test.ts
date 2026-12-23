import { describe, expect, test } from "bun:test";
import { AttemptNumber, BaseSnapshotBuildId, JobId, jobId, ProvisionHash, RepoFullName, SandboxGroupId, SandboxId, SnapshotId, sourceOf } from "./ids";

describe("JobId", () => {
  test.each(["linear:FAC-12", "github:acme/web#42", "slack:C123/1700000000.000100", "dashboard:job_01HX", "onboarding:acme/web", "onboarding:acme/web#2"])("accepts %p", (id) => {
    expect(JobId.safeParse(id).success).toBe(true);
  });

  test.each(["FAC-12", "jira:FAC-12", "linear:", "linear:has space", `linear:${"x".repeat(201)}`, ":FAC-1"])("refuses %p", (id) => {
    expect(JobId.safeParse(id).success).toBe(false);
  });

  test("builds from a source and an external id, and reads the source back", () => {
    const id = jobId("github", "acme/web#42");
    expect(id).toBe(JobId.parse("github:acme/web#42"));
    expect(sourceOf(id)).toBe("github");
    expect(() => jobId("linear", "two words")).toThrow();
  });
});

test("RepoFullName is owner/name", () => {
  expect(RepoFullName.safeParse("acme/web.app").success).toBe(true);
  for (const bad of ["acme", "acme/web/extra", "acme/", "a b/c"]) expect(RepoFullName.safeParse(bad).success, bad).toBe(false);
});

test("AttemptNumber is a positive integer", () => {
  expect(AttemptNumber.safeParse(1).success).toBe(true);
  for (const bad of [0, -1, 1.5]) expect(AttemptNumber.safeParse(bad).success, String(bad)).toBe(false);
});

test("Sandbox host ids keep their prefixes apart, as Incus instances and snapshots carry them", () => {
  expect(SandboxId.safeParse("sbx-18p4gdc2crku7bikc738990cg").success).toBe(true);
  expect(SnapshotId.safeParse("snp-dc2cstj5lo3g009g81v0").success).toBe(true);
  expect(SandboxGroupId.safeParse("sbg-dc2crkm7bikc73899050").success).toBe(true);
  for (const bad of ["snp-dc2cstj5lo3g009g81v0", "sbx-", "sbx-UPPER", " sbx-abc"]) expect(SandboxId.safeParse(bad).success, bad).toBe(false);
  expect(SnapshotId.safeParse("sbx-18p4gdc2crku7bikc738990cg").success).toBe(false);
});

test("ProvisionHash is a lowercase sha256 and BaseSnapshotBuildId is base_<uuid>", () => {
  expect(ProvisionHash.safeParse("a".repeat(64)).success).toBe(true);
  for (const bad of ["a".repeat(63), "A".repeat(64), "g".repeat(64)]) expect(ProvisionHash.safeParse(bad).success, bad).toBe(false);
  expect(BaseSnapshotBuildId.safeParse("base_0b9f6c1e-3d2a-4c8e-9f00-1a2b3c4d5e6f").success).toBe(true);
  expect(BaseSnapshotBuildId.safeParse("0b9f6c1e-3d2a-4c8e-9f00-1a2b3c4d5e6f").success).toBe(false);
});

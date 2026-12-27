import { describe, expect, it } from "vite-plus/test";

import {
  fillNewTaskWorkspaceBranch,
  filterNewTaskBranches,
  newTaskBranchChoices,
  resolveNewTaskBranchLabel,
  resolveNewTaskBranchWorktreePath,
  resolveNewTaskWorkspaceSelection,
} from "./new-task-context-presentation";

describe("resolveNewTaskWorkspaceSelection", () => {
  const fallback = { mode: "worktree", branch: null, worktreePath: null } as const;

  it("falls back to the current checkout when a non-git project defaults to worktree", () => {
    expect(
      resolveNewTaskWorkspaceSelection({ selection: undefined, fallback, isGitRepo: false }),
    ).toEqual({ mode: "local", branch: null, worktreePath: null });
  });
});

describe("resolveNewTaskBranchWorktreePath", () => {
  it("does not reuse an existing worktree while creating a new one", () => {
    expect(
      resolveNewTaskBranchWorktreePath({
        workspaceMode: "worktree",
        projectCwd: "/repo",
        branchWorktreePath: "/repo/.t3/worktrees/feature",
      }),
    ).toBeNull();
  });
});

describe("resolveNewTaskBranchLabel", () => {
  it.each([true, false])(
    "distinguishes colliding names with refresh disabled, remote %s",
    (remote) => {
      expect(
        resolveNewTaskBranchLabel({
          branchName: `refs/${remote ? "remotes" : "heads"}/upstream/topic`,
          branchIsRemote: remote,
          startFromOrigin: false,
          workspaceMode: "worktree",
          ambiguousName: true,
        }),
      ).toBe(`From upstream/topic · ${remote ? "remote" : "local"}`);
    },
  );
  it.each([
    ["refs/remotes/t3/main", "From t3/main"],
    ["refs/heads/t3/main", "From t3/main (remote)"],
  ])(
    "labels namespaced base %s without relying on the current query results",
    (branchName, label) => {
      expect(
        resolveNewTaskBranchLabel({
          branchName,
          branchIsRemote: null,
          startFromOrigin: true,
          workspaceMode: "worktree",
        }),
      ).toBe(label);
    },
  );
  it.each([true, false, null])(
    "preserves a selected remote ref with remote metadata %s",
    (isRemote) => {
      expect(
        resolveNewTaskBranchLabel({
          branchName: "t3/main",
          branchIsRemote: isRemote,
          startFromOrigin: true,
          workspaceMode: "worktree",
        }),
      ).toBe(isRemote === true ? "From t3/main" : "From t3/main (remote)");
    },
  );
});

describe("fillNewTaskWorkspaceBranch", () => {
  const branches = [
    { name: "origin/main", current: false, isDefault: true, isRemote: true },
    { name: "feature", current: true, isDefault: false, worktreePath: "/repo" },
  ];
  const base = {
    branches,
    projectCwd: "/repo/packages/app",
    worktreeDefaultSettled: true,
  };

  it("bases a new worktree on the default branch, even when only the remote has it", () => {
    expect(
      fillNewTaskWorkspaceBranch({
        ...base,
        selection: { mode: "worktree", branch: null, worktreePath: null },
      }),
    ).toEqual({ mode: "worktree", branch: "origin/main", worktreePath: null });
  });

  it("follows the project's own checkout only for a local selection the user just chose", () => {
    const selection = { mode: "local", branch: null, worktreePath: null } as const;
    expect(fillNewTaskWorkspaceBranch({ ...base, selection })).toBe(selection);
    expect(
      fillNewTaskWorkspaceBranch({
        ...base,
        selection: { ...selection, followsCurrentCheckout: true },
      }),
    ).toEqual({
      mode: "local",
      branch: "feature",
      worktreePath: null,
      followsCurrentCheckout: true,
    });
  });

  it("keeps an explicit branch", () => {
    const selection = { mode: "worktree", branch: "release", worktreePath: null } as const;
    expect(fillNewTaskWorkspaceBranch({ ...base, selection })).toBe(selection);
  });
});

describe("newTaskBranchChoices", () => {
  const branches = [
    { name: "main", isRemote: false },
    { name: "t3/main", isRemote: true },
    { name: "origin/feature", isRemote: true },
  ];

  it("offers every remote's branches as a new worktree's base", () => {
    expect(newTaskBranchChoices(branches, "worktree").map((branch) => branch.name)).toEqual([
      "main",
      "t3/main",
      "origin/feature",
    ]);
  });

  it("lists only local branches for the current checkout", () => {
    expect(newTaskBranchChoices(branches, "local").map((branch) => branch.name)).toEqual(["main"]);
  });
});

describe("filterNewTaskBranches", () => {
  it("finds a Greek branch when the uppercase query prefix ends in sigma", () => {
    for (const query of ["feature/ΟΣ", "feature/οσ"]) {
      expect(filterNewTaskBranches([{ name: "feature/ΟΣΑ" }], query)).toEqual([
        { name: "feature/ΟΣΑ" },
      ]);
    }
  });
});

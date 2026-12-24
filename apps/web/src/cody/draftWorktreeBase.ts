import type { VcsRef } from "@t3tools/contracts/git";
import { worktreeBaseRef } from "@t3tools/shared/git";

import type { DraftSessionState } from "../composerDraftStore";

/** A new worktree's base: Cody's picker keeps it as a full ref in `worktreeBaseRef`. */
export function draftWorktreeBase(
  draft: Pick<DraftSessionState, "envMode" | "worktreePath" | "branch" | "worktreeBaseRef">,
): string | null {
  return draft.envMode === "worktree" && draft.worktreePath === null
    ? (draft.worktreeBaseRef ?? draft.branch)
    : null;
}

/** The draft context that stores a base the way `draftWorktreeBase` reads it. */
export function worktreeBaseContext(base: string | null) {
  return base?.startsWith("refs/") ? { branch: null, worktreeBaseRef: base } : { branch: base };
}

export function refIsWorktreeBase(ref: Pick<VcsRef, "name" | "isRemote">, base: string) {
  return ref.name === base || worktreeBaseRef(ref) === base;
}

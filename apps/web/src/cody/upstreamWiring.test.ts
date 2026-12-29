// oxlint-disable effecttsgo/node-builtin-import -- reads real source files on disk.
import * as NodeFS from "node:fs";
import { describe, expect, it } from "vite-plus/test";

// Cody's side chat extras, scheduled task thread labels and worktree base refs hang off lines
// in an upstream file. A sync that takes upstream's file whole drops them
// without breaking a type or another test, so this checks the lines are there.
const source = (path: string) => NodeFS.readFileSync(new URL(path, import.meta.url), "utf8");

describe("Cody's hooks into upstream files", () => {
  it.each([
    [
      "../components/chat/SideThreadPane.tsx",
      ["<CodySideChatBar", "CODY_SIDE_CHAT_BAR ?", "<CodySideChatTitle", "<CodySideChatComposers"],
    ],
    [
      "../components/chat/AssistantSelectionToolbar.tsx",
      [
        "<CodyAskInSideChat",
        "sourceAnchor={selection.sourceAnchor}",
        "onAskInSideChat && !onCite ?",
      ],
    ],
    // The toolbar passes Cody's Ask in side chat to the menu as children.
    ["../components/chat/AssistantSelectionMenu.tsx", ["children?: ReactNode", "{children}"]],
    ["../components/chat/TimelineAssistantRows.tsx", ["<CodyAssistantActions"]],
    [
      "../components/chat/ThreadRelationshipsControl.tsx",
      [
        'from "../../cody/sideChatDelete"',
        "useCanDeleteSideChats(props.environmentId)",
        "(isSideChat && canDeleteSideChats)",
        "<CodyDeleteSideChatButton",
        "<CodyDeleteAllSideChats",
      ],
    ],
    [
      "../components/chat/useSideChat.ts",
      ["...(fromRunId === undefined ? {} : { runId: fromRunId })"],
    ],
    ["../lib/assistantTextSelection.ts", ["export function readAssistantText"]],
    [
      "../../../../packages/client-runtime/src/operations/commands.ts",
      [
        'input.runId === undefined ? { type: "latest_stable" } : { type: "run", runId: input.runId }',
      ],
    ],
    [
      "../components/CommandPalette.tsx",
      ["useCodySideChatPaletteItems(activeThread)", "actionItems.push(...codySideChatItems)"],
    ],
    [
      "../components/ChatView.tsx",
      [
        '"thread.sideChat": ({ event }) =>',
        // Fast worktree checkout prepares the base Cody's picker chose, which Send uses.
        "resolveWorktreeBaseBranch(activeThreadBranch, selectedWorktreeBaseRef),",
      ],
    ],
    [
      "../components/settings/ScheduledTasksSettings.tsx",
      ['from "../../cody/useThreadFamily"', "useThreadFamily(environmentId, task.threadId)"],
    ],
    [
      "../../../mobile/src/features/settings/SettingsScheduledTasksRouteScreen.tsx",
      [
        'from "../../cody/useThreadFamily"',
        "useThreadFamily(props.environmentId, props.threadId)",
        "<ScheduledTaskThreadLabel environmentId={environmentId} threadId={task.threadId} />",
      ],
    ],
    [
      "../components/chat/useDraftEnvironmentRouting.ts",
      [
        "const worktreeBase = draftWorktreeBase;",
        "refIsWorktreeBase(ref, branch)",
        "originalDraft.worktreeBaseRef ?? originalDraft.branch",
        "...worktreeBaseContext(branch),",
        "(await readWorktreeBase(projectRef, currentBase)) ?? worktreeBase(originalDraft)",
        "worktreeBaseContext(resolvedBase ?? base)",
        "draftWorktreeBase(originalDraft) !== null)",
        "latestDraft ? draftWorktreeBase(latestDraft) : null",
      ],
    ],
    [
      "../../../mobile/src/state/use-composer-drafts.ts",
      ["{ worktreeBaseRef: workspaceSelection.worktreeBaseRef }"],
    ],
    [
      "../../../mobile/src/features/threads/new-task-flow-provider.tsx",
      ["workspaceSelection: { ...workspaceSelection, branch: null, worktreeBaseRef: null },"],
    ],
    // Cody's builds have none of upstream's signing credentials, which nightlies require.
    [
      "../../../../.github/workflows/release-desktop.yml",
      ["inputs.desktop_update_repository != 'scouthr-ai/Cody' &&"],
    ],
  ] as const)("%s keeps Cody's lines", (path, lines) => {
    const text = source(path);
    for (const line of lines) expect(text).toContain(line);
  });
});

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { part, plural, useGT } from "gt-react";
import { MoreHorizontalIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { ThreadDetailsControl } from "../components/chat/ThreadDetailsControl";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../components/ui/menu";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { Spinner } from "../components/ui/spinner";
import { toastManager } from "../components/ui/toast";
import { useComposerDraftStore } from "../composerDraftStore";
import { useClientSettings } from "../hooks/useSettings";
import { releaseComposerDraftUploads } from "../lib/composerDraftUploads";
import { readLocalApi } from "../localApi";
import { useEnvironmentScope } from "../state/session";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { closeDeletedSideChatTab } from "./sideChats";

export interface SideChatRow {
  readonly threadId: ThreadId;
  readonly edge: { readonly status: string | null };
}

/** Whether this connection may delete side chats in thread details. */
export function useCanDeleteSideChats(environmentId: EnvironmentId): boolean {
  return useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
}

async function confirmDelete(lines: ReadonlyArray<string>): Promise<boolean> {
  const api = readLocalApi();
  if (!api) return false;
  const confirmed = await settlePromise(() =>
    api.dialogs.confirm(lines.join("\n"), { variant: "destructive" }),
  );
  return confirmed._tag === "Success" && confirmed.value;
}

/** Deletes side chats of `parentRef`, then closes their tabs and drops their drafts. */
function useDeleteSideChats(parentRef: ScopedThreadRef) {
  const gt = useGT();
  const deleteThread = useAtomCommand(threadEnvironment.delete, { reportFailure: false });
  const [deleting, setDeleting] = useState(false);

  const run = async (threadIds: ReadonlyArray<ThreadId>) => {
    setDeleting(true);
    const results = await Promise.all(
      threadIds.map(async (threadId) => ({
        threadId,
        result: await deleteThread({ environmentId: parentRef.environmentId, input: { threadId } }),
      })),
    );
    setDeleting(false);
    for (const { threadId, result } of results) {
      if (result._tag !== "Success") continue;
      const sideChatRef = scopeThreadRef(parentRef.environmentId, threadId);
      releaseComposerDraftUploads(sideChatRef);
      useComposerDraftStore.getState().clearDraftThread(sideChatRef);
      closeDeletedSideChatTab(parentRef, threadId);
    }
    const failures = results.flatMap(({ result }) =>
      result._tag === "Failure" && !isAtomCommandInterrupted(result) ? [result] : [],
    );
    const [first] = failures;
    if (first === undefined) return;
    const error = squashAtomCommandFailure(first);
    toastManager.add({
      type: "error",
      title:
        failures.length === 1
          ? gt`Could not delete the side chat`
          : gt`Could not delete ${{ count: failures.length }} side chats`,
      ...(error instanceof Error ? { description: error.message } : {}),
    });
  };

  return { deleting, run };
}

/** The trash button that shows over a side chat's row in thread details on hover. */
export function CodyDeleteSideChatButton(props: {
  readonly parentRef: ScopedThreadRef;
  readonly threadId: ThreadId;
  readonly title: string;
}) {
  const gt = useGT();
  const { deleting, run } = useDeleteSideChats(props.parentRef);
  const confirmThreadDelete = useClientSettings((settings) => settings.confirmThreadDelete);

  const deleteSideChat = async () => {
    if (deleting) return;
    if (
      confirmThreadDelete &&
      !(await confirmDelete([
        gt`Delete side chat "${{ title: props.title }}"?`,
        gt`This permanently clears its conversation history.`,
      ]))
    ) {
      return;
    }
    await run([props.threadId]);
  };

  return (
    <div className="pointer-events-none absolute right-1 top-1/2 -translate-y-1/2 opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100">
      <SharedTooltipTrigger
        render={
          <ThreadDetailsControl
            size="icon-xs"
            variant="ghost"
            part="icon"
            tone="destructive"
            aria-label={gt`Delete side chat ${{ title: props.title }}`}
            disabled={deleting}
            onClick={() => void deleteSideChat()}
          />
        }
        label={gt`Delete side chat`}
        side="left"
      >
        {deleting ? (
          <Spinner aria-hidden size="xs" />
        ) : (
          <Trash2Icon aria-hidden className="size-3" />
        )}
      </SharedTooltipTrigger>
    </div>
  );
}

/** The side chats heading's menu in thread details, which deletes them all. */
export function CodyDeleteAllSideChats(props: {
  readonly parentRef: ScopedThreadRef;
  readonly sideChats: ReadonlyArray<SideChatRow>;
}) {
  const gt = useGT();
  const { deleting, run } = useDeleteSideChats(props.parentRef);
  const count = props.sideChats.length;

  const deleteAll = async () => {
    if (deleting || count === 0) return;
    const running = props.sideChats.filter(({ edge }) => edge.status === "running").length;
    const confirmed = await confirmDelete([
      gt`${plural(
        { count },
        { one: part`Delete ${{ count }} side chat?`, other: part`Delete ${{ count }} side chats?` },
      )}`,
      gt`${plural(
        { count },
        {
          one: "This permanently clears its conversation history.",
          other: "This permanently clears their conversation history.",
        },
      )}`,
      ...(running > 0
        ? [
            gt`${plural(
              { running },
              {
                one: part`${{ running }} is still running and will stop.`,
                other: part`${{ running }} are still running and will stop.`,
              },
            )}`,
          ]
        : []),
    ]);
    if (confirmed) await run(props.sideChats.map(({ threadId }) => threadId));
  };

  return (
    <Menu>
      <MenuTrigger
        render={
          <ThreadDetailsControl
            size="icon-xs"
            variant="ghost"
            part="icon"
            aria-label={gt`Side chat actions`}
            disabled={deleting}
          />
        }
      >
        {deleting ? <Spinner aria-hidden size="xs" /> : <MoreHorizontalIcon className="size-3.5" />}
      </MenuTrigger>
      <MenuPopup align="end" className="min-w-48 max-w-(--available-width)">
        <MenuItem variant="destructive" onClick={() => void deleteAll()}>
          <Trash2Icon className="size-3.5" />
          {gt`Delete all side chats`}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
}

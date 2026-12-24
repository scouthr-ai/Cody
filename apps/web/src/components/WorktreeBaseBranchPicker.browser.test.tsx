import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { VcsRef } from "@t3tools/contracts/git";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const mocks = vi.hoisted(() => ({
  resolvedQueries: new Set<string>(),
  refreshLocalStatus: vi.fn(),
}));
const statusAtom = Atom.make<AsyncResult.AsyncResult<unknown, never>>(
  AsyncResult.initial(true),
).pipe(Atom.keepAlive);

vi.mock("../state/vcs", async (original) => {
  const actual = await original<typeof import("../state/vcs")>();
  return {
    ...actual,
    vcsEnvironment: { ...actual.vcsEnvironment, status: () => statusAtom },
  };
});

vi.mock(import("../state/use-atom-command"), () => ({
  useAtomCommand: () => mocks.refreshLocalStatus,
}));

const REFS: VcsRef[] = ["develop", "main", "origin/main", "origin/feature/main-nav"].map(
  (name) => ({ name, current: false, isDefault: false, worktreePath: null }),
);

// Like the real hook, a pending query keeps showing the last answered query's refs.
vi.mock(import("../state/queries"), async (original) => ({
  ...(await original()),
  usePaginatedBranches: (target) => {
    const query = target.query ?? "";
    const resolved = mocks.resolvedQueries.has(query);
    const shownQuery = resolved ? query : [...mocks.resolvedQueries].at(-1);
    const refs =
      shownQuery === undefined ? [] : REFS.filter((ref) => ref.name.includes(shownQuery));
    return {
      data:
        shownQuery === undefined
          ? null
          : {
              refs,
              isRepo: true,
              hasPrimaryRemote: true,
              nextCursor: null,
              totalCount: refs.length,
            },
      refs,
      error: null,
      isPending: !resolved,
      isLoadingFirstPage: !resolved,
      isFetchingNextPage: false,
      refresh: () => {},
      loadNext: () => {},
    };
  },
}));

import "~/index.css";
import { render } from "../../test/render";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { WorktreeBaseBranchPicker } from "./WorktreeBaseBranchPicker";

function setup() {
  mocks.resolvedQueries = new Set([""]);
  mocks.refreshLocalStatus.mockReset();
  appAtomRegistry.set(statusAtom, AsyncResult.initial(true));
}

describe("WorktreeBaseBranchPicker", () => {
  it.each([
    // Cody's picker reports full refs so a local `origin/main` stays apart from the remote ref.
    { keys: "{Enter}", selected: "main", ref: "refs/heads/main" },
    { keys: "{ArrowDown}{Enter}", selected: "origin/main", ref: "refs/heads/origin/main" },
  ])(
    "$keys selects $selected when each keystroke's results arrive before the next",
    async ({ keys, ref }) => {
      setup();
      const onValueChange = vi.fn();
      const picker = () => (
        <WorktreeBaseBranchPicker
          environmentId={EnvironmentId.make("primary")}
          cwd="/repo"
          value=""
          onValueChange={onValueChange}
          startFromOrigin={false}
          onStartFromOriginChange={() => {}}
        />
      );
      await using screen = await render(picker());

      await userEvent.click(screen.getByRole("combobox"));
      let query = "";
      for (const char of "main") {
        await userEvent.type(page.getByPlaceholder("Search refs..."), char);
        query += char;
        mocks.resolvedQueries.add(query);
        await screen.rerender(picker());
      }

      await expect
        .element(page.getByRole("option", { name: "main", exact: true }))
        .toHaveAttribute("data-highlighted");
      await userEvent.keyboard(keys);
      expect(onValueChange).toHaveBeenCalledExactlyOnceWith(ref);
    },
  );

  it("does not offer a non-matching retained ref while a search is pending", async () => {
    setup();
    const onValueChange = vi.fn();
    const picker = () => (
      <WorktreeBaseBranchPicker
        environmentId={EnvironmentId.make("primary")}
        cwd="/repo"
        value=""
        onValueChange={onValueChange}
        startFromOrigin={false}
        onStartFromOriginChange={() => {}}
      />
    );
    await using screen = await render(picker());
    await userEvent.click(screen.getByRole("combobox"));
    await expect.element(page.getByRole("option", { name: "develop" })).toBeInTheDocument();

    await userEvent.type(page.getByPlaceholder("Search refs..."), "main");
    await screen.rerender(picker());

    await expect.element(page.getByRole("option", { name: "develop" })).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("option", { name: "main", exact: true }))
      .toHaveAttribute("data-highlighted");
    await userEvent.keyboard("{Enter}");
    expect(onValueChange).toHaveBeenCalledExactlyOnceWith("main");
  });
});

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import type { DesktopUpdateStatusReport } from "@t3tools/contracts/resourceTelemetry";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as DesktopAppUpdate from "../desktopUpdate/DesktopAppUpdate.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DesktopControlRelay from "./desktopControlRelay.ts";

const TOKEN = "desktop-bootstrap-token";

// What the Windows desktop app passes a WSL backend: no fds, the relay instead.
const wslBackend = {
  mode: "desktop",
  desktopBootstrapToken: TOKEN,
  desktopTelemetryFd: undefined,
  desktopTelemetryControlFd: undefined,
  desktopAppUpdate: true,
  desktopControlRelay: true,
} satisfies Partial<ServerConfig.ServerConfig["Service"]>;

const configLayer = (overrides: Partial<ServerConfig.ServerConfig["Service"]>) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return { ...config, ...overrides } satisfies ServerConfig.ServerConfig["Service"];
    }),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "cody-control-relay-test-" })),
    Layer.provide(NodeServices.layer),
  );

const state = (overrides: Partial<DesktopUpdateState> = {}): DesktopUpdateState => ({
  enabled: true,
  status: "idle",
  channel: "latest",
  currentVersion: "1.2.3",
  hostArch: "x64",
  appArch: "x64",
  runningUnderArm64Translation: false,
  availableVersion: null,
  downloadedVersion: null,
  releaseNotes: [],
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
  omittedReleaseCount: 0,
  ...overrides,
});

const report = (
  requestId: string,
  outcome: DesktopUpdateStatusReport["outcome"],
  overrides: Partial<DesktopUpdateState> = {},
): DesktopUpdateStatusReport => ({
  version: 1,
  type: "desktopUpdateStatus",
  requestId,
  ...(outcome === undefined ? {} : { outcome }),
  state: state(overrides),
});

/** The same relay feeds upstream's receiver and DesktopAppUpdate, as in server.ts. */
const wslUpdateLayer = (() => {
  const config = configLayer(wslBackend);
  const relay = DesktopControlRelay.layer.pipe(Layer.provide(config));
  const receiver = DesktopControlRelay.layerReceiver.pipe(
    Layer.provide(relay),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(config),
  );
  return Layer.mergeAll(
    relay,
    DesktopAppUpdate.layer.pipe(Layer.provide(receiver), Layer.provide(config)),
  ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
})();

describe("Cody's desktop control relay", () => {
  it.layer(wslUpdateLayer)("on a WSL backend", (it) => {
    it.effect("carries a remote update's request, report and commit through the relay", () =>
      Effect.gen(function* () {
        const relay = yield* DesktopControlRelay.DesktopControlRelay;
        const appUpdate = yield* DesktopAppUpdate.DesktopAppUpdate;
        assert.isTrue(relay.enabled);
        assert.isTrue(appUpdate.available);

        // A remote update names its target, so the desktop installs only that build.
        const run = yield* appUpdate
          .run(() => Effect.void, { targetVersion: "1.2.4" })
          .pipe(Effect.forkChild);
        const requested = yield* relay.poll(0);
        const request = requested.messages[0];
        assert.strictEqual(request?.type, "requestDesktopUpdate");
        if (request?.type !== "requestDesktopUpdate") return;
        assert.strictEqual(request.targetVersion, "1.2.4");
        assert.isUndefined(request.channel);
        yield* relay.report(
          report(request.requestId, "ready-to-install", {
            status: "downloaded",
            downloadedVersion: "1.2.4",
          }),
        );
        const prepared = yield* Fiber.join(run);
        assert.strictEqual(prepared.targetVersion, "1.2.4");
        assert.strictEqual(prepared.method, "desktop-app");

        const commit = yield* appUpdate
          .commit(prepared.desktopUpdateToken ?? request.requestId)
          .pipe(Effect.flip, Effect.forkChild);
        const committed = yield* relay.poll(requested.cursor);
        assert.deepStrictEqual(committed.messages, [
          { version: 1, type: "commitDesktopUpdate", requestId: request.requestId },
        ]);
        yield* relay.report({
          ...report(request.requestId, "failed"),
          reason: "Install failed on purpose.",
        });
        assert.strictEqual((yield* Fiber.join(commit)).reason, "Install failed on purpose.");
      }),
    );
  });

  it.effect("a stale cursor still gets the first message sent while it waits", () =>
    Effect.gen(function* () {
      const relay = yield* DesktopControlRelay.DesktopControlRelay.pipe(
        Effect.provide(DesktopControlRelay.layer.pipe(Layer.provide(configLayer(wslBackend)))),
      );
      // The desktop's cursor came from a server that has since restarted with an empty queue.
      const waiting = yield* relay.poll(1).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* relay.send({ version: 1, type: "cancelDesktopUpdate", requestId: "request-1" });
      assert.deepStrictEqual(yield* Fiber.join(waiting), {
        cursor: 1,
        messages: [{ version: 1, type: "cancelDesktopUpdate", requestId: "request-1" }],
      });
    }),
  );

  it.live("serves the queue and takes reports only with the launch's bootstrap token", () =>
    Effect.gen(function* () {
      const services = yield* Layer.build(
        Layer.mergeAll(
          configLayer(wslBackend),
          DesktopControlRelay.layer.pipe(Layer.provide(configLayer(wslBackend))),
        ),
      );
      const relay = yield* DesktopControlRelay.DesktopControlRelay.pipe(Effect.provide(services));
      yield* relay.send({ version: 1, type: "cancelDesktopUpdate", requestId: "request-1" });
      const reports = yield* relay.desktopUpdates;

      const web = HttpRouter.toWebHandler(
        DesktopControlRelay.routeLayer.pipe(
          Layer.provide(Layer.succeed(DesktopControlRelay.DesktopControlRelay, relay)),
        ),
        { disableLogger: true },
      );
      yield* Effect.addFinalizer(() => Effect.promise(() => web.dispose()));
      const call = (path: string, init: RequestInit = {}, token = TOKEN) =>
        Effect.promise(() =>
          web.handler(
            new Request(`http://127.0.0.1${path}`, {
              ...init,
              headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            }),
            services,
          ),
        );

      const refused = yield* call(`${DesktopControlRelay.DESKTOP_CONTROL_PATH}?after=0`, {}, "x");
      assert.strictEqual(refused.status, 404);
      const polled = yield* call(`${DesktopControlRelay.DESKTOP_CONTROL_PATH}?after=0`);
      assert.deepStrictEqual(yield* Effect.promise(() => polled.json()), {
        cursor: 1,
        messages: [{ version: 1, type: "cancelDesktopUpdate", requestId: "request-1" }],
      });

      const malformed = yield* call(DesktopControlRelay.DESKTOP_UPDATE_STATUS_PATH, {
        method: "POST",
        body: JSON.stringify({ type: "desktopUpdateStatus" }),
      });
      assert.strictEqual(malformed.status, 400);
      const posted = yield* call(DesktopControlRelay.DESKTOP_UPDATE_STATUS_PATH, {
        method: "POST",
        body: JSON.stringify(report("request-1", "up-to-date")),
      });
      assert.strictEqual(posted.status, 204);
      const received = yield* reports.changes.pipe(Stream.runHead);
      assert.strictEqual(received._tag === "Some" ? received.value.outcome : null, "up-to-date");
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { name: "a WSL backend", overrides: wslBackend, advertised: true },
    {
      name: "a WSL backend from a desktop without the relay",
      overrides: { ...wslBackend, desktopControlRelay: undefined },
      advertised: undefined,
    },
  ])("lets remote clients update $name: $advertised", ({ overrides, advertised }) =>
    Effect.gen(function* () {
      const descriptor = yield* ServerEnvironment.ServerEnvironment.pipe(
        Effect.flatMap((environment) => environment.getDescriptor),
        Effect.provide(
          ServerEnvironment.layer.pipe(
            Layer.provide(ServerSecretStore.layer),
            Layer.provide(ServerSettings.layerTest()),
            Layer.provide(configLayer(overrides)),
          ),
        ),
        Effect.provideService(HostProcess.Environment, {}),
      );
      assert.strictEqual(descriptor.capabilities.serverSelfUpdate, "desktop-managed");
      assert.strictEqual(descriptor.capabilities.desktopAppUpdate, advertised);
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

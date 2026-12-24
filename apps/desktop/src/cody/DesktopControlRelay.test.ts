import { assert, describe, it } from "@effect/vitest";
import type {
  DesktopTelemetryControlMessage,
  DesktopUpdateStatusReport,
} from "@t3tools/contracts/resourceTelemetry";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Duration from "effect/Duration";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Sink from "effect/Sink";
import * as TestClock from "effect/testing/TestClock";
import * as NetService from "@t3tools/shared/Net";
import * as UrlParams from "effect/http/UrlParams";

import * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import {
  DESKTOP_CONTROL_PATH,
  DESKTOP_UPDATE_STATUS_PATH,
  runDesktopControlRelay,
} from "./DesktopControlRelay.ts";

const TOKEN = "desktop-bootstrap-token";

const report: DesktopUpdateStatusReport = {
  version: 1,
  type: "desktopUpdateStatus",
  requestId: "request-1",
  outcome: "up-to-date",
  state: {
    enabled: true,
    status: "up-to-date",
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
  },
};

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

describe("Cody's desktop control relay", () => {
  it.effect("forwards a WSL backend's update requests and posts update reports back", () =>
    Effect.gen(function* () {
      const handled = yield* Ref.make<ReadonlyArray<DesktopTelemetryControlMessage>>([]);
      const posted = yield* Deferred.make<{ readonly auth: string; readonly body: unknown }>();
      const polls = yield* Ref.make<ReadonlyArray<string>>([]);
      const polledAgain = yield* Deferred.make<void>();
      const layerHttpClient = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.gen(function* () {
            const url = new URL(request.url);
            const auth = request.headers.authorization ?? "";
            if (url.pathname === DESKTOP_UPDATE_STATUS_PATH) {
              const body =
                request.body._tag === "Uint8Array"
                  ? JSON.parse(new TextDecoder().decode(request.body.body))
                  : null;
              yield* Deferred.succeed(posted, { auth, body });
              return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }));
            }
            assert.strictEqual(url.pathname, DESKTOP_CONTROL_PATH);
            assert.strictEqual(auth, `Bearer ${TOKEN}`);
            const seen = yield* Ref.getAndUpdate(polls, (all) => [
              ...all,
              Option.getOrElse(UrlParams.getFirst(request.urlParams, "after"), () => ""),
            ]);
            if (seen.length > 0) {
              yield* Deferred.succeed(polledAgain, undefined);
              return yield* Effect.never;
            }
            return HttpClientResponse.fromWeb(
              request,
              json({
                cursor: 2,
                messages: [
                  { version: 1, type: "revealItemInFolder", path: "/etc/passwd" },
                  { version: 1, type: "requestDesktopUpdate", requestId: "request-1" },
                ],
              }),
            );
          }),
        ),
      );
      const encoder = new TextEncoder();
      const fiber = yield* runDesktopControlRelay({
        httpBaseUrl: new URL("http://127.0.0.1:3773"),
        token: TOKEN,
        telemetry: Stream.make(
          encoder.encode(`${JSON.stringify({ version: 1, type: "desktopTelemetryHello" })}\n`),
          encoder.encode(`${JSON.stringify(report)}\n`),
        ),
        handleControl: (message) => Ref.update(handled, (all) => [...all, message]),
      }).pipe(Effect.provide(layerHttpClient), Effect.scoped, Effect.forkChild);

      const sent = yield* Deferred.await(posted);
      assert.strictEqual(sent.auth, `Bearer ${TOKEN}`);
      assert.deepStrictEqual(sent.body, report);
      // The next poll starts only after the previous batch was handled.
      yield* Deferred.await(polledAgain);
      assert.deepStrictEqual(yield* Ref.get(handled), [
        { version: 1, type: "requestDesktopUpdate", requestId: "request-1" },
      ]);
      assert.deepStrictEqual(yield* Ref.get(polls), ["0", "2"]);
      yield* Fiber.interrupt(fiber);
    }),
  );

  it.effect("keeps posting an update report until the backend accepts it", () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0);
      const posted = yield* Deferred.make<unknown>();
      const layerHttpClient = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.gen(function* () {
            if (new URL(request.url).pathname !== DESKTOP_UPDATE_STATUS_PATH) {
              return yield* Effect.never;
            }
            // Longer than the old five retries: WSL's HTTP path was down for a while.
            if ((yield* Ref.updateAndGet(attempts, (count) => count + 1)) <= 10) {
              return HttpClientResponse.fromWeb(request, new Response(null, { status: 503 }));
            }
            yield* Deferred.succeed(
              posted,
              request.body._tag === "Uint8Array"
                ? JSON.parse(new TextDecoder().decode(request.body.body))
                : null,
            );
            return HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }));
          }),
        ),
      );
      const fiber = yield* runDesktopControlRelay({
        httpBaseUrl: new URL("http://127.0.0.1:3773"),
        token: TOKEN,
        telemetry: Stream.make(new TextEncoder().encode(`${JSON.stringify(report)}\n`)),
        handleControl: () => Effect.void,
      }).pipe(Effect.provide(layerHttpClient), Effect.forkChild);
      yield* TestClock.adjust(Duration.minutes(1));
      assert.deepStrictEqual(yield* Deferred.await(posted), report);
      yield* Fiber.interrupt(fiber);
    }),
  );

  it.effect("a WSL backend's relay sends the bootstrap token only after its launch proof", () =>
    Effect.gen(function* () {
      const answersAsLaunch = yield* Ref.make(false);
      const authorized = yield* Ref.make<ReadonlyArray<string>>([]);
      const polling = yield* Deferred.make<void>();
      const pollStopped = yield* Deferred.make<void>();
      const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const layerHttpClient = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.gen(function* () {
            const url = new URL(request.url);
            if (request.headers.authorization !== undefined) {
              yield* Ref.update(authorized, (all) => [
                ...all,
                `${url.pathname} ${request.headers.authorization}`,
              ]);
            }
            if (url.pathname === DESKTOP_CONTROL_PATH) {
              yield* Deferred.succeed(polling, undefined);
              return yield* Effect.never.pipe(
                Effect.onInterrupt(() => Deferred.succeed(pollStopped, undefined)),
              );
            }
            const proof = (yield* Ref.get(answersAsLaunch)) ? "current launch" : "{}";
            return HttpClientResponse.fromWeb(request, new Response(proof, { status: 200 }));
          }),
        ),
      );
      const exitCode = Deferred.await(exit);
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(123),
            stdout: Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            exitCode,
            exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
            isRunning: Effect.succeed(true),
            kill: () => Effect.void,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          }),
        ),
      );
      const backend = yield* DesktopBackendManager.runBackendProcess({
        executablePath: "wsl.exe",
        args: [],
        entryPath: "/server/bin.mjs",
        cwd: "/server",
        env: {},
        bootstrap: {
          mode: "desktop",
          noBrowser: true,
          port: 3773,
          t3Home: "~/.cody",
          host: "0.0.0.0",
          desktopBootstrapToken: TOKEN,
          tailscaleServeEnabled: false,
          tailscaleServePort: 443,
          desktopAppUpdate: true,
          desktopControlRelay: true,
        },
        bootstrapDelivery: "stdin",
        extendEnv: true,
        httpBaseUrl: new URL("http://127.0.0.1:3773"),
        captureOutput: false,
        preflightFailure: Option.none(),
        readinessProbe: Effect.succeed({
          path: "/launch-proof",
          accept: (body: string) => Effect.succeed(body === "current launch"),
        }),
        desktopTelemetryStream: Stream.empty,
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            layerHttpClient,
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            NetService.layer,
          ),
        ),
        Effect.forkChild,
      );

      // Another listener on the port cannot pass the proof, so it never sees the token.
      yield* TestClock.adjust(Duration.seconds(5));
      assert.deepStrictEqual(yield* Ref.get(authorized), []);

      yield* Ref.set(answersAsLaunch, true);
      yield* TestClock.adjust(Duration.seconds(1));
      yield* Deferred.await(polling);
      assert.deepStrictEqual(yield* Ref.get(authorized), [
        `${DESKTOP_CONTROL_PATH} Bearer ${TOKEN}`,
      ]);

      yield* Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0));
      yield* Fiber.join(backend);
      assert.isTrue(yield* Deferred.isDone(pollStopped));
    }),
  );
});

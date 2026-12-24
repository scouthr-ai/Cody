import {
  DesktopHostTelemetryMessage,
  DesktopTelemetryControlMessage,
  DesktopUpdateStatusReport,
  type DesktopTelemetryControlMessage as ControlMessage,
} from "@t3tools/contracts/resourceTelemetry";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as DesktopObservability from "../app/DesktopObservability.ts";

const { logInfo } = DesktopObservability.makeComponentLogger("desktop-control-relay");

/** Served by a WSL backend; see apps/server/src/cody/desktopControlRelay.ts. */
export const DESKTOP_CONTROL_PATH = "/api/desktop/control";
export const DESKTOP_UPDATE_STATUS_PATH = "/api/desktop/update-status";

/** The backend answers within 25 seconds even when it has nothing to send. */
const POLL_TIMEOUT = Duration.seconds(40);
const RETRY_DELAY = Duration.seconds(2);
const REPORT_TIMEOUT = Duration.seconds(10);
/** How long the desktop keeps a prepared update for its requester. */
const REPORT_RETRY_WINDOW = Duration.minutes(5);
/** Only update requests cross the relay; the rest of the control channel stays fd-only. */
const RELAYED_TYPES: ReadonlySet<ControlMessage["type"]> = new Set([
  "requestDesktopUpdate",
  "commitDesktopUpdate",
  "cancelDesktopUpdate",
]);

const decodeRelayed = HttpClientResponse.schemaBodyJson(
  Schema.Struct({
    cursor: Schema.Number,
    messages: Schema.Array(DesktopTelemetryControlMessage),
  }),
);
const decodeTelemetryLine = Schema.decodeUnknownEffect(
  Schema.fromJsonString(DesktopHostTelemetryMessage),
);
const encodeReport = Schema.encodeEffect(DesktopUpdateStatusReport);

/**
 * wsl.exe passes no extra file descriptors, so a WSL backend cannot use the
 * desktop control fd. This fetches its update requests over HTTP and posts the
 * desktop's update reports back, so a remote client can update this machine.
 * Authenticated with the launch's bootstrap token.
 */
export const runDesktopControlRelay = Effect.fn("desktop.controlRelay.run")(function* (input: {
  readonly httpBaseUrl: URL;
  readonly token: string;
  /** The desktop telemetry lines a backend with fds would read; update reports are forwarded. */
  readonly telemetry: Stream.Stream<Uint8Array>;
  readonly handleControl: (message: ControlMessage) => Effect.Effect<void>;
}) {
  const http = yield* HttpClient.HttpClient;
  const headers = { authorization: `Bearer ${input.token}` };

  // A lost ready-to-install or failed report would leave the remote client waiting, so each report
  // is retried until it lands or the desktop's prepared update has expired.
  const postReport = (report: DesktopUpdateStatusReport) =>
    encodeReport(report).pipe(
      Effect.flatMap((body) =>
        http.post(new URL(DESKTOP_UPDATE_STATUS_PATH, input.httpBaseUrl), {
          headers,
          body: HttpBody.jsonUnsafe(body),
        }),
      ),
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.timeout(REPORT_TIMEOUT),
      Effect.retry({ schedule: Schedule.spaced(RETRY_DELAY) }),
      Effect.timeout(REPORT_RETRY_WINDOW),
      Effect.ignore,
    );
  const reports = yield* Queue.unbounded<DesktopUpdateStatusReport>();
  yield* Queue.take(reports).pipe(Effect.flatMap(postReport), Effect.forever, Effect.forkScoped);
  yield* input.telemetry.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    // Resource snapshots arrive every few seconds; skip decoding them.
    Stream.filter((line) => line.includes('"desktopUpdateStatus"')),
    Stream.runForEach((line) =>
      decodeTelemetryLine(line).pipe(
        Effect.flatMap((message) =>
          message.type === "desktopUpdateStatus" ? Queue.offer(reports, message) : Effect.void,
        ),
        Effect.ignore,
      ),
    ),
    Effect.forkScoped,
  );

  const cursor = yield* Ref.make(0);
  const connected = yield* Ref.make(false);
  const pollOnce = Effect.gen(function* () {
    const relayed = yield* http
      .get(new URL(DESKTOP_CONTROL_PATH, input.httpBaseUrl), {
        headers,
        urlParams: { after: String(yield* Ref.get(cursor)) },
      })
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(decodeRelayed),
        Effect.timeout(POLL_TIMEOUT),
      );
    if (!(yield* Ref.getAndSet(connected, true))) {
      yield* logInfo("relaying update requests from the backend", {
        httpBaseUrl: input.httpBaseUrl.href,
      });
    }
    yield* Ref.set(cursor, relayed.cursor);
    for (const message of relayed.messages) {
      if (RELAYED_TYPES.has(message.type)) yield* input.handleControl(message);
    }
  });
  // A backend that is still starting or restarting refuses; ask again shortly.
  return yield* pollOnce.pipe(
    Effect.catch(() => Effect.sleep(RETRY_DELAY)),
    Effect.forever,
  );
}, Effect.scoped);

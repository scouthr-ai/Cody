import {
  DesktopTelemetryControlMessage,
  DesktopUpdateStatusReport,
  type DesktopTelemetryControlMessage as ControlMessage,
} from "@t3tools/contracts/resourceTelemetry";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as ServerConfig from "../config.ts";
import { usesDesktopControlRelay } from "./desktopControl.ts";
import { bearerMatches } from "../desktopUpdate/DesktopAgentActivity.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import { requestUrl } from "../requestUrl.ts";

export const DESKTOP_CONTROL_PATH = "/api/desktop/control";
export const DESKTOP_UPDATE_STATUS_PATH = "/api/desktop/update-status";

/** The desktop asks again right after each answer, so an empty answer only bounds the wait. */
const POLL_WAIT = Duration.seconds(25);
/** A request nobody fetched in this long belongs to an update attempt that has moved on. */
const MESSAGE_TTL = Duration.minutes(2);

export interface RelayedMessages {
  readonly cursor: number;
  readonly messages: ReadonlyArray<ControlMessage>;
}

interface Entry {
  readonly sequence: number;
  readonly sentAtMs: number;
  readonly message: ControlMessage;
}

export class DesktopControlRelay extends Context.Service<
  DesktopControlRelay,
  {
    readonly enabled: boolean;
    readonly send: (message: ControlMessage) => Effect.Effect<void>;
    /** Messages after `cursor`, waiting up to POLL_WAIT for one. */
    readonly poll: (cursor: number) => Effect.Effect<RelayedMessages>;
    readonly report: (report: DesktopUpdateStatusReport) => Effect.Effect<void>;
    readonly desktopUpdates: Effect.Effect<
      {
        readonly latest: Option.Option<DesktopUpdateStatusReport>;
        readonly changes: Stream.Stream<DesktopUpdateStatusReport>;
      },
      never,
      Scope.Scope
    >;
  }
>()("t3/cody/desktopControlRelay") {}

export const make = Effect.fn("cody.desktopControlRelay.make")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const queue = yield* SubscriptionRef.make<{
    readonly sequence: number;
    readonly entries: ReadonlyArray<Entry>;
  }>({ sequence: 0, entries: [] });
  const latestReport = yield* Ref.make(Option.none<DesktopUpdateStatusReport>());
  const reports = yield* PubSub.sliding<DesktopUpdateStatusReport>(16);
  const fresh = (entries: ReadonlyArray<Entry>, nowMs: number) =>
    entries.filter((entry) => nowMs - entry.sentAtMs < Duration.toMillis(MESSAGE_TTL));

  const send = Effect.fn("DesktopControlRelay.send")(function* (message: ControlMessage) {
    const nowMs = yield* Clock.currentTimeMillis;
    yield* SubscriptionRef.update(queue, (state) => ({
      sequence: state.sequence + 1,
      entries: [
        ...fresh(state.entries, nowMs),
        { sequence: state.sequence + 1, sentAtMs: nowMs, message },
      ],
    }));
  });

  const poll = Effect.fn("DesktopControlRelay.poll")(function* (cursor: number) {
    // A cursor past the queue came from another server process; start from the beginning.
    const after = cursor > (yield* SubscriptionRef.get(queue)).sequence ? 0 : cursor;
    const answer = (state: { readonly sequence: number; readonly entries: ReadonlyArray<Entry> }) =>
      Effect.map(Clock.currentTimeMillis, (nowMs) => {
        const messages = fresh(state.entries, nowMs).filter((entry) => entry.sequence > after);
        return { cursor: state.sequence, messages: messages.map((entry) => entry.message) };
      });
    const found = yield* SubscriptionRef.changes(queue).pipe(
      Stream.mapEffect(answer),
      Stream.filter((relayed) => relayed.messages.length > 0),
      Stream.runHead,
      Effect.timeoutOption(POLL_WAIT),
      Effect.map(Option.flatten),
    );
    return Option.isSome(found) ? found.value : yield* answer(yield* SubscriptionRef.get(queue));
  });

  const report = Effect.fn("DesktopControlRelay.report")(function* (
    value: DesktopUpdateStatusReport,
  ) {
    yield* Ref.set(latestReport, Option.some(value));
    yield* PubSub.publish(reports, value);
  });

  return DesktopControlRelay.of({
    enabled: usesDesktopControlRelay(config),
    send,
    poll,
    report,
    desktopUpdates: Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(reports);
      return {
        latest: yield* Ref.get(latestReport),
        changes: Stream.fromSubscription(subscription),
      };
    }),
  });
});

export const layer = Layer.effect(DesktopControlRelay, make());

/**
 * Upstream's receiver writes update requests to the control fd and reads reports from the
 * telemetry fd. Without them, the relay carries both, so remote clients can update this machine.
 */
export const layerReceiver = Layer.effect(
  DesktopTelemetryReceiver.DesktopTelemetryReceiver,
  Effect.gen(function* () {
    const receiver = yield* DesktopTelemetryReceiver.make();
    const relay = yield* DesktopControlRelay;
    if (!relay.enabled) return receiver;
    return DesktopTelemetryReceiver.DesktopTelemetryReceiver.of({
      ...receiver,
      requestDesktopUpdate: Effect.fn("DesktopControlRelay.requestDesktopUpdate")(
        function (requestId, target) {
          return relay.send({
            version: 1,
            type: "requestDesktopUpdate",
            requestId,
            ...target,
          });
        },
      ),
      commitDesktopUpdate: Effect.fn("DesktopControlRelay.commitDesktopUpdate")(
        function (requestId) {
          return relay.send({ version: 1, type: "commitDesktopUpdate", requestId });
        },
      ),
      cancelDesktopUpdate: Effect.fn("DesktopControlRelay.cancelDesktopUpdate")(
        function (requestId) {
          return relay.send({ version: 1, type: "cancelDesktopUpdate", requestId });
        },
      ),
      desktopUpdates: relay.desktopUpdates,
    });
  }),
);

const encodeRelayed = Schema.encodeEffect(
  Schema.Struct({
    cursor: Schema.Number,
    messages: Schema.Array(DesktopTelemetryControlMessage),
  }),
);
const decodeReport = Schema.decodeUnknownEffect(DesktopUpdateStatusReport);

/** Only the desktop app holding this launch's bootstrap token may use the relay. */
const authorized = Effect.fn("DesktopControlRelay.authorized")(function* (
  relay: DesktopControlRelay["Service"],
) {
  const config = yield* ServerConfig.ServerConfig;
  const token = config.desktopBootstrapToken;
  if (!relay.enabled || token === undefined) return false;
  const request = yield* HttpServerRequest.HttpServerRequest;
  return bearerMatches(request.headers.authorization, token);
});

const notFound = HttpServerResponse.text("Not Found", { status: 404 });

// Built from the relay instance so the receiver and these routes share one queue.
export const routeLayer = Layer.unwrap(
  Effect.gen(function* () {
    const relay = yield* DesktopControlRelay;
    return Layer.mergeAll(
      HttpRouter.add(
        "GET",
        DESKTOP_CONTROL_PATH,
        Effect.gen(function* () {
          if (!(yield* authorized(relay))) return notFound;
          const request = yield* HttpServerRequest.HttpServerRequest;
          const after = Number(
            Option.getOrUndefined(requestUrl(request))?.searchParams.get("after") ?? 0,
          );
          const relayed = yield* relay.poll(Number.isSafeInteger(after) && after > 0 ? after : 0);
          return yield* encodeRelayed(relayed).pipe(
            Effect.map((body) => HttpServerResponse.jsonUnsafe(body)),
            Effect.orDie,
          );
        }),
      ),
      HttpRouter.add(
        "POST",
        DESKTOP_UPDATE_STATUS_PATH,
        Effect.gen(function* () {
          if (!(yield* authorized(relay))) return notFound;
          const request = yield* HttpServerRequest.HttpServerRequest;
          return yield* request.json.pipe(
            Effect.flatMap(decodeReport),
            Effect.flatMap(relay.report),
            Effect.as(HttpServerResponse.empty({ status: 204 })),
            Effect.orElseSucceed(() => HttpServerResponse.text("Bad Request", { status: 400 })),
          );
        }),
      ),
    );
  }),
);

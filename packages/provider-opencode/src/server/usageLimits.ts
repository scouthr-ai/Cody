import * as NodeSqlite from "node:sqlite";

import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Hex from "effect/encoding/Hex";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@t3tools/provider-core/server/usageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";

const AuthFile = Schema.Struct({
  "opencode-go": Schema.optionalKey(Schema.Unknown),
  "github-copilot": Schema.optionalKey(Schema.Unknown),
});
const ApiAuth = Schema.Struct({ type: Schema.Literal("api"), key: Schema.String });
// OpenCode's Copilot plugin stores the GitHub OAuth token as `refresh`, and a
// normalized domain in `enterpriseUrl` for GitHub Enterprise (ghe.com) logins.
const CopilotAuth = Schema.Struct({
  type: Schema.Literal("oauth"),
  refresh: Schema.String,
  enterpriseUrl: Schema.optionalKey(Schema.String),
});
const decodeAuthFile = Schema.decodeEffect(Schema.fromJsonString(AuthFile));
const decodeApiAuth = Schema.decodeUnknownOption(ApiAuth);
const decodeCopilotAuth = Schema.decodeUnknownOption(CopilotAuth);
// OpenCode 2's database tags a stored key "key"; auth.json tags it "api".
const StoredKey = Schema.Struct({
  type: Schema.Literal("key"),
  key: Schema.String,
  metadata: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ server: Schema.optionalKey(Schema.Unknown) })),
  ),
});
const decodeStoredKey = Schema.decodeOption(Schema.fromJsonString(StoredKey));
// OpenCode 2 keeps Copilot logins only in its database, with a GHE domain in `metadata`.
const StoredCopilotAuth = Schema.Struct({
  type: Schema.Literal("oauth"),
  refresh: Schema.String,
  metadata: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ enterpriseUrl: Schema.optionalKey(Schema.String) })),
  ),
});
const decodeStoredCopilotAuth = Schema.decodeOption(Schema.fromJsonString(StoredCopilotAuth));
const UsageWindow = Schema.Struct({
  percent: Schema.Finite,
  resetsAt: Schema.DateTimeUtcFromString,
});
const UsageResponse = Schema.Struct({
  usage: Schema.Struct({ rolling: UsageWindow, weekly: UsageWindow, monthly: UsageWindow }),
});

// Select before decoding so an OAuth or self-hosted connection cannot fall
// through to another stored account. NULL-active rows predate the selection flag.
class OpenCodeCredentialReadError extends Schema.TaggedError<OpenCodeCredentialReadError>()(
  "OpenCodeCredentialReadError",
  { databasePath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not read OpenCode credentials from ${this.databasePath}.`;
  }
}

type StoredCredentialRow = { readonly value: unknown; readonly active: boolean };

const readStoredCredential = <A>(
  databasePath: string,
  integrationId: "opencode" | "opencode-go" | "github-copilot",
  select: (row: StoredCredentialRow | undefined) => A,
) =>
  Effect.try({
    try: () => {
      const database = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
      try {
        database.exec("PRAGMA busy_timeout = 100");
        const row = database
          .prepare(
            `SELECT value, active FROM credential
             WHERE integration_id = ?
             ORDER BY active IS NOT 0 DESC, active DESC, time_created DESC, id DESC LIMIT 1`,
          )
          .get(integrationId);
        return select(row ? { value: row.value, active: row.active !== 0 } : undefined);
      } finally {
        database.close();
      }
    },
    catch: (cause) => new OpenCodeCredentialReadError({ databasePath, cause }),
  });

// Returns "" for a row without a usable key, so callers can tell it from no row.
const readStoredApiKey = (databasePath: string, integrationId: "opencode" | "opencode-go") =>
  readStoredCredential(databasePath, integrationId, (row) => {
    if (!row) return undefined;
    const stored =
      row.active && typeof row.value === "string"
        ? Option.getOrUndefined(decodeStoredKey(row.value))
        : undefined;
    const server = stored?.metadata?.server;
    if (typeof server === "string") {
      const url = new URL(server);
      if (`${url.origin}${url.pathname.replace(/\/+$/, "")}` !== "https://opencode.ai/console")
        return "";
    }
    return stored?.key.trim() ?? "";
  }).pipe(Effect.orElseSucceed(() => ""));

const readStoredCopilotAuth = (databasePath: string) =>
  readStoredCredential(
    databasePath,
    "github-copilot",
    (row): typeof CopilotAuth.Type | undefined => {
      if (!row?.active || typeof row.value !== "string") return undefined;
      const stored = Option.getOrUndefined(decodeStoredCopilotAuth(row.value));
      if (!stored) return undefined;
      const enterpriseUrl = stored.metadata?.enterpriseUrl;
      return {
        type: "oauth",
        refresh: stored.refresh,
        ...(enterpriseUrl ? { enterpriseUrl } : {}),
      };
    },
  ).pipe(Effect.orElseSucceed(() => undefined));

// Every field is optional in GitHub's own client types, so one odd snapshot
// is skipped rather than failing the whole response.
const CopilotQuota = Schema.Struct({
  percent_remaining: Schema.optionalKey(Schema.Finite),
  unlimited: Schema.optionalKey(Schema.Boolean),
  entitlement: Schema.optionalKey(Schema.Finite),
  token_based_billing: Schema.optionalKey(Schema.Boolean),
});
const decodeCopilotQuota = Schema.decodeUnknownOption(CopilotQuota);
const COPILOT_QUOTA_IDS = ["premium_interactions", "chat", "completions"] as const;
const CopilotUserResponse = Schema.Struct({
  id: Schema.optionalKey(Schema.Finite),
  quota_reset_date_utc: Schema.optionalKey(Schema.DateTimeUtcFromString),
  token_based_billing: Schema.optionalKey(Schema.Boolean),
  quota_snapshots: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

/**
 * Plans billed in AI credits still report them under `premium_interactions`;
 * only plans that still count premium requests keep that name.
 */
function copilotQuotaLabel(
  quotaId: (typeof COPILOT_QUOTA_IDS)[number],
  tokenBasedBilling: boolean,
): string {
  if (quotaId === "chat") return "Copilot chat";
  if (quotaId === "completions") return "Copilot completions";
  return tokenBasedBilling ? "Copilot AI credits" : "Copilot premium requests";
}

type GoProbeResult =
  | { readonly windows: ReadonlyArray<ServerProviderUsageWindow>; readonly apiKey: string }
  | { readonly failed: string }
  | "unsupported";

const readGoWindows = Effect.fn("readGoWindows")(function* (keys: ReadonlyArray<string>) {
  let apiKey = keys[0];
  if (!apiKey) return "unsupported" as const;
  const client = yield* HttpClient.HttpClient;
  const readUsage = (key: string) =>
    client.execute(
      HttpClientRequest.get("https://opencode.ai/zen/go/v1/usage").pipe(
        HttpClientRequest.bearerToken(key),
      ),
    );
  let response = yield* readUsage(apiKey);
  for (const key of keys.slice(1)) {
    if (response.status !== 401 && response.status !== 403) break;
    apiKey = key;
    response = yield* readUsage(apiKey);
  }
  // A valid Zen key can exist without a Go subscription.
  if (response.status === 403) return "unsupported" as const;
  if (response.status < 200 || response.status >= 300)
    return {
      failed: `OpenCode Go usage request failed (HTTP ${response.status}).${
        response.status === 401 ? " Check the OpenCode Go API key." : ""
      }`,
    } satisfies GoProbeResult;
  const decoded = yield* HttpClientResponse.schemaBodyJson(UsageResponse)(response).pipe(
    Effect.option,
  );
  if (Option.isNone(decoded))
    return { failed: "Could not read the OpenCode Go usage response." } satisfies GoProbeResult;
  const body = decoded.value;
  const windows: ReadonlyArray<ServerProviderUsageWindow> = [
    {
      id: "go_rolling",
      kind: "session",
      label: "Go session",
      windowDurationMins: 5 * 60,
      usedPercent: clampPercent(body.usage.rolling.percent),
      resetsAt: DateTime.formatIso(body.usage.rolling.resetsAt),
    },
    {
      id: "go_weekly",
      kind: "weekly",
      label: "Go weekly",
      windowDurationMins: 7 * 24 * 60,
      usedPercent: clampPercent(body.usage.weekly.percent),
      resetsAt: DateTime.formatIso(body.usage.weekly.resetsAt),
    },
    {
      id: "go_monthly",
      kind: "monthly",
      label: "Go monthly",
      usedPercent: clampPercent(body.usage.monthly.percent),
      resetsAt: DateTime.formatIso(body.usage.monthly.resetsAt),
    },
  ];
  return { windows, apiKey } satisfies GoProbeResult;
});

/**
 * Copilot publishes no quota API; this is the endpoint GitHub's own editor
 * extensions read. Unlimited quotas (chat and completions on paid plans) and
 * quotas with no allotment have nothing to show and are dropped.
 */
const readCopilotWindows = Effect.fn("readCopilotWindows")(function* (
  auth: typeof CopilotAuth.Type,
) {
  const apiHost = auth.enterpriseUrl ? `api.${auth.enterpriseUrl}` : "api.github.com";
  const client = yield* HttpClient.HttpClient;
  const response = yield* client.execute(
    HttpClientRequest.get(`https://${apiHost}/copilot_internal/user`).pipe(
      HttpClientRequest.bearerToken(auth.refresh),
      HttpClientRequest.setHeaders({ accept: "application/json", "user-agent": "t3code" }),
    ),
  );
  const body = yield* HttpClientResponse.filterStatusOk(response).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(CopilotUserResponse)),
  );
  const resetsAt = body.quota_reset_date_utc
    ? DateTime.formatIso(body.quota_reset_date_utc)
    : undefined;
  const windows: ServerProviderUsageWindow[] = [];
  for (const quotaId of COPILOT_QUOTA_IDS) {
    const decoded = decodeCopilotQuota(body.quota_snapshots?.[quotaId]);
    if (Option.isNone(decoded)) continue;
    const quota = decoded.value;
    if (
      quota.unlimited === true ||
      quota.percent_remaining === undefined ||
      (quota.entitlement !== undefined && quota.entitlement <= 0)
    ) {
      continue;
    }
    windows.push({
      id: `copilot_${quotaId}`,
      kind: "monthly",
      label: copilotQuotaLabel(
        quotaId,
        quota.token_based_billing ?? body.token_based_billing ?? false,
      ),
      usedPercent: clampPercent(100 - quota.percent_remaining),
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  return windows.length > 0 ? { windows, accountId: body.id } : ("unsupported" as const);
});

/**
 * Identifies the account behind the windows. Each machine signs in to Copilot with its own token,
 * so Copilot hashes GitHub's public account id, falling back to the token. Random Go keys resist
 * offline guessing. Go-only limits hash as upstream does, so they pool with upstream T3 Code.
 */
const credentialFingerprint = Effect.fn("credentialFingerprint")(function* (input: {
  readonly goKey: string | undefined;
  readonly copilot:
    | { readonly auth: typeof CopilotAuth.Type; readonly accountId: number | undefined }
    | undefined;
}) {
  let material = input.goKey ? `opencode-go\0${input.goKey}` : "";
  if (input.copilot) {
    const { auth, accountId } = input.copilot;
    const account = accountId === undefined ? auth.refresh : `account:${accountId}`;
    material += `\0github-copilot\0${auth.enterpriseUrl ?? ""}\0${account}`;
  }
  const digest = yield* Digest.Digest;
  return yield* digest
    .digest(Digest.sha256, new TextEncoder().encode(material))
    .pipe(Effect.map(Hex.encode), Effect.orDie);
});

const guardProbe = <A, E, R>(probe: Effect.Effect<A, E, R>) =>
  probe.pipe(
    Effect.timeout("5 seconds"),
    Effect.orElseSucceed(() => "probeFailed" as const),
  );

const guardGoProbe = <E, R>(probe: Effect.Effect<GoProbeResult, E, R>) =>
  probe.pipe(
    Effect.timeout("5 seconds"),
    Effect.catch((error) =>
      Effect.succeed({
        failed: Cause.isTimeoutError(error)
          ? "The OpenCode Go usage check timed out after 5 seconds."
          : "Could not reach OpenCode Go to read usage.",
      } satisfies GoProbeResult),
    ),
  );

/**
 * Subscription limits for the accounts OpenCode is signed in to: OpenCode Go
 * and GitHub Copilot. External OpenCode servers own their credentials; never
 * read the host's account for them.
 */
export const readOpenCodeUsageLimits = Effect.fn("readOpenCodeUsageLimits")(function* (input: {
  readonly enabled: boolean;
  readonly serverUrl: string;
  readonly environment: NodeJS.ProcessEnv;
  /** OpenCode 2 servers that report usage cover Go themselves. */
  readonly copilotOnly?: boolean;
}) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const unsupported = makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
  const failed = (message: string) =>
    makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed", message });
  if (!input.enabled || input.serverUrl.trim()) return unsupported;

  return yield* Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const env = input.environment;
    const dataHome =
      env.XDG_DATA_HOME ||
      path.join(
        env.HOME || env.USERPROFILE || (yield* HostProcess.HomeDirectory),
        ".local",
        "share",
      );
    const authPath = path.join(dataHome, "opencode", "auth.json");
    const contents =
      env.OPENCODE_AUTH_CONTENT ||
      (yield* fs.readFileString(authPath).pipe(
        Effect.catchTags({
          PlatformError: (error) =>
            error.reason._tag === "NotFound" ? Effect.succeed("{}") : Effect.fail(error),
        }),
      ));
    const auth = yield* decodeAuthFile(contents);
    const apiAuth = decodeApiAuth(auth["opencode-go"]);
    // OpenCode overlays stored API credentials after environment credentials.
    const goKey = (Option.isSome(apiAuth) ? apiAuth.value.key : env.OPENCODE_API_KEY)?.trim();
    // Console supplies Go credentials in OpenCode 2. Inline auth explicitly
    // overrides local credentials, including the Console connection.
    const databaseFile = env.OPENCODE_DB ?? "opencode.db";
    const databasePath = path.resolve(dataHome, "opencode", databaseFile);
    const readsDatabase = !env.OPENCODE_AUTH_CONTENT && databaseFile !== ":memory:";
    const consoleKey = readsDatabase ? yield* readStoredApiKey(databasePath, "opencode") : "";
    // OpenCode 2 imports auth.json once, so a replaced Go key only exists here.
    const storedGoKey = readsDatabase ? yield* readStoredApiKey(databasePath, "opencode-go") : "";
    // OpenCode 2 connects Go through Console when the environment key has Go, which
    // puts that key ahead of a stored Go key. Any Console row, even an inactive or
    // rejected one, stops OpenCode from using the environment key there.
    const environmentKey =
      storedGoKey && consoleKey === undefined ? env.OPENCODE_API_KEY?.trim() : undefined;
    const storedKeys = [consoleKey, environmentKey, storedGoKey];
    const goKeys = [
      ...new Set([...storedKeys, goKey].filter((key): key is string => Boolean(key))),
    ];
    const storedCopilotAuth = readsDatabase
      ? yield* readStoredCopilotAuth(databasePath)
      : undefined;
    const copilotAuth = storedCopilotAuth
      ? Option.some(storedCopilotAuth)
      : decodeCopilotAuth(auth["github-copilot"]);

    const probes = yield* Effect.all(
      {
        "OpenCode Go": input.copilotOnly
          ? Effect.succeed("unsupported" as const)
          : guardGoProbe(readGoWindows(goKeys)),
        "GitHub Copilot": Option.isSome(copilotAuth)
          ? guardProbe(readCopilotWindows(copilotAuth.value))
          : Effect.succeed("unsupported" as const),
      },
      { concurrency: "unbounded" },
    );
    const go = probes["OpenCode Go"];
    const goUsage = typeof go === "object" && "windows" in go ? go : undefined;
    const goFailure = typeof go === "object" && "failed" in go ? go.failed : undefined;
    const copilot = probes["GitHub Copilot"];
    const windows = [
      ...(goUsage?.windows ?? []),
      ...(typeof copilot === "string" ? [] : copilot.windows),
    ];
    if (windows.length > 0) {
      return {
        ...makeUsageLimits({ checkedAt, windows }),
        credentialFingerprint: yield* credentialFingerprint({
          goKey: goUsage?.apiKey,
          copilot:
            typeof copilot === "string" || Option.isNone(copilotAuth)
              ? undefined
              : { auth: copilotAuth.value, accountId: copilot.accountId },
        }),
      };
    }
    const copilotFailed = copilot === "probeFailed";
    if (goFailure !== undefined && copilotFailed)
      return failed("OpenCode Go and GitHub Copilot could not read usage.");
    if (goFailure !== undefined) return failed(goFailure);
    if (copilotFailed) return failed("GitHub Copilot could not read usage.");
    return unsupported;
  }).pipe(
    Effect.orElseSucceed(() =>
      failed(
        `Could not read OpenCode credentials (${
          input.environment.OPENCODE_AUTH_CONTENT ? "OPENCODE_AUTH_CONTENT" : "auth.json"
        }).`,
      ),
    ),
  );
});

/**
 * Adds Cody's GitHub Copilot windows to the limits an OpenCode 2 server reports. With windows on
 * both sides, the fingerprint names the workspace and the Copilot account together.
 */
export const withCopilotUsageWindows = (
  server: ServerProviderUsageLimits,
  local: ServerProviderUsageLimits,
): ServerProviderUsageLimits => {
  const copilot = local.windows.filter((window) => window.id.startsWith("copilot_"));
  if (copilot.length === 0) return server;
  const credentialFingerprint =
    server.windows.length === 0
      ? local.credentialFingerprint
      : server.credentialFingerprint !== undefined && local.credentialFingerprint !== undefined
        ? `${server.credentialFingerprint}+copilot:${local.credentialFingerprint}`
        : undefined;
  return {
    ...makeUsageLimits({ checkedAt: server.checkedAt, windows: [...server.windows, ...copilot] }),
    ...(server.externalUsage === undefined ? {} : { externalUsage: server.externalUsage }),
    ...(credentialFingerprint === undefined ? {} : { credentialFingerprint }),
  };
};

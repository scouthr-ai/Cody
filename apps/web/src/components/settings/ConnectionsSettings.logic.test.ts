import { pairingShareOptions } from "@t3tools/client-runtime/environment-access";
import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import type { AdvertisedEndpoint } from "@t3tools/contracts/remoteAccess";
import { describe, expect, it } from "vite-plus/test";
import {
  isServerNetworkAccessible,
  parseManualDesktopSshTarget,
  resolveLocalVersionStatusLabel,
  withServerTailnetEndpoints,
} from "./ConnectionsSettings.logic";

function makeEndpoint(overrides: Partial<AdvertisedEndpoint>): AdvertisedEndpoint {
  return {
    id: "desktop-lan:http://192.168.1.42:4780",
    label: "Local network",
    provider: { id: "desktop-core", label: "Desktop", kind: "core", isAddon: false },
    httpBaseUrl: "http://192.168.1.42:4780",
    wsBaseUrl: "ws://192.168.1.42:4780",
    reachability: "lan",
    compatibility: { hostedHttpsApp: "unknown", desktopApp: "compatible" },
    source: "desktop-core",
    status: "available",
    ...overrides,
  };
}

describe("withServerTailnetEndpoints", () => {
  it("offers a WSL backend's tailnet address when the desktop lists none", () => {
    const endpoints = withServerTailnetEndpoints(
      [],
      [
        { kind: "lan", httpBaseUrl: "http://172.30.75.225:4773/" },
        { kind: "tailnet", httpBaseUrl: "http://100.83.122.60:4773/" },
      ],
    );
    expect(endpoints.map((endpoint) => endpoint.httpBaseUrl)).toEqual([
      "http://100.83.122.60:4773/",
    ]);
    expect(
      pairingShareOptions({
        endpoints,
        credential: "abc",
        hostedAppUrl: "https://app.t3.codes",
      }).map((option) => [option.url, option.qrShareable]),
    ).toEqual([["http://100.83.122.60:4773/pair#token=abc", true]]);
  });

  it("keeps the desktop's own copy of an address and leaves HTTPS names to Serve", () => {
    const desktop = makeEndpoint({
      id: "tailscale-ip:http://100.83.122.60:4773",
      httpBaseUrl: "http://100.83.122.60:4773/",
    });
    expect(
      withServerTailnetEndpoints(
        [desktop],
        [
          { kind: "tailnet", httpBaseUrl: "http://100.83.122.60:4773/" },
          { kind: "tailnet", httpBaseUrl: "https://host.example.ts.net:8443/" },
        ],
      ),
    ).toEqual([desktop]);
  });
});

describe("isServerNetworkAccessible", () => {
  const served = [{ kind: "tailnet", httpBaseUrl: "https://host.example.ts.net:8443/" }] as const;
  it.each([
    { authPolicy: "remote-reachable", directEndpoints: undefined, expected: true },
    { authPolicy: "loopback-browser", directEndpoints: undefined, expected: false },
    { authPolicy: "loopback-browser", directEndpoints: served, expected: true },
  ] as const)("$authPolicy with $directEndpoints.length endpoints", (row) => {
    expect(isServerNetworkAccessible(row)).toBe(row.expected);
  });
});

describe("parseManualDesktopSshTarget", () => {
  it.each(["22", "۲۲", "٢٢"])("reads port %s as 22", (port) => {
    expect(parseManualDesktopSshTarget({ host: "example.com", username: "", port }).port).toBe(22);
  });
});

describe("resolveLocalVersionStatusLabel", () => {
  const baseState: DesktopUpdateState = {
    enabled: true,
    channel: "latest",
    status: "up-to-date",
    currentVersion: "0.1.16",
    hostArch: "arm64",
    appArch: "arm64",
    runningUnderArm64Translation: false,
    availableVersion: null,
    downloadedVersion: null,
    downloadPercent: null,
    checkedAt: "2026-12-17T00:00:00.000Z",
    message: null,
    errorContext: null,
    canRetry: false,
    releaseNotes: [],
    omittedReleaseCount: 0,
  };

  it.each([
    { errorContext: "check", availableVersion: null, expected: "Could not check for updates" },
    { errorContext: "download", availableVersion: null, expected: "Update failed" },
    { errorContext: "download", availableVersion: "0.1.17", expected: "Update 0.1.17 available" },
  ] as const)("labels a failed $errorContext with $availableVersion", (row) => {
    expect(
      resolveLocalVersionStatusLabel({
        ...baseState,
        status: "error",
        errorContext: row.errorContext,
        availableVersion: row.availableVersion,
        canRetry: row.availableVersion !== null,
      }),
    ).toBe(row.expected);
  });
});

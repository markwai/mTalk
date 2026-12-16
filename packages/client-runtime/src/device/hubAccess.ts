// oxlint-disable effecttsgo/global-fetch -- Media closes can outlive a WebView and run without an Effect runtime.
export interface DeviceHubAccess {
  readonly httpBase: string;
  readonly wsBase: string;
  readonly query: Readonly<Record<string, string>>;
  readonly credentials: boolean;
}

export const withDeviceHubQuery = (url: string, access: DeviceHubAccess): string => {
  const entries = Object.entries(access.query);
  if (entries.length === 0) return url;
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}${new URLSearchParams(entries).toString()}`;
};

export const closeSimulatorPeer = (access: DeviceHubAccess, deviceId: string, sessionId: string) =>
  fetch(
    withDeviceHubQuery(
      `${access.httpBase}/vendor/serve-sim/helper/${encodeURIComponent(deviceId)}/webrtc/close`,
      access,
    ),
    {
      method: "POST",
      keepalive: true,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId }),
      credentials: access.credentials ? "include" : "same-origin",
    },
  );

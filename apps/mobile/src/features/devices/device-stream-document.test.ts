import * as NodeVM from "node:vm";
import { describe, expect, it } from "vite-plus/test";

import { deviceStreamDocument, deviceStreamMessage } from "./device-stream-document";

describe("native device stream document", () => {
  it("accepts only simulator peer identifiers from the viewer", () => {
    for (const type of ["peer-opened", "peer-closed", "peer-retry"]) {
      const event = { type, sessionId: "55555555-aaaa-4000-a000-123456789012" };
      expect(deviceStreamMessage(JSON.stringify(event))).toEqual(event);
      expect(deviceStreamMessage(JSON.stringify({ ...event, sessionId: "../test" }))).toBeNull();
    }
  });
  it("keeps ticket and device values from terminating the embedded script", () => {
    const deviceId = '</script><script>alert("device")</script>';
    const configuration = JSON.stringify({ deviceId, ticket: "<ticket>" });
    const html = deviceStreamDocument(
      configuration,
      "var T3DeviceStream={start(input){return input}};",
    );
    const script = html.match(/<script>([\s\S]*)<\/script>/)?.[1];
    expect(html.match(/<script>/g)).toHaveLength(1);
    const input: unknown = NodeVM.runInNewContext(script!, { window: { addEventListener() {} } });
    expect(input).toEqual({ deviceId, ticket: "<ticket>" });
  });
});

import { expect, it } from "vite-plus/test";

import { feedbackRequestDisplay } from "./feedbackRequest.ts";

it("describes local feedback outcomes without implying delivery", () => {
  expect(feedbackRequestDisplay({ feedbackStatus: "sent" }, "local")).toMatchObject({
    outcome: "sent",
    label: "Saved on this machine",
  });
  expect(feedbackRequestDisplay({ feedbackStatus: "declined" }, "local")).toMatchObject({
    outcome: "not-sent",
    label: "Not saved",
  });
  expect(feedbackRequestDisplay({ feedbackStatus: "cancelled" }, "local")).toMatchObject({
    outcome: "not-sent",
    label: "Closed",
  });
});

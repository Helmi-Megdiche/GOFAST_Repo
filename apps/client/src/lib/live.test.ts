import { describe, expect, it } from "vitest";
import { appLive } from "./live";

describe("APP-05 the app's live channel", () => {
  it("APP-05 is wss on an https origin and ws on http, and carries the current token only", () => {
    let token: string | null = "tok-1";
    const live = appLive("https://api.test", { current: () => token })!;
    expect(live.url).toBe("wss://api.test/v1/live");
    expect(appLive("http://localhost:4000", { current: () => null })!.url).toBe(
      "ws://localhost:4000/v1/live",
    );
    expect(live.protocols()).toEqual(["fastgo.live.v1", "fastgo.bearer.tok-1"]);
    token = null;
    expect(live.protocols()).toBeNull();
  });

  it("APP-05 is off without an origin", () => {
    expect(appLive(null, { current: () => "tok" })).toBeUndefined();
  });
});

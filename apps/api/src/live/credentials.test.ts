import { describe, expect, it } from "vitest";
import { parseCookies, parseSubprotocols, readCredentials } from "./credentials.ts";

describe("LIVE1 handshake credentials", () => {
  it("parseSubprotocols: comma list, trimmed", () => {
    expect(parseSubprotocols("fastgo.live.v1,  fastgo.bearer.abc ")).toEqual([
      "fastgo.live.v1",
      "fastgo.bearer.abc",
    ]);
    expect(parseSubprotocols(undefined)).toEqual([]);
  });
  it("parseCookies: name=value pairs, values decoded, junk ignored", () => {
    expect(parseCookies("a=1; session=x%20y; broken; =z")).toEqual({ a: "1", session: "x y" });
    expect(parseCookies(undefined)).toEqual({});
  });
  it("a bearer subprotocol wins and the cookie is not read; it needs fastgo.live.v1", () => {
    expect(
      readCredentials({
        "sec-websocket-protocol": "fastgo.live.v1, fastgo.bearer.tok",
        cookie: "session=c",
      }),
    ).toEqual({ kind: "bearer", cookies: {}, bearer: "tok" });
    expect(readCredentials({ "sec-websocket-protocol": "fastgo.bearer.tok" })).toEqual({
      kind: "bad",
    });
  });
  it("without a bearer: the cookie, bearer null", () => {
    expect(readCredentials({ cookie: "session=c" })).toEqual({
      kind: "cookie",
      cookies: { session: "c" },
      bearer: null,
    });
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { setApiTransport } from "./client";
import { AuthRequiredError, NetworkError } from "./errors";
import { fetchApiFile, FileError } from "./file";

afterEach(() => setApiTransport(null));

function serve(answer: () => Promise<Response>) {
  const send = vi.fn((_request: Request) => answer());
  setApiTransport({ baseUrl: "https://api.test", fetch: send });
  return send;
}
const failed = async (path = "/v1/proofs/p1/image") =>
  fetchApiFile(path).then(
    () => null,
    (error: unknown) => error,
  );

describe("APP-04 a file of the API", () => {
  it("APP-04 gives the bytes and their type, and asks for bytes", async () => {
    const send = serve(
      async () =>
        new Response(new Uint8Array([0, 255, 7]), {
          headers: { "content-type": "application/pdf" },
        }),
    );
    const blob = await fetchApiFile("/v1/orders/o1/slip?lang=ar");
    expect(blob.type).toBe("application/pdf");
    expect([...new Uint8Array(await blob.arrayBuffer())]).toEqual([0, 255, 7]);
    const request = send.mock.calls[0]![0];
    expect(request.url).toBe("https://api.test/v1/orders/o1/slip?lang=ar");
    expect(request.headers.get("accept")).toBe("application/octet-stream");
  });

  it("APP-04 a 401 asks for sign-in, another status is carried, a lost answer is a network error", async () => {
    serve(async () => new Response("{}", { status: 401 }));
    expect(await failed()).toBeInstanceOf(AuthRequiredError);
    serve(async () => new Response("gone", { status: 404 }));
    const missing = await failed();
    expect(missing).toBeInstanceOf(FileError);
    expect((missing as FileError).status).toBe(404);
    serve(async () => {
      throw new TypeError("offline");
    });
    expect(await failed()).toBeInstanceOf(NetworkError);
  });

  it("APP-04 sends nothing for a path outside /v1", async () => {
    const send = serve(async () => new Response("x"));
    expect(await failed("https://elsewhere.test/v1/x")).toBeInstanceOf(Error);
    expect(await failed("/examples/a.pdf")).toBeInstanceOf(Error);
    expect(send).not.toHaveBeenCalled();
  });
});

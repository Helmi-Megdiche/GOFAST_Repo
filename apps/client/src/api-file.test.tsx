import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { messages } from "@fastgo/i18n";
import { ApiFileButton, ApiImage } from "@/components/api-file";
import { setApiTransport } from "@/lib/api/client";
import { setSession, signOut } from "@/lib/data/session";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const openFile = vi.fn(async (_name: string, _blob: Blob) => {});
let answer: (response: Response) => void;
const send = vi.fn((_request: Request) => new Promise<Response>((resolve) => (answer = resolve)));
const pdf = () => new Response("%PDF", { headers: { "content-type": "application/pdf" } });
const session = {
  accountId: "a1",
  userId: "a1",
  role: null,
  kind: "customer" as const,
  contract: null,
  phoneVerified: true,
  maskedPhone: "",
};

beforeEach(() => {
  localStorage.clear();
  setSession(session);
  setApiTransport({ baseUrl: "https://api.test", fetch: send, openFile });
});
afterEach(() => {
  setApiTransport(null);
  vi.clearAllMocks();
  document.body.replaceChildren();
});

async function mount(node: ReactNode) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <IntlProvider locale="fr" messages={messages.fr} timeZone="Africa/Tunis">
        {node}
      </IntlProvider>,
    );
  });
  return { host, root };
}
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
const reply = async (response: Response) => {
  await act(async () => answer(response));
  await settle();
};
const slip = (
  <ApiFileButton href="/v1/orders/o1/slip?lang=fr" fileName="FG-1.pdf">
    Bon
  </ApiFileButton>
);
const tap = async (host: HTMLElement) => {
  await act(async () => host.querySelector("button")!.click());
  await settle();
};

describe("APP-04 a file button in the app", () => {
  it("APP-04 is the website's plain download link with no app transport", async () => {
    setApiTransport(null);
    const { host } = await mount(slip);
    const link = host.querySelector("a")!;
    expect(link.getAttribute("href")).toBe("/v1/orders/o1/slip?lang=fr");
    expect(link.hasAttribute("download")).toBe(true);
    expect(host.querySelector("button")).toBeNull();
  });

  it("APP-04 sends one request for two taps, says it is busy, then opens the file", async () => {
    const { host } = await mount(slip);
    await tap(host);
    await tap(host);
    expect(send).toHaveBeenCalledTimes(1);
    const button = host.querySelector("button")!;
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.textContent).toBe(messages.fr.claims.detail.opening);
    await reply(pdf());
    expect(openFile).toHaveBeenCalledTimes(1);
    expect(openFile.mock.calls[0]![0]).toBe("FG-1.pdf");
    expect(button.textContent).toBe("Bon");
  });

  it.each([
    ["the answer fails", messages.fr.claims.detail.openFailed],
    ["no app opens it", messages.fr.common.noViewer],
  ])("APP-04 says so when %s", async (why, text) => {
    if (why === "no app opens it")
      openFile.mockRejectedValueOnce(Object.assign(new Error("x"), { code: "NO_VIEWER" }));
    const { host } = await mount(slip);
    await tap(host);
    await reply(why === "no app opens it" ? pdf() : new Response("", { status: 500 }));
    expect(host.querySelector('[role="alert"]')!.textContent).toBe(text);
  });

  it.each(["unmount", "sign-out"])("APP-04 opens nothing after %s", async (how) => {
    const { host, root } = await mount(slip);
    await tap(host);
    await act(async () => (how === "unmount" ? root.unmount() : signOut()));
    await reply(pdf());
    expect(send).toHaveBeenCalledTimes(1);
    expect(openFile).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});

describe("APP-04 a private picture in the app", () => {
  const picture = <ApiImage src="/v1/proofs/p1/image" alt="photo" />;
  const jpeg = () => new Response("jpg", { headers: { "content-type": "image/jpeg" } });

  it("APP-04 is shown from an object URL, revoked when it goes", async () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    const { host, root } = await mount(picture);
    await reply(jpeg());
    const src = host.querySelector("img")!.getAttribute("src")!;
    expect(src).toMatch(/^blob:/);
    await act(async () => root.unmount());
    expect(revoke).toHaveBeenCalledWith(src);
  });

  it("APP-04 shows nothing from an answer after a sign-out", async () => {
    const { host } = await mount(picture);
    await act(async () => signOut());
    await reply(jpeg());
    expect(host.querySelector("img")).toBeNull();
  });

  it("APP-04 tells the caller when it cannot be read", async () => {
    const onError = vi.fn();
    await mount(<ApiImage src="/v1/proofs/p1/image" alt="" onError={onError} />);
    await reply(new Response("", { status: 404 }));
    expect(onError).toHaveBeenCalledTimes(1);
  });
});

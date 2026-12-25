import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Dialog } from "@fastgo/ui";
import { AndroidBack } from "./android-back";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const plugin = vi.hoisted(() => ({
  listener: null as null | (() => void),
  minimizeApp: vi.fn(() => Promise.resolve()),
}));
vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => true } }));
vi.mock("@capacitor/app", () => ({
  App: {
    addListener: vi.fn((_event: string, listener: () => void) => {
      plugin.listener = listener;
      return Promise.resolve({ remove: () => Promise.resolve() });
    }),
    minimizeApp: plugin.minimizeApp,
  },
}));

let host: HTMLElement;
let root: Root;
let path = "";
const closed = vi.fn();

function Where() {
  const { pathname } = useLocation();
  useEffect(() => {
    path = pathname;
  }, [pathname]);
  return null;
}

function Popup({ id, locked }: { id: string; locked?: boolean }) {
  const [open, setOpen] = useState(true);
  return (
    <Dialog
      open={open}
      locked={locked}
      onClose={() => {
        closed(id);
        setOpen(false);
      }}
      title={id}
      actions={null}
    >
      {id}
    </Dialog>
  );
}

/** The app on `at`, after one screen when it is not the first. */
async function show(at: string, ...popups: { id: string; locked?: boolean }[]) {
  window.history.replaceState({ idx: at === "/fr" ? 0 : 1 }, "", at);
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={["/fr", at]} initialIndex={1}>
        <AndroidBack />
        <Where />
        {popups.map((popup) => (
          <Popup key={popup.id} {...popup} />
        ))}
      </MemoryRouter>,
    );
  });
}
const press = () => act(async () => plugin.listener!());
const open = () => [...document.querySelectorAll("dialog[open]")].map((d) => d.textContent);

beforeEach(() => {
  vi.clearAllMocks();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("APP-01 Android Back with a pop-up open", () => {
  it("APP-01 closes the pop-up and stays on the screen", async () => {
    await show("/fr/compte/commandes", { id: "cancel" });
    expect(open()).toHaveLength(1);
    await press();
    expect(open()).toHaveLength(0);
    expect(closed).toHaveBeenCalledWith("cancel");
    expect(path).toBe("/fr/compte/commandes");
  });

  it("APP-01 closes the last one only", async () => {
    await show("/fr/compte/commandes", { id: "first" }, { id: "second" });
    await press();
    expect(closed.mock.calls).toEqual([["second"]]);
    expect(open()).toHaveLength(1);
  });

  it("APP-01 leaves a locked pop-up open, and the screen", async () => {
    await show("/fr/compte/commandes", { id: "sending", locked: true });
    await press();
    expect(open()).toHaveLength(1);
    expect(closed).not.toHaveBeenCalled();
    expect(path).toBe("/fr/compte/commandes");
  });

  it("APP-01 on home, closes the pop-up without leaving the app", async () => {
    await show("/fr", { id: "cancel" });
    await press();
    expect(open()).toHaveLength(0);
    expect(plugin.minimizeApp).not.toHaveBeenCalled();
  });

  it("APP-01 with no pop-up, goes back as before", async () => {
    await show("/fr/compte/commandes");
    await press();
    expect(path).toBe("/fr");
  });
});

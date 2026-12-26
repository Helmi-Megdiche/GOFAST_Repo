import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { Dialog } from "./dialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("Dialog closed by its caller (#668)", () => {
  it("reports once and at once: the late close event is ignored", () => {
    // The browser sends `close` a moment after `close()`: here the test sends it.
    vi.spyOn(HTMLDialogElement.prototype, "close").mockImplementation(function (
      this: HTMLDialogElement,
    ) {
      this.removeAttribute("open");
    });
    const onClose = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const show = (open: boolean) =>
      act(() =>
        root.render(
          <Dialog open={open} onClose={onClose} title="Leave?" actions={null}>
            Text
          </Dialog>,
        ),
      );
    show(true);
    const dialog = host.querySelector("dialog")!;
    expect(dialog.open).toBe(true);
    expect(onClose).not.toHaveBeenCalled();

    show(false);
    expect(dialog.open).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
    act(() => void dialog.dispatchEvent(new Event("close")));
    expect(onClose).toHaveBeenCalledTimes(1);

    // Opened again and closed by the browser (Escape): this one is news.
    show(true);
    dialog.close();
    act(() => void dialog.dispatchEvent(new Event("close")));
    expect(onClose).toHaveBeenCalledTimes(2);
    act(() => root.unmount());
    vi.restoreAllMocks();
  });
});

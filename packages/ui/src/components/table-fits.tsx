"use client";

import { useEffect, useRef } from "react";

/**
 * Marks the region of a table that is as wide as its content (`data-fits`), so that it need not scroll sideways and its header can stay
 * at the top of the window: a sticky header does not leave a box that scrolls. Without the script the table is as before.
 */
export function TableFits() {
  const mark = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const region = mark.current?.parentElement;
    const table = region?.querySelector("table");
    if (!region || !table) return;
    const watch = new ResizeObserver(() => {
      region.toggleAttribute("data-fits", table.offsetWidth <= region.clientWidth);
    });
    watch.observe(region);
    watch.observe(table);
    return () => watch.disconnect();
  }, []);
  return <span ref={mark} hidden />;
}

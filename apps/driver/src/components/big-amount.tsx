import { useLayoutEffect, useRef } from "react";
import { cn } from "@fastgo/ui";
import { Money } from "@/components/format";

/**
 * A screen's main amount (AL12, AL16, AL17). It stays on one line: when it is wider than its block (large text on the phone), its
 * size goes down, in % of the block's, until it fits. It is never made bigger.
 */
export function BigAmount({
  millimes,
  className,
  testId,
}: {
  millimes: number;
  className?: string;
  testId: string;
}) {
  const outer = useRef<HTMLParagraphElement>(null);
  const inner = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const box = outer.current!;
    const text = inner.current!;
    const fit = () => {
      text.style.fontSize = "";
      const room = box.clientWidth;
      const wanted = text.offsetWidth;
      // One percent under the exact ratio: glyph widths do not scale to the pixel.
      if (room > 0 && wanted > room)
        text.style.fontSize = `${Math.floor((room / wanted) * 100) - 1}%`;
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    // The inner box changes with the amount, the text size or a font that loads late. Fitting on the next frame ends at the same
    // sizes, so the observer does not call itself again.
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    });
    observer.observe(box);
    observer.observe(text);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, []);

  return (
    <p ref={outer} className={cn("w-full min-w-0", className)} data-testid={testId}>
      <span ref={inner} className="inline-block whitespace-nowrap">
        <Money millimes={millimes} />
      </span>
    </p>
  );
}

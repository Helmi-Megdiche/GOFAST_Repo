import { code128 } from "@fastgo/domain";

/** The quiet zone on each side, in modules. */
const QUIET = 10;

/** A Code 128 picture, as on the printed label. Never mirrored: the bars read left to right. */
export function Barcode({ text, label }: { text: string; label: string }) {
  let x = QUIET;
  const bars: { x: number; width: number }[] = [];
  code128(text).forEach((width, i) => {
    if (i % 2 === 0) bars.push({ x, width });
    x += width;
  });
  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${x + QUIET} 1`}
      preserveAspectRatio="none"
      shapeRendering="crispEdges"
      className="h-12 w-full fill-current text-ink"
    >
      {bars.map((bar) => (
        <rect key={bar.x} x={bar.x} y={0} width={bar.width} height={1} />
      ))}
    </svg>
  );
}

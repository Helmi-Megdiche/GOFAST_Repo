import type { ReactNode } from "react";

/**
 * Grey shapes with the size of what is being read, so nothing moves when it comes (L1). They show
 * after a moment: a fast answer paints no flash. `children` says it to a screen reader.
 */
export function LoadingRows({ children, rows = 6 }: { children: ReactNode; rows?: number }) {
  return (
    <div aria-busy="true">
      <p className="sr-only">{children}</p>
      <ul aria-hidden="true" className="animate-late divide-y divide-line">
        {Array.from({ length: rows }, (_, index) => (
          <li key={index} className="flex h-18 items-center gap-3">
            <span className="size-10 flex-none rounded-full bg-fill" />
            <span className="flex flex-1 flex-col gap-2">
              <span className="h-3.5 w-2/5 rounded-full bg-fill" />
              <span className="h-3 w-3/5 rounded-full bg-fill" />
            </span>
            <span className="h-6 w-20 flex-none rounded-full bg-fill" />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The same for a page that opens on an order's hero (H1). */
export function LoadingHero({ children }: { children: ReactNode }) {
  return (
    <div aria-busy="true">
      <p className="sr-only">{children}</p>
      <div aria-hidden="true" className="flex animate-late flex-col gap-4">
        <div className="h-56 rounded-xl bg-fill" />
        <div className="h-40 rounded-xl bg-fill" />
      </div>
    </div>
  );
}

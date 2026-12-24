// `next/dynamic`, on React.lazy.
import { lazy, Suspense, type ComponentType } from "react";

type Loaded<P> = ComponentType<P> | { default: ComponentType<P> };

export default function dynamic<P extends object>(
  loader: () => Promise<Loaded<P>>,
  options: { ssr?: boolean; loading?: ComponentType } = {},
) {
  const Lazy = lazy(async () => {
    const found = await loader();
    return typeof found === "object" && "default" in found ? found : { default: found };
  }) as unknown as ComponentType<P>;
  const Loading = options.loading;
  return function Dynamic(props: P) {
    return (
      <Suspense fallback={Loading ? <Loading /> : null}>
        <Lazy {...props} />
      </Suspense>
    );
  };
}

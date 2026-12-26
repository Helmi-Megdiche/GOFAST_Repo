import { useEffect, useRef } from "react";

/** Whether the component is still on the page, for the end of a long call: an export of filters the person left saves no file. */
export function useMounted() {
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}

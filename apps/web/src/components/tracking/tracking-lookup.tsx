"use client";

import { useState } from "react";
import { ParamFromUrl } from "@/components/param-from-url";
import { TrackingView } from "./tracking-view";

/**
 * ?n= is read in the browser (so the page stays static) and handed to the view. Until then the
 * code is "": the form of the server HTML is the one React hydrates, so a number typed while the
 * scripts load is kept.
 */
export function TrackingLookup() {
  const [code, setCode] = useState("");
  return (
    <>
      <ParamFromUrl name="n" onValue={(value) => setCode(value ?? "")} />
      <TrackingView code={code} />
    </>
  );
}

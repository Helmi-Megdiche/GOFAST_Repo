"use client";

import { createContext, useContext, useEffect, useRef } from "react";
import { getSession } from "@/lib/data/session";

/**
 * Set by the customer's Android app around the claim screens: its header holds the back arrow, and a claim can take a photo.
 * The website has none and looks as it always did.
 */
export type AppFrame = {
  preparePhoto: (file: File) => Promise<Blob | null>;
  /** False while the app has no order page (XC12): no link leads to one. */
  orderPages: boolean;
};

const Frame = createContext<AppFrame | null>(null);
export const AppFrameProvider = Frame.Provider;
export const useAppFrame = () => useContext(Frame);
/** Can a link to an order open here? */
export const useOrderPages = () => useContext(Frame)?.orderPages ?? true;

/** After an await: false once the screen is gone or the account is another one, so a late answer does nothing. */
export function useStillHere(): (accountId: string) => boolean {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return (accountId) => mounted.current && getSession()?.accountId === accountId;
}

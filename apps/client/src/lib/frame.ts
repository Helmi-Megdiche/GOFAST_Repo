import { preparePhoto } from "@fastgo/native/photo";
import type { AppFrame } from "@/components/account/app-frame";

/** What the website's account screens are told in the app. `orderPages` turns true with the order screens (XC12). */
export const FRAME: AppFrame = { preparePhoto, orderPages: false };

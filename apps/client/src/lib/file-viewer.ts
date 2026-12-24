import { Capacitor, registerPlugin } from "@capacitor/core";
import { toBase64 } from "@fastgo/native/native-fetch";
import type { SessionToken } from "@fastgo/native/session-token";
import { sessionMark } from "@/lib/data/session";
import { downloadBlob } from "@/lib/save-blob";

/** APP-04: a file of the API, shown in the phone's viewer. Nothing here logs. */

/** `android/app/src/main/java/tn/gofast/client/FileViewerPlugin.java`. */
type FileViewerPlugin = {
  open(file: { name: string; mime: string; data: string }): Promise<void>;
  clear(): Promise<void>;
};

const FileViewer = registerPlugin<FileViewerPlugin>("FileViewer");

/** Rejects with the code `NO_VIEWER` when no app on the phone opens this kind of file. */
export async function openFile(name: string, blob: Blob): Promise<void> {
  // A DEV build in a plain browser.
  if (!Capacitor.isNativePlatform()) return downloadBlob(name, blob);
  const mark = sessionMark();
  const data = toBase64(new Uint8Array(await blob.arrayBuffer()));
  // The session ended meanwhile: the folder has just been emptied, nothing goes back into it.
  if (sessionMark() !== mark) return;
  const mime = blob.type.split(";")[0] || "application/octet-stream";
  await FileViewer.open({ name, mime, data });
}

/** Empties the folder of opened files. Never rejects. */
export async function clearOpenedFiles(): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  await FileViewer.clear().catch(() => {});
}

/**
 * Every end of a session passes through the token (sign-out, a 401's wipe, another person signing in): the opened files go with it.
 */
export function clearingFiles(tokens: SessionToken): SessionToken {
  return {
    ...tokens,
    set: (value) => {
      void clearOpenedFiles();
      return tokens.set(value);
    },
    clear: () => {
      void clearOpenedFiles();
      return tokens.clear();
    },
  };
}

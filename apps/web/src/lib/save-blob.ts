import { apiTransport } from "./api/client";

/** Browser only: saves a blob as a file with this name, through an anchor. */
export function downloadBlob(fileName: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** The Android app opens the file in the phone's viewer (it may reject); the website saves it at once. */
export function saveBlob(fileName: string, blob: Blob): Promise<void> {
  const open = apiTransport()?.openFile;
  if (open) return open(fileName, blob);
  downloadBlob(fileName, blob);
  return Promise.resolve();
}

/** Hands a file built in the browser to the person: Blob, object URL and a temporary link with `download`. */
export function saveFile(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  // Revoked a moment later: Firefox and older Safari can cancel a download whose URL is revoked at once.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** A CSV built in the browser, as `saveFile`. */
export function saveCsv(text: string, fileName: string) {
  saveFile(new Blob([text], { type: "text/csv;charset=utf-8" }), fileName);
}

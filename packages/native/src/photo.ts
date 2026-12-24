/**
 * The photos both Android apps upload (R502 proof and failed pickup, ESP-06 claim). The phone's camera makes a large file; before the upload it is shrunk to `PHOTO_MAX_SIDE` px on its
 * longest side and saved as JPEG (a canvas), which keeps it far under the 5 MB the API accepts (contract `MissionPhotoInput`).
 * Nothing here throws: a file that cannot be read gives `null`, and the screen says the photo is not valid.
 */
export const PHOTO_MAX_SIDE = 1600;
/** The contract's limit for one photo: 5 MB. */
export const PHOTO_MAX_BYTES = 5 * 1024 * 1024;
const JPEG_QUALITY = 0.85;
/**
 * The `accept` of the photo inputs. Capacitor's BridgeWebChromeClient opens the camera only when accept is exactly `image/*`
 * (a list such as `image/jpeg,image/png` opens the file picker). `preparePhoto` still refuses anything that is not jpeg or png.
 */
export const PHOTO_ACCEPT = "image/*";
export const PHOTO_TYPES = ["image/jpeg", "image/png"] as const;

/** The size to draw: the same shape, the longest side at most `max`, never enlarged, never 0. */
export function fitWithin(width: number, height: number, max = PHOTO_MAX_SIDE) {
  const scale = Math.min(1, max / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

export const isPhotoType = (type: string): boolean =>
  (PHOTO_TYPES as readonly string[]).includes(type);

/** The photo to upload (JPEG, at most 1600 px), or null when the file is not a readable jpeg or png, or is still over 5 MB. */
export async function preparePhoto(file: File): Promise<Blob | null> {
  if (!isPhotoType(file.type)) return null;
  try {
    const bitmap = await createImageBitmap(file);
    const { width, height } = fitWithin(bitmap.width, bitmap.height);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (context === null) return null;
    context.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", JPEG_QUALITY),
    );
    return blob !== null && blob.size <= PHOTO_MAX_BYTES ? blob : null;
  } catch {
    return null;
  }
}

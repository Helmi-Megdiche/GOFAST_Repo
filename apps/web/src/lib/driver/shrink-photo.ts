/**
 * A large phone photo is made smaller in the browser before it is uploaded (FE-05): a paper stays
 * readable at 2560 px, and the upload fits the 5 MB rule. PDFs are never touched.
 */
export const SHRINK_OVER_BYTES = 2 * 1024 * 1024;
export const MAX_EDGE_PX = 2560;
const QUALITY = 0.85;

type FileInfo = { type: string; size: number; name: string };

export const isHeic = ({ type, name }: FileInfo) =>
  type === "image/heic" || type === "image/heif" || (type === "" && /\.hei[cf]$/i.test(name));

export const needsShrink = (file: FileInfo) =>
  isHeic(file) ||
  (["image/jpeg", "image/png", "image/webp"].includes(file.type) && file.size > SHRINK_OVER_BYTES);

export function targetSize(width: number, height: number) {
  const scale = Math.min(1, MAX_EDGE_PX / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** A HEIC is never sent as it is (the API does not read it); another photo only if it got smaller. */
export const keepShrunk = (original: FileInfo, shrunkBytes: number) =>
  isHeic(original) || shrunkBytes < original.size;

export const jpegName = (name: string) => `${name.replace(/\.[^.]*$/, "")}.jpg`;

/** The smaller JPEG, or the file itself when the browser cannot read it: the ordinary rule answers. */
export async function shrinkPhoto(file: File): Promise<File> {
  if (!needsShrink(file)) return file;
  try {
    // "from-image": the photo stays the way up its EXIF says.
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    const { width, height } = targetSize(bitmap.width, bitmap.height);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) return file;
    // JPEG has no transparency: what was see-through becomes white, not black.
    context.fillStyle = "white";
    context.fillRect(0, 0, width, height);
    context.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", QUALITY),
    );
    if (!blob || !keepShrunk(file, blob.size)) return file;
    return new File([blob], jpegName(file.name), { type: "image/jpeg" });
  } catch {
    return file;
  }
}

"use client";

/**
 * Uploads go through a Vercel function, which refuses requests over ~4.5 MB. Phone photos are often
 * bigger, so photos are shrunk in the browser first (longest side 2000 px, JPEG). Re-drawing the image
 * also drops its metadata, such as the GPS location a phone camera stores.
 */
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
const MAX_SIDE = 2000;
const SHRINKABLE = /^image\/(jpeg|png|webp|heic|heif|avif)$/i;

export async function shrinkImage(file: File): Promise<File> {
  if (!SHRINKABLE.test(file.type) || file.size < 400 * 1024) return file;
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale)), h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const g = canvas.getContext("2d");
    if (!g) return file;
    g.fillStyle = "#fff"; // transparent PNGs become white, not black, as JPEG
    g.fillRect(0, 0, w, h);
    g.drawImage(bmp, 0, 0, w, h);
    bmp.close?.();
    const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/jpeg", 0.85));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name.replace(/\.[^.]+$/, "") + ".jpg", { type: "image/jpeg" });
  } catch {
    return file; // a format this browser can't decode: send as is
  }
}

export const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

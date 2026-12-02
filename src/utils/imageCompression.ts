// Guest ID proofs are captured with phone cameras (often 3–8 MB each). They are stored as data URIs inside
// the check-in record, so an uncompressed photo makes the check-in request slow to upload and bloats the
// state document on every later read/write. Downscale & re-encode images before they are attached.

const MAX_DIMENSION_PX = 1600;
const JPEG_QUALITY = 0.75;

function readAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Image decode failed'));
    img.src = src;
  });
}

/**
 * Reads a file as a data URI. Raster images (JPEG/PNG/WebP/HEIC the browser can decode) are scaled so the
 * longest side is at most 1600px and re-encoded as JPEG. PDFs, documents, GIF/SVG and anything that fails to
 * decode are returned unchanged, and the original is kept whenever compression would not make it smaller.
 */
export async function readFileAsCompressedDataUrl(file: File): Promise<string> {
  const original = await readAsDataUrl(file);
  const type = String(file.type || '').toLowerCase();
  if (!type.startsWith('image/') || type === 'image/gif' || type === 'image/svg+xml') {
    return original;
  }
  try {
    const img = await loadImage(original);
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) return original;
    const scale = Math.min(1, MAX_DIMENSION_PX / Math.max(w, h));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return original;
    // White background so transparent PNGs do not turn black when encoded as JPEG
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const compressed = canvas.toDataURL('image/jpeg', JPEG_QUALITY);
    return compressed && compressed.length < original.length ? compressed : original;
  } catch {
    return original;
  }
}

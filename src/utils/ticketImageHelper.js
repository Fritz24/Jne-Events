/**
 * Pre-renders a remote event poster image onto an offscreen canvas using exact
 * CSS `object-fit: cover` math and returns a data URL.
 *
 * Why: html2canvas ignores `object-fit: cover` on <img> elements
 * (squishing/stretching aspect ratios in downloaded PNG/PDF tickets). Feeding a
 * pre-cropped data URL guarantees crisp, distortion-free exports everywhere.
 */
const cropCache = new Map();

export function loadCroppedPosterDataUrl(imageUrl, targetWidth, targetHeight) {
  if (!imageUrl || typeof window === "undefined") {
    return Promise.resolve(null);
  }

  const cacheKey = `${imageUrl}::${targetWidth}x${targetHeight}`;
  if (cropCache.has(cacheKey)) {
    return Promise.resolve(cropCache.get(cacheKey));
  }

  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";

    const timeout = setTimeout(() => resolve(null), 8000);

    img.onload = () => {
      clearTimeout(timeout);
      try {
        const srcW = img.naturalWidth || img.width;
        const srcH = img.naturalHeight || img.height;
        if (!srcW || !srcH) {
          resolve(null);
          return;
        }

        const scale = 2; // 2x retina crop
        const outW = targetWidth * scale;
        const outH = targetHeight * scale;

        const canvas = document.createElement("canvas");
        canvas.width = outW;
        canvas.height = outH;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(null);
          return;
        }

        const srcRatio = srcW / srcH;
        const dstRatio = outW / outH;

        let cropW = srcW;
        let cropH = srcH;
        let cropX = 0;
        let cropY = 0;

        if (srcRatio > dstRatio) {
          // Source is wider — crop sides
          cropW = srcH * dstRatio;
          cropX = (srcW - cropW) / 2;
        } else {
          // Source is taller — crop top/bottom (slightly favor upper third for posters/faces)
          cropH = srcW / dstRatio;
          cropY = (srcH - cropH) * 0.35;
        }

        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(img, cropX, cropY, cropW, cropH, 0, 0, outW, outH);

        const dataUrl = canvas.toDataURL("image/jpeg", 0.92);
        cropCache.set(cacheKey, dataUrl);
        resolve(dataUrl);
      } catch {
        // Tainted canvas (CORS blocked) — fall back to standard CSS backgroundImage
        resolve(null);
      }
    };

    img.onerror = () => {
      clearTimeout(timeout);
      resolve(null);
    };

    img.src = imageUrl;
  });
}

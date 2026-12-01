'use strict';
// Draws the picture shown on the right of a desktop notification
// (src/main/notify.js calls composeNotificationImage through
// executeJavaScript). Every image arrives as a data: URL, so the canvas is
// never tainted.
//
// spec: { main: Part, corner: Part | null }
// Part: { src, shape } | { letter, color, shape }, shape 'circle' | 'tile'
//   circle: a photo or workspace avatar, clipped round.
//   tile:   an app icon on a white rounded square, like the sidebar tiles.
// The corner part is drawn bare: no white ring around it, and an app icon
// sits on transparency instead of a white tile.

// eslint-disable-next-line no-unused-vars
async function composeNotificationImage(spec) {
  const SIZE = 256;
  const canvas = document.createElement('canvas');
  canvas.width = SIZE;
  canvas.height = SIZE;
  const g = canvas.getContext('2d');

  const load = async (src) => {
    const img = new Image();
    img.src = src;
    await img.decode();
    return img;
  };
  const shapePath = (shape, x, y, size) => {
    g.beginPath();
    if (shape === 'circle') g.arc(x + size / 2, y + size / 2, size / 2, 0, Math.PI * 2);
    else g.roundRect(x, y, size, size, size * 0.22);
  };
  // Fills the box with the image, cropping to keep its aspect ratio.
  const cover = (img, x, y, size) => {
    const s = Math.min(img.naturalWidth, img.naturalHeight);
    g.drawImage(img, (img.naturalWidth - s) / 2, (img.naturalHeight - s) / 2, s, s, x, y, size, size);
  };

  const draw = async (part, x, y, size, bare = false) => {
    if (bare && part.src && part.shape === 'tile') {
      // Whole icon, its own transparency kept: no tile, no clip.
      const img = await load(part.src);
      const k = size / Math.max(img.naturalWidth, img.naturalHeight);
      const w = img.naturalWidth * k;
      const h = img.naturalHeight * k;
      g.drawImage(img, x + (size - w) / 2, y + (size - h) / 2, w, h);
      return;
    }
    g.save();
    shapePath(part.shape, x, y, size);
    g.clip();
    if (part.src) {
      const img = await load(part.src);
      if (part.shape === 'tile') {
        g.fillStyle = '#fff';
        g.fillRect(x, y, size, size);
        const pad = size * 0.14;
        cover(img, x + pad, y + pad, size - pad * 2);
      } else {
        cover(img, x, y, size);
      }
    } else {
      g.fillStyle = part.color || '#5f6368';
      g.fillRect(x, y, size, size);
      g.fillStyle = '#fff';
      g.font = `600 ${Math.round(size * 0.48)}px -apple-system, BlinkMacSystemFont, sans-serif`;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(String(part.letter || '?').slice(0, 2), x + size / 2, y + size / 2 + size * 0.03);
    }
    g.restore();
  };

  if (!spec || !spec.main) return null;
  if (!spec.corner) {
    await draw(spec.main, 0, 0, SIZE);
    return canvas.toDataURL('image/png');
  }
  // Main image top-left, corner badge bottom-right, drawn bare on top.
  const badge = Math.round(SIZE * 0.44);
  const mainSize = SIZE - Math.round(badge * 0.28);
  await draw(spec.main, 0, 0, mainSize);
  const bx = SIZE - badge;
  await draw(spec.corner, bx, bx, badge, true);
  return canvas.toDataURL('image/png');
}

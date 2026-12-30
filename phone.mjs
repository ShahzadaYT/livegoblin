// The phone (9:16) picture is cut from the main picture. The preview and the FFmpeg sender both use these parts, so what you see is what is sent.
// Every number is a share (0 to 1) of the main picture (s = source) or of the phone picture (d = destination).
export const PHONE = { width: 720, height: 1280 };
export const PHONE_LAYOUTS = ['fit', 'fill', 'split'];

// Largest centred piece of a box (shares of a W x H picture) that has the wanted shape.
function cover(box, W, H, aspect) {
  const w = box.w * W, h = box.h * H;
  const cw = Math.min(w, h * aspect), ch = Math.min(h, w / aspect);
  return { sx: box.x + (w - cw) / 2 / W, sy: box.y + (h - ch) / 2 / H, sw: cw / W, sh: ch / H };
}

export function phoneParts(layout, W, H, camera) {
  const all = { x: 0, y: 0, w: 1, h: 1 };
  const full = { ...cover(all, W, H, 9 / 16), dx: 0, dy: 0, dw: 1, dh: 1 };
  if (layout === 'fill' || W / H <= 9 / 16) return [full];
  const wide = (9 / 16) * (H / W); // height of a full-width picture
  if (layout === 'split') {
    const top = (9 / 16) ** 2; // a 16:9 camera across the full width
    const cam = camera || { x: 0.73, y: 0.7, w: 0.25, h: 0.25 };
    return [
      { ...cover(cam, W, H, 16 / 9), dx: 0, dy: 0, dw: 1, dh: top },
      { ...cover(all, W, H, 9 / 16 / (1 - top)), dx: 0, dy: top, dw: 1, dh: 1 - top }
    ];
  }
  return [{ ...full, blur: true }, { sx: 0, sy: 0, sw: 1, sh: 1, dx: 0, dy: (1 - wide) / 2, dw: 1, dh: wide }];
}

export function phoneFilter(parts) {
  const even = (v) => Math.max(2, Math.round(v / 2) * 2);
  const { width: W, height: H } = PHONE, f = (v) => v.toFixed(5);
  const cut = (p, i) => `[s${i}]crop=iw*${f(p.sw)}:ih*${f(p.sh)}:iw*${f(p.sx)}:ih*${f(p.sy)},${p.blur ? 'scale=18:32,' : ''}scale=${even(p.dw * W)}:${even(p.dh * H)}:flags=${p.blur ? 'bicubic' : 'bilinear'},setsar=1`;
  const at = (p) => `${even(p.dx * W + 2) - 2}:${even(p.dy * H + 2) - 2}`;
  const steps = [`[0:v]split=${parts.length}${parts.map((_, i) => `[s${i}]`).join('')}`];
  steps.push(`${cut(parts[0], 0)},pad=${W}:${H}:${at(parts[0])}[p0]`);
  parts.slice(1).forEach((p, n) => steps.push(`${cut(p, n + 1)}[c${n + 1}]`, `[p${n}][c${n + 1}]overlay=${at(p)}[p${n + 1}]`));
  steps.push(`[p${parts.length - 1}]format=yuv420p[phone]`);
  return steps.join(';');
}

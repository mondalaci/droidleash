// The app's icon, drawn once and used everywhere: the system tray, and the
// titlebar of the inbox. A phone with an SMS on its screen reads as both at 24px.

function roundRect(g, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
}

/**
 * @param count unread messages; 0 draws no badge
 * @param muted draws the red slash
 * @param size  canvas size in pixels
 * @param ink   body colour — the systray is dark, the window is light
 * @param ring  badge outline, which must contrast with whatever sits behind it
 */
function drawIcon(count, muted, size, ink, ring) {
  ink = ink || "#ccd2dc";
  ring = ring || "#2f2f33";
  const c = document.getElementById("c") || document.createElement("canvas");
  c.width = size; c.height = size;
  const g = c.getContext("2d");
  g.clearRect(0, 0, size, size);
  g.lineJoin = "round";
  g.lineCap = "round";

  const bw = size * 0.50, bh = size * 0.80, bx = (size - bw) / 2, by = size * 0.10;
  g.strokeStyle = muted ? "#7b7d86" : ink;
  g.lineWidth = size * 0.075;
  roundRect(g, bx, by, bw, bh, size * 0.10);
  g.stroke();

  g.fillStyle = muted ? "#7b7d86" : ink;
  for (const dx of [0.30, 0.5, 0.70]) {
    g.beginPath();
    g.arc(bx + bw * dx, by + bh * 0.38, size * 0.042, 0, Math.PI * 2);
    g.fill();
  }
  roundRect(g, bx + bw * 0.26, by + bh * 0.80, bw * 0.48, size * 0.045, size * 0.02);
  g.fill();

  if (muted) {
    g.strokeStyle = "#d9483f";
    g.lineWidth = size * 0.085;
    g.beginPath();
    g.moveTo(size * 0.16, size * 0.20);
    g.lineTo(size * 0.84, size * 0.80);
    g.stroke();
  }

  if (count > 0) {
    const bxx = size * 0.71, byy = size * 0.70, br = size * 0.26;
    g.beginPath();
    g.arc(bxx, byy, br, 0, Math.PI * 2);
    g.fillStyle = "#e5484d";
    g.fill();
    g.lineWidth = Math.max(1, size * 0.035);
    g.strokeStyle = ring;
    g.stroke();

    const label = count > 99 ? "99" : String(count);
    g.fillStyle = "#ffffff";
    g.font = `700 ${Math.round(br * (label.length > 1 ? 1.02 : 1.2))}px Ubuntu, sans-serif`;
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText(label, bxx, byy + size * 0.01);
  }

  return c.toDataURL("image/png");
}

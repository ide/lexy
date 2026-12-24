// Checks a recording of a demo command for a tint that covers a tile instead of its symbol. Record on an unfolded iPhone
// Duo with every control in view and no scrolling.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import process from 'node:process';

const [tree, movie] = process.argv.slice(2);
assert(tree && movie, 'Pass the idle accessibility tree and the recording of a demo command.');
const controls = [];
let screen;
function visit(nodes) {
  for (const node of nodes) {
    if (node.AXUniqueId === 'lexy') {
      screen = node.frame;
    }
    if (node.AXUniqueId?.startsWith('command-') && node.frame.width > 0) {
      controls.push(node);
    }
    visit(node.children ?? []);
  }
}
const roots = JSON.parse(readFileSync(tree, 'utf8'));
visit(roots);
assert(screen && screen.width > screen.height && controls.length === 9, 'Show the whole demo command grid on unfolded Duo.');
// AXe records the inner display in its native orientation. Sample at half a pixel per point.
const w = Math.round(screen.width / 2);
const h = Math.round(screen.height / 2);
const pixels = execFileSync('ffmpeg', [
  '-nostdin', '-v', 'fatal', '-i', movie, '-vf', `transpose=clock:passthrough=landscape,scale=${w}:${h}`,
  '-pix_fmt', 'rgb24', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-',
], { maxBuffer: 128 * 1024 * 1024 });
const size = 3 * w * h;
assert(pixels.length >= 2 * size && pixels.length % size === 0, 'Record the command through confirmation.');
for (const { AXUniqueId: id, frame } of controls) {
  const { x, y, width, height } = frame;
  assert(x >= 0 && y >= 0 && x + width <= w * 2 && y + height <= h * 2, `Keep ${id} in view.`);
  let sawTint = false;
  for (let start = 0; start < pixels.length; start += size) {
    let colored = 0;
    let total = 0;
    for (let row = Math.ceil(y / 2); row < (y + height) / 2; row++) {
      for (let col = Math.ceil(x / 2); col < (x + width) / 2; col++) {
        const i = start + 3 * (row * w + col);
        const r = pixels[i];
        const g = pixels[i + 1];
        const b = pixels[i + 2];
        if (Math.max(r, g, b) - Math.min(r, g, b) > 50) {
          colored++;
        }
        total++;
      }
    }
    // A symbol occupies only a small fraction of the tile. A modal may dim it entirely.
    assert(colored < total / 4, `${id} has a colored background in frame ${start / size}.`);
    sawTint ||= colored > 5;
  }
  assert(sawTint, `No tinted symbol on ${id}. Include the settled controls in the recording.`);
}
console.log(`Checked ${controls.length} command tiles in ${pixels.length / size} frames.`);

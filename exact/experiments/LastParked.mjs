// Checks that the button stays at the bottom of the Last Parked sheet during a drag. Record the demo in light mode on an
// iPhone 18 Pro with the sheet at its full height: pull the grabber down, reverse quickly, then let the sheet settle.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import process from 'node:process';

const movie = process.argv[2];
assert(movie, 'Pass a simulator recording of the Last Parked drag.');
// A stripe left of the button title crosses the sheet background and the red
// button in both detents. Keep every frame, including a brief interruption.
const height = 874;
const stride = 2 * 3;
const bytes = height * stride;
const pixels = execFileSync('ffmpeg', [
  '-nostdin', '-v', 'fatal', '-i', movie, '-vf', 'scale=402:874,crop=2:874:72:0',
  '-pix_fmt', 'rgb24', '-fps_mode', 'passthrough', '-f', 'rawvideo', '-',
], { maxBuffer: 16 * 1024 * 1024 });

const tops = [];
const gaps = [];
for (let start = 0; start < pixels.length; start += bytes) {
  let top;
  let bottom;
  for (let y = 0; y < height; y++) {
    const i = start + y * stride;
    const red = pixels[i];
    const green = pixels[i + 1];
    const blue = pixels[i + 2];
    if (Math.min(red, green, blue) > 225) {
      top ??= y;
    }
    if (red > 174 && green < 95 && blue < 100) {
      bottom = y;
    }
  }
  assert(top != null && bottom != null, `Missing sheet or button in frame ${tops.length}. Check the recording and appearance.`);
  tops.push(top);
  gaps.push(height - bottom - 1);
}
const travel = Math.max(...tops);
assert(travel - tops[0] > height / 4 && travel - tops.at(-1) > height / 4, 'Include both the descent and the return to large.');
// Allow the bottom safe area to change. A full extra button height of empty
// space means the footer traveled with the sheet’s top edge.
const worst = Math.max(...gaps);
assert(worst - gaps.at(-1) < 50, `Frame ${gaps.indexOf(worst)} leaves ${worst} pt below the button, settling at ${gaps.at(-1)} pt.`);
console.log(`Checked ${gaps.length} frames. Bottom gap ranged from ${Math.min(...gaps)} to ${worst} pt.`);

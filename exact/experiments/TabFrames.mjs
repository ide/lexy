// Checks a recording of tab changes for frames without content between the bars, where every screen of the demo has dark
// text in light mode. It reads each frame, as a conversion to a constant rate would drop short ones.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import process from 'node:process';

const movie = process.argv[2];
if (!movie) {
  throw new Error('Supply a light-mode iPhone portrait recording of the demo tab switches.');
}
const decoder = spawn('ffmpeg', [
  '-v', 'error', '-i', movie, '-vf', 'scale=201:437,format=gray,crop=201:322:0:54,setpts=N/FRAME_RATE/TB',
  '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'gray', '-',
], { stdio: ['ignore', 'pipe', 'inherit'] });
const closed = once(decoder, 'close');
const empty = [];
let frames = 0;
let pixels = 0;
let hasInk = false;
for await (const chunk of decoder.stdout) {
  for (const sample of chunk) {
    hasInk ||= sample < 190;
    if (++pixels === 201 * 322) {
      if (!hasInk) {
        empty.push(frames);
      }
      frames++;
      pixels = 0;
      hasInk = false;
    }
  }
}
const [code] = await closed;
if (code !== 0 || !frames || pixels) {
  throw new Error('Could not decode a complete video. Check the recording and the ffmpeg diagnostics.');
}
console.log(`${frames} frames inspected, ${empty.length} empty bodies.`);
if (empty.length) {
  throw new Error(`Inspect zero-based frames ${empty.join(', ')} for missing tab content.`);
}

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

function paths(dir) {
  return { h264: path.join(dir, '720p.mp4'), hevc: path.join(dir, '4k.mp4') };
}

// The suite owns the files it passes to its children. Standalone tests create their own.
export function streamFixtures(ffmpegBin, options) {
  if (process.argv[2] === '--fixtures') return paths(process.argv[3]);
  return createStreamFixtures(ffmpegBin, options);
}

export function createStreamFixtures(ffmpegBin, { hevcSeconds = 2 } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'tapo-stream-'));
  const { h264, hevc } = paths(dir);
  const cleanup = () => rmSync(dir, { recursive: true, force: true });

  try {
    execFileSync(ffmpegBin, [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=16.4:duration=2.2',
      '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high', '-level:v', '4.1',
      '-x264-params', 'keyint=30:min-keyint=30:bframes=0:repeat-headers=1',
      '-pix_fmt', 'yuv420p', h264,
    ]);
    // Bound the number of 4K frames in flight even on high-core-count hosts.
    execFileSync(ffmpegBin, [
      '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', `testsrc2=size=3840x2160:rate=16.4:duration=${hevcSeconds}`,
      '-c:v', 'libx265', '-preset', 'ultrafast',
      '-x265-params', 'keyint=30:min-keyint=30:bframes=0:repeat-headers=1:pools=4:frame-threads=2:rc-lookahead=1:log-level=error',
      '-pix_fmt', 'yuv420p', hevc,
    ]);
    return { dir, h264, hevc, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}

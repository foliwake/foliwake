// Deterministic source images for the variant tests and for the stored reference of the
// encoding before the variant cache (test/fixtures/media/main-variants.json): every source
// format, EXIF metadata with an orientation, and a real animated GIF.
import sharp from 'sharp';

function gradient(width, height, shift = 0) {
  const raw = Buffer.alloc(width * height * 3);
  for (let i = 0; i < raw.length; i += 3) {
    const x = (i / 3) % width;
    const y = Math.floor(i / 3 / width);
    raw[i] = (x * 255) / width;
    raw[i + 1] = (y * 255) / height;
    raw[i + 2] = (90 + shift) & 255;
  }
  return sharp(raw, { raw: { width, height, channels: 3 } });
}

/** name -> bytes */
export async function fixtureImages() {
  const frames = await Promise.all([0, 80, 160].map((shift) => gradient(300, 100, shift).png().toBuffer()));
  return new Map([
    [
      'photo.jpg',
      await gradient(1700, 900)
        .withMetadata({ orientation: 6 })
        .withExif({ IFD0: { Copyright: 'SECRET-OWNER' } })
        .jpeg()
        .toBuffer(),
    ],
    ['shot.png', await gradient(1000, 300).png().toBuffer()],
    ['anim.gif', await sharp(frames, { join: { animated: true } }).gif({ delay: [100, 100, 100], loop: 0 }).toBuffer()],
    ['pic.webp', await gradient(500, 200).webp().toBuffer()],
    ['pic.avif', await gradient(1100, 500).avif().toBuffer()],
  ]);
}

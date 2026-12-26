// Drawn pictures for the tests of the Media screen: every name gives a scene of its own, so no two files are the same.
import sharp from 'sharp';

const SCENES = {
  harbour: { sky: '#cfe3ea', ground: '#2f6f7e', shape: '<path d="M300 520h520l-70 90H370z" fill="#7a2e1d"/>' },
  dunes: { sky: '#f5dcb5', ground: '#c98b4a', shape: '<circle cx="860" cy="210" r="90" fill="#e8703a"/>' },
  forest: { sky: '#dfe9d8', ground: '#35593a', shape: '<path d="M520 180l170 400H350z" fill="#1f3d27"/>' },
  night: { sky: '#1b2338', ground: '#0e1422', shape: '<circle cx="330" cy="200" r="70" fill="#f0ead2"/>' },
  market: {
    sky: '#f3e7e4',
    ground: '#8c6f64',
    shape: '<path d="M250 330h700v60H250z" fill="#a4343a"/>',
  },
};

const svgOf = ({ sky, ground, shape }, width, height) => `
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 800" width="${width}" height="${height}"
    preserveAspectRatio="xMidYMid slice">
    <rect width="1200" height="800" fill="${sky}"/>
    <path d="M0 560q300-90 600 0t600 0v240H0z" fill="${ground}"/>${shape}
  </svg>`;

/** The bytes of a scene in `format`. */
export function picture(name, { width = 1200, height = 800, format = 'png' } = {}) {
  return sharp(Buffer.from(svgOf(SCENES[name], width, height)))
    .toFormat(format)
    .toBuffer();
}

/** A file as Playwright gives it to an input. */
export const fileFor = (name, buffer) => ({ name, mimeType: 'application/octet-stream', buffer });

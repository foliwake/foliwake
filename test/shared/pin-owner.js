// A process that pins a content folder as a publication does, tells where, and stays: for pins.test.js.
import { holdPin } from './pin-helpers.js';

const [, , cwd, pinWithLinks] = process.argv;
const pin = await holdPin(cwd, pinWithLinks === '' ? null : pinWithLinks);
process.stdout.write(`${pin.dir}\n`);
setInterval(() => pin, 1000);

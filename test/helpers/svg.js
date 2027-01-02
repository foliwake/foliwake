// Small drawings for the tests of SVG pictures.

/** A sign of its own colour; `inside` is drawn over it. */
export const svgSign = (colour = '#c1121f', { size = 'viewBox="0 0 60 40"', inside = '' } = {}) =>
  Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" ${size}>\n` +
      `<rect width="60" height="40" fill="${colour}"/>\n${inside}</svg>\n`,
  );

/** The policy every answer with the bytes of an SVG has: opened by its address it runs and loads nothing. */
export const SVG_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";

/** What an answer that hands out an SVG says of it; `headers`: of `fetch`, or an object of Node's. */
export function svgHeaders(headers) {
  const of = (name) => (typeof headers.get === 'function' ? headers.get(name) : headers[name]);
  return [of('content-type'), of('x-content-type-options'), of('content-security-policy')];
}

export const SAFE = ['image/svg+xml', 'nosniff', SVG_POLICY];

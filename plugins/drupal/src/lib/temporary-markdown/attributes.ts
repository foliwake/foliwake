// TEMPORARY: part of the isolated conversion behind ../convert-temporary.ts.
// The attributes of the supported elements: every attribute is either used, dropped with a warning
// (not content), or a problem; some elements also need an attribute with a fixed value.
import { attr, type ElementNode } from './html.js';
import { describe, problem, warn, type Conversion } from './report.js';

type AttributeRule = { use?: string[]; drop?: string[]; need?: Record<string, string> };

const IMG_WITHOUT_FILE =
  '<img> without data-entity-type="file" and data-entity-uuid: ' +
  'only images uploaded to Drupal are supported (remote images are not)';

const ATTRS: Record<string, AttributeRule> = {
  p: {},
  h2: {},
  h3: {},
  h4: {},
  strong: {},
  em: {},
  br: {},
  ul: {},
  ol: { use: ['start'] },
  li: {},
  blockquote: {},
  a: {
    use: ['href', 'title', 'data-entity-type', 'data-entity-uuid'],
    drop: ['hreflang', 'data-entity-substitution', 'target', 'rel'],
  },
  img: {
    use: ['alt', 'data-entity-type', 'data-entity-uuid'],
    drop: ['src', 'width', 'height', 'loading', 'data-align'],
    need: { 'data-entity-type': 'file' },
  },
  'drupal-media': {
    use: ['alt', 'data-entity-type', 'data-entity-uuid'],
    drop: ['data-view-mode', 'data-align'],
    need: { 'data-entity-type': 'media' },
  },
};

/** Why an attribute outside the rules is not published. */
function refusedBecause(name: string): string {
  if (name === 'style') return 'inline styles are not published';
  if (name === 'class') return 'classes are not published';
  if (name.startsWith('on')) return 'event handlers are never published';
  if (name === 'data-caption') return 'captions are not part of the supported subset';
  if (name === 'id') return 'anchors (id) are not part of the supported subset';
  return 'the attribute is not part of the supported subset';
}

/** Checks the attributes of `el`; false when one of them is a problem (the element is not rendered). */
export function checkAttributes(c: Conversion, el: ElementNode): boolean {
  const rule = ATTRS[el.name] ?? {};
  let fine = true;
  for (const [name] of el.attrs) {
    if (rule.use?.includes(name)) continue;
    if (rule.drop?.includes(name)) {
      warn(c, el, describe(el), `the ${name} attribute of ${describe(el)} has no Foliwake form and is not published`);
      continue;
    }
    problem(c, el, describe(el), `${describe(el)} has the attribute ${name}: ${refusedBecause(name)}`);
    fine = false;
  }
  for (const [name, value] of Object.entries(rule.need ?? {})) {
    if (attr(el, name) !== value) {
      const message = el.name === 'img' ? IMG_WITHOUT_FILE : `${describe(el)} must have ${name}="${value}"`;
      problem(c, el, describe(el), message);
      fine = false;
    }
  }
  return fine;
}

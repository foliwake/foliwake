// The texts of inline reference problems (content-components.md §3.7), kept apart from the logic
// that finds them: what references.ts says about a table file and reference-resolve.ts about a page.

import { DEFAULT_SET, REFERENCE_LIMITS, REFERENCES_SCHEMA, type ReferenceTable } from './references.js';

/** What is wrong and, when the text has one, how to fix it. */
export interface ProblemText {
  message: string;
  fix: string | null;
}

function problem(message: string, fix: string | null = null): ProblemText {
  return { message, fix };
}

/** Problems of the tables `references/<kind>.json` (REFERENCES_TABLE_INVALID, REFERENCES_IMAGE_MISSING). */
export const TABLE_PROBLEMS = {
  tooManyKinds: (count: number) =>
    problem(
      `The site declares ${count} reference kinds; at most ${REFERENCE_LIMITS.kinds} are allowed.`,
      'Remove the reference tables the site does not use.',
    ),
  moreInFile: (more: number) => problem(`… and ${more} more problem(s) in this file.`),
  kindInvalid: (kind: string) =>
    problem(
      `Invalid reference kind "${kind}".`,
      'Name the file `references/<kind>.json` with lowercase letters, digits and "-", ' +
        'starting with a letter (at most 32).',
    ),
  kindIsLinkScheme: (kind: string) =>
    problem(`"${kind}" is a link scheme; it cannot be a reference kind.`, 'Choose another kind name.'),
  kindIsCatalog: (kind: string) =>
    problem(
      `"${kind}" cannot be a reference kind: \`${kind}:…\` names an item of the media catalog.`,
      'Choose another kind name, and write it in the pages that use this one.',
    ),
  fileTooLarge: (bytes: number) =>
    problem(
      `The file has ${bytes} bytes; a reference table may have at most ${REFERENCE_LIMITS.fileBytes} (1 MiB).`,
      'Split the kind, or drop entries the site does not use.',
    ),
  notJson: (reason: string) => problem(`Not valid JSON: ${reason}.`, 'Fix the JSON syntax.'),
  notObject: () => problem('A reference table is a JSON object.'),
  schemaRefNotString: () => problem('"$schema" must be a string.'),
  unknownKey: (key: string) => problem(`Unknown key "${key}".`, 'Allowed keys: schema, render, pattern, by, sets.'),
  schemaInvalid: () => problem(`"schema" must be "${REFERENCES_SCHEMA}".`),
  renderInvalid: () => problem('"render" must be "image" or "term".'),
  patternInvalid: () =>
    problem(
      `"pattern" must be a regular expression of 1–${REFERENCE_LIMITS.patternLength} characters.`,
      'Anchor it, e.g. "^[0-9A-Z]+(?:\\\\.[0-9]+)*$".',
    ),
  patternNotRegExp: (reason: string) => problem(`"pattern" is not a valid regular expression: ${reason}.`),
  byInvalid: () =>
    problem('"by" must name a page field (lowercase letters, digits and "_", starting with a letter), e.g. "country".'),
  setsNotObject: () => problem('"sets" must be an object of sets.'),
  setNotDefault: (setName: string) =>
    problem(
      `A table without "by" has one set, "${DEFAULT_SET}"; found "${setName}".`,
      `Name the set "${DEFAULT_SET}", or select sets by a page field with "by".`,
    ),
  setNameInvalid: (setName: string) =>
    problem(`Invalid set name "${setName}".`, 'A set name has 1–32 lowercase letters, digits, "_" and "-".'),
  setNotObject: () => problem('A set is an object of entries by value.'),
  tooManyEntries: (count: number) =>
    problem(`The set has ${count} entries; at most ${REFERENCE_LIMITS.entriesPerSet} are allowed.`),
  valueUnusable: (value: string) =>
    problem(
      `The value "${value.slice(0, 80)}" does not match "pattern" ` +
        `(or is longer than ${REFERENCE_LIMITS.valueLength} characters), so no page could use it.`,
    ),
  entryNotObject: () => problem('An entry is an object.'),
  entryUnknownKey: (key: string, render: string, allowed: readonly string[]) =>
    problem(`Unknown key "${key}" for a "${render}" table.`, `Allowed keys: ${allowed.join(', ')}.`),
  imageInvalid: () =>
    problem(
      '"image" must be a path inside references/ ' +
        '(no "..", an image extension: svg, png, jpg, jpeg, webp, avif, gif) or an https: URL.',
    ),
  sideInvalid: (side: string) =>
    problem(`"${side}" must be a whole number of pixels, 1–${REFERENCE_LIMITS.imageSide}.`),
  hrefInvalid: () => problem('"href" must be a root path ("/…") or an https: URL.'),
  langTextInvalid: (key: string) =>
    problem(
      `"${key}" must be an object of texts by language ({"en": "…"}), ` +
        `each 1–${REFERENCE_LIMITS.textLength} characters.`,
    ),
  imageMissing: (releasePath: string) =>
    problem(
      `${releasePath} is not a file of the site code.`,
      'Add the image under references/ (and commit it), or fix the path.',
    ),
};

/** Problems of the references a page writes (REFERENCE_SET_*, REFERENCE_VALUE_INVALID, REFERENCE_UNKNOWN). */
export const PAGE_PROBLEMS = {
  setMissing: (table: ReferenceTable, knownSets: readonly string[]) =>
    problem(
      `The page uses ${table.kind} references but has no "${table.by}" field (${table.file} selects the set by it).`,
      `Add \`${table.by}: ${knownSets[0] ?? '…'}\` to the front matter, ` +
        `or set "metadata.${table.by}" in the source's mapping rule.`,
    ),
  setUnknown: (table: ReferenceTable, setName: string, knownSets: readonly string[]) =>
    problem(
      `"${table.by}: ${setName}" matches no set of ${table.file} (sets: ${knownSets.join(', ') || 'none'}).`,
      "Use one of the sets, or add it to the site's references.",
    ),
  kindUndeclared: (ref: string) =>
    problem(
      `The link to "${ref}" cannot be checked: the site has no code release yet, so no reference kind is known.`,
      'Preview the site with its code: it makes release 1, and the preview checks the link.',
    ),
  /** `example`: a value of the table to show; `asCode`: how to write the reference as plain code. */
  valueInvalid: (table: ReferenceTable, ref: string, example: string | null, asCode: string) =>
    problem(
      `\`${ref}\` does not match the value rule of ${table.file} (${table.pattern.source}).`,
      `Write the code as in the table${example ? `, e.g. \`${table.kind}:${example}\`` : ''}; ` +
        `to show it as code, write \`${asCode}\`.`,
    ),
  valueUnknown: (table: ReferenceTable, ref: string, setName: unknown, value: string, suggestion: string | null) =>
    problem(
      `\`${ref}\` is not in the "${setName}" set of ${table.file}.`,
      `${suggestion ? `Did you mean "${suggestion}"? ` : ''}` +
        `Check the value; to show it as code, write \`${table.kind}: ${value}\` with a space.`,
    ),
};
